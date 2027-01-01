/**
 * Meaning vectors of jobs (docs/features/hybrid-search.md): in PostgreSQL with pgvector, or in SQLite with the
 * sqlite-vec extension.
 *
 * `job_embeddings` (migration 046) says which jobs have a vector and for which posting text; `job_vectors` holds the
 * vectors, created here once the model's vector size is known: a pgvector `vector(N)` table with an HNSW index
 * (cosine), or a sqlite-vec vec0 virtual table. All SQL goes through the store's own methods.
 */
import { createRequire } from 'node:module';
import type { DatabasePort } from '../../persistence/src/database-port.ts';

type Store = DatabasePort & { readonly dialect?: 'sqlite' | 'postgres'; readonly db?: unknown };
/** pgvector's HNSW index takes vectors of up to 2,000 numbers; longer ones are searched exactly (slower, still right). */
const HNSW_MAX = 2000;
const vectorText = (vector: Float32Array) => `[${Array.from(vector).join(',')}]`;
import { jobText, type Embedder } from './embedder.ts';

const require = createRequire(import.meta.url);

export interface Neighbour { jobId: string; similarity: number }
export interface VectorCounts { embedded: number; waiting: number; model: string | null }

/** sqlite-vec 0.1.x stores at most 8192 numbers per vector; real embedding models use 256 to 3072. */
const MAX_DIMENSIONS = 8192;

export class VectorIndex {
  readonly #store: Store;
  readonly #pg: boolean;
  #dimensions: number | null = null;

