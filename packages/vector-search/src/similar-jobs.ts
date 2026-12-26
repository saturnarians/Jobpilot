/**
 * "Similar to your search": jobs close in meaning that the search words did not find (docs/features/hybrid-search.md).
 *
 * 1. The search text becomes a vector (cached: the same search costs one embedding per 10 minutes).
 * 2. The index returns the nearest jobs; those below the similarity floor are dropped.
 * 3. ApiPersistence.listJobs applies every other filter (location, work mode, pay, excluded words, duplicates)
 *    and removes jobs the words already found, so a job is never listed twice.
 */
import type { ApiPersistence, JobSearch } from '../../persistence/src/api-persistence.ts';
import type { VectorSearchConfig } from './embedder.ts';
import type { VectorIndex } from './vector-index.ts';

/** How many nearest jobs are fetched before filtering: filters (location, pay) remove many of them. */
const CANDIDATES = 100;
const QUERY_CACHE_MS = 10 * 60_000;
const QUERY_CACHE_SIZE = 500;

export type SimilarJob = Record<string, unknown> & { id: string; similarity: number };

export class SimilarJobs {
  readonly #index: VectorIndex;
  readonly #config: VectorSearchConfig;
  readonly #persistence: Pick<ApiPersistence, 'listJobs'>;
  readonly #now: () => number;
  readonly #queries = new Map<string, { vector: Promise<Float32Array>; at: number }>();
  #prepared: number | null = null;

  constructor(index: VectorIndex, config: VectorSearchConfig, persistence: Pick<ApiPersistence, 'listJobs'>, now: () => number = Date.now) {
    this.#index = index; this.#config = config; this.#persistence = persistence; this.#now = now;
  }

  /** Similar jobs for the first page of a search with words. Empty without words or vectors. */
  async find(search: JobSearch): Promise<SimilarJob[]> {
    const text = search.query.trim();
    if (!text || search.offset > 0) return [];
    const vector = await this.#queryVector(text);
    if (this.#prepared !== vector.length) {
      await this.#index.prepare(this.#config.embedder.model, vector.length);
      this.#prepared = vector.length;
    }
    const near = (await this.#index.nearest(vector, CANDIDATES)).filter((item) => item.similarity >= this.#config.minSimilarity);
    if (!near.length) return [];
    const similarity = new Map(near.map((item) => [item.jobId, item.similarity]));
    const { rows } = await this.#persistence.listJobs({ ...search, offset: 0, limit: CANDIDATES, countLimit: undefined, similarIds: [...similarity.keys()] });
    return rows
      .map((row) => ({ ...row, id: String(row.id), similarity: Math.round((similarity.get(String(row.id)) ?? 0) * 100) / 100 }))
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, this.#config.maxSimilar);
  }

  #queryVector(text: string): Promise<Float32Array> {
    const key = text.toLowerCase();
    const now = this.#now();
    const cached = this.#queries.get(key);
    if (cached && now - cached.at < QUERY_CACHE_MS) return cached.vector;
    const vector = this.#config.embedder.embed([text], 'query').then(([first]) => {
      if (!first) throw new Error('The embedder returned no vector.');
      return first;
    });
    vector.catch(() => this.#queries.delete(key)); // a failure is not cached
    this.#queries.delete(key);
    this.#queries.set(key, { vector, at: now });
    while (this.#queries.size > QUERY_CACHE_SIZE) this.#queries.delete(this.#queries.keys().next().value!);
    return vector;
  }
}