  private constructor(store: Store) { this.#store = store; this.#pg = store.dialect === 'postgres'; }

  /**
   * PostgreSQL: pgvector is created by the schema (001_schema.sql), checked in prepare(). SQLite: loads sqlite-vec
   * into the store's connection, with a clear error if the extension cannot load.
   */
  static open(store: Store): VectorIndex {
    if (store.dialect === 'postgres') return new VectorIndex(store);
    try {
      (require('sqlite-vec') as { load(db: unknown): void }).load(store.db);
    } catch (error) {
      throw new Error(`Hybrid search needs the sqlite-vec extension, which did not load: ${error instanceof Error ? error.message : 'unknown error'}`);
    }
    return new VectorIndex(store);
  }

  /**
   * Makes the index match this model and vector size. With another model's vectors stored, they are all removed
   * (two models' vectors cannot be compared) and every job is embedded again. Returns true when it was rebuilt.
   */
  async prepare(model: string, dimensions: number): Promise<boolean> {
    if (!Number.isInteger(dimensions) || dimensions < 1 || dimensions > MAX_DIMENSIONS) throw new Error(`Unsupported vector size ${dimensions}.`);
    const meta = Object.fromEntries((await this.#store.query<{ key: string; value: string }>('SELECT key, value FROM job_vector_meta')).map((row) => [row.key, row.value]));
    const same = meta.model === model && Number(meta.dimensions) === dimensions;
    if (this.#pg) {
      if (!await this.#store.queryOne(`SELECT 1 AS ok FROM pg_extension WHERE extname = 'vector'`)) throw new Error('Hybrid search needs the pgvector extension (CREATE EXTENSION vector).');
      const table = `CREATE TABLE IF NOT EXISTS job_vectors (vec_rowid BIGINT PRIMARY KEY REFERENCES job_embeddings(vec_rowid) ON DELETE CASCADE, embedding vector(${dimensions}) NOT NULL)`;
      const index = dimensions <= HNSW_MAX ? 'CREATE INDEX IF NOT EXISTS job_vectors_hnsw ON job_vectors USING hnsw (embedding vector_cosine_ops)' : null;
      await this.#store.transaction(async (tx) => {
        if (!same) {
          await tx.execute('DROP TABLE IF EXISTS job_vectors');
          await tx.execute('DELETE FROM job_embeddings');
          await tx.execute(`INSERT INTO job_vector_meta(key, value) VALUES ('model', $1), ('dimensions', $2)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [model, String(dimensions)]);
        }
        await tx.execute(table);
        if (index) await tx.execute(index);
      });
      this.#dimensions = dimensions;
      return !same;
    }
    if (!same) {
      await this.#store.transaction(async (tx) => {
        await tx.execute('DROP TABLE IF EXISTS job_vectors');
        await tx.execute('DELETE FROM job_embeddings');
        await tx.execute(`CREATE VIRTUAL TABLE job_vectors USING vec0(embedding float[${dimensions}] distance_metric=cosine)`);
        await tx.execute(`INSERT INTO job_vector_meta(key, value) VALUES ('model', $1), ('dimensions', $2)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [model, String(dimensions)]);
      });
    } else {
      await this.#store.execute(`CREATE VIRTUAL TABLE IF NOT EXISTS job_vectors USING vec0(embedding float[${dimensions}] distance_metric=cosine)`);
    }
    this.#dimensions = dimensions;
    return !same;
  }

  /** Active jobs without a vector, or whose posting changed since: newest first. */
  async waiting(limit: number): Promise<Array<{ id: string; title: string; company: string; description: string | null; contentHash: string }>> {
    return this.#store.query(`SELECT j.id, j.title, j.company, j.description, j.content_hash AS "contentHash"
      FROM jobs j LEFT JOIN job_embeddings e ON e.job_id = j.id
      WHERE j.active = 1 AND (e.job_id IS NULL OR e.content_hash <> j.content_hash)
      ORDER BY COALESCE(j.posted_at, j.last_seen_at) DESC, j.id LIMIT $1`, [limit]);
  }

  async upsert(items: Array<{ jobId: string; contentHash: string; vector: Float32Array }>, now: string): Promise<void> {
    const dimensions = this.#requireDimensions();
    for (const item of items) if (item.vector.length !== dimensions) throw new Error(`Vector size ${item.vector.length}, expected ${dimensions}.`);
    if (this.#pg) {
      await this.#store.transaction(async (tx) => {
        for (const item of items) {
          const row = await tx.queryOne<{ rowid: number }>(`INSERT INTO job_embeddings(job_id, content_hash, embedded_at) VALUES ($1, $2, $3)
            ON CONFLICT (job_id) DO UPDATE SET content_hash = excluded.content_hash, embedded_at = excluded.embedded_at RETURNING vec_rowid AS rowid`,
          [item.jobId, item.contentHash, now]);
          await tx.execute(`INSERT INTO job_vectors(vec_rowid, embedding) VALUES ($1, $2::vector)
            ON CONFLICT (vec_rowid) DO UPDATE SET embedding = excluded.embedding`, [row!.rowid, vectorText(item.vector)]);
        }
      });
      return;
    }
    await this.#store.transaction(async (tx) => {
      for (const item of items) {
        const existing = await tx.queryOne<{ rowid: number }>('SELECT vec_rowid AS rowid FROM job_embeddings WHERE job_id = $1', [item.jobId]);
        let rowid = existing?.rowid;
        if (rowid === undefined) {
          await tx.execute('INSERT INTO job_embeddings(job_id, content_hash, embedded_at) VALUES ($1, $2, $3)', [item.jobId, item.contentHash, now]);
          rowid = (await tx.queryOne<{ rowid: number }>('SELECT vec_rowid AS rowid FROM job_embeddings WHERE job_id = $1', [item.jobId]))!.rowid;
        } else {
          await tx.execute('UPDATE job_embeddings SET content_hash = $2, embedded_at = $3 WHERE job_id = $1', [item.jobId, item.contentHash, now]);
          await tx.execute('DELETE FROM job_vectors WHERE rowid = CAST($1 AS INTEGER)', [rowid]);
        }
        await tx.execute('INSERT INTO job_vectors(rowid, embedding) VALUES (CAST($1 AS INTEGER), $2)', [rowid, Buffer.from(item.vector.buffer, item.vector.byteOffset, item.vector.byteLength)]);
      }
    });
  }

  /** Removes vectors of jobs that closed or were deleted. Returns how many. */
  async prune(limit = 1_000): Promise<number> {
    // PostgreSQL: the vector row goes with its job_embeddings row (ON DELETE CASCADE).
    if (this.#pg) {
      return (await this.#store.execute(`DELETE FROM job_embeddings WHERE vec_rowid IN (SELECT e.vec_rowid FROM job_embeddings e LEFT JOIN jobs j ON j.id = e.job_id
        WHERE j.id IS NULL OR j.active = 0 LIMIT $1)`, [limit])).changes;
    }
    return this.#store.transaction(async (tx) => {
      const gone = await tx.query<{ rowid: number }>(`SELECT e.vec_rowid AS rowid FROM job_embeddings e LEFT JOIN jobs j ON j.id = e.job_id
        WHERE j.id IS NULL OR j.active = 0 LIMIT $1`, [limit]);
      for (const { rowid } of gone) {
        await tx.execute('DELETE FROM job_vectors WHERE rowid = CAST($1 AS INTEGER)', [rowid]);
        await tx.execute('DELETE FROM job_embeddings WHERE vec_rowid = $1', [rowid]);
      }
      return gone.length;
    });
  }

  /** The `k` jobs whose vectors are closest to this one, most similar first. Similarity is 1 - cosine distance. */
  async nearest(vector: Float32Array, k: number): Promise<Neighbour[]> {
    const dimensions = this.#requireDimensions();
    if (vector.length !== dimensions) throw new Error(`Vector size ${vector.length}, expected ${dimensions}.`);
    const limit = Math.max(1, Math.min(Math.floor(k), 500));
    if (this.#pg) {
      // <=> is cosine distance; ORDER BY it with LIMIT uses the HNSW index.
      const rows = await this.#store.query<{ jobId: string; distance: number }>(`SELECT e.job_id AS "jobId", v.embedding <=> $1::vector AS distance
        FROM job_vectors v JOIN job_embeddings e ON e.vec_rowid = v.vec_rowid ORDER BY v.embedding <=> $1::vector LIMIT $2`, [vectorText(vector), limit]);
      return rows.map((row) => ({ jobId: row.jobId, similarity: Math.max(0, Math.min(1, 1 - Number(row.distance))) }));
    }
    const rows = await this.#store.query<{ jobId: string; distance: number }>(`WITH knn AS (
        SELECT rowid, distance FROM job_vectors WHERE embedding MATCH $1 AND k = $2
      ) SELECT e.job_id AS "jobId", knn.distance FROM knn JOIN job_embeddings e ON e.vec_rowid = knn.rowid ORDER BY knn.distance`,
      [Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength), limit]);
    return rows.map((row) => ({ jobId: row.jobId, similarity: Math.max(0, Math.min(1, 1 - Number(row.distance))) }));
  }

  /** The model the stored vectors were made with, or null before the first one. */
  async storedModel(): Promise<string | null> {
    return (await this.#store.queryOne<{ value: string }>(`SELECT value FROM job_vector_meta WHERE key = 'model'`))?.value ?? null;
  }

  async counts(): Promise<VectorCounts> {
    const embedded = await this.#store.queryOne<{ total: number }>('SELECT COUNT(*) AS total FROM job_embeddings');
    const waiting = await this.#store.queryOne<{ total: number }>(`SELECT COUNT(*) AS total FROM jobs j LEFT JOIN job_embeddings e ON e.job_id = j.id
      WHERE j.active = 1 AND (e.job_id IS NULL OR e.content_hash <> j.content_hash)`);
    const model = await this.#store.queryOne<{ value: string }>(`SELECT value FROM job_vector_meta WHERE key = 'model'`);
    return { embedded: Number(embedded?.total ?? 0), waiting: Number(waiting?.total ?? 0), model: model?.value ?? null };
  }

  #requireDimensions(): number {
    if (this.#dimensions === null) throw new Error('Call prepare() before using the vector index.');
    return this.#dimensions;
  }
}

/**
 * Embeds jobs that have no vector yet, newest first, one batch. The worker calls it in a loop; returns how many
 * jobs were embedded (0: nothing waiting). The first call learns the model's vector size from one sample.
 */
export async function embedWaitingJobs(index: VectorIndex, embedder: Embedder, options: { batch?: number; now?: () => Date } = {}): Promise<number> {
  const batch = options.batch ?? 32;
  const stored = await index.storedModel();
  if (stored !== null && stored !== embedder.model) {
    // Another model made the stored vectors: remove them now, even when no job is waiting, so search never
    // compares two models' vectors. One short probe tells the new model's vector size.
    const [probe] = await embedder.embed(['job'], 'document');
    if (!probe) throw new Error('The embedder returned no vector.');
    await index.prepare(embedder.model, probe.length);
  }
  const jobs = await index.waiting(batch);
  if (!jobs.length) return 0;
  const vectors = await embedder.embed(jobs.map(jobText), 'document');
  if (vectors.length !== jobs.length) throw new Error('The embedder returned the wrong number of vectors.');
  // A new model removes every stored vector (they cannot be compared); these jobs are simply the first redone.
  await index.prepare(embedder.model, vectors[0]!.length);
  await index.upsert(jobs.map((job, position) => ({ jobId: job.id, contentHash: job.contentHash, vector: vectors[position]! })),
    (options.now ?? (() => new Date()))().toISOString());
  return jobs.length;
}
