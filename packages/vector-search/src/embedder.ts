/**
 * Turns text into meaning vectors for hybrid search (docs/features/hybrid-search.md).
 *
 * Two ways, both free to start:
 *   - `local`: a small open model (all-MiniLM-L6-v2, ~23 MB) run inside the process with transformers.js. No server,
 *     no key. The model downloads once from Hugging Face into JOBPILOT_MODEL_CACHE_DIR.
 *   - `openai-compatible`: any /v1/embeddings endpoint: Ollama on your own machine (free), or a paid provider.
 *
 * Vectors are normalized to length 1, so cosine distance in the index is 1 - similarity.
 */

export type EmbedKind = 'query' | 'document';

export interface Embedder {
  /** Identifies the vectors: stored vectors from another model are rebuilt, never compared. */
  readonly model: string;
  embed(texts: string[], kind: EmbedKind): Promise<Float32Array[]>;
}

export class EmbeddingError extends Error {}

export const DEFAULT_LOCAL_MODEL = 'Xenova/all-MiniLM-L6-v2';
export const DEFAULT_OLLAMA_MODEL = 'nomic-embed-text';

export function normalize(vector: ArrayLike<number>): Float32Array {
  let length = 0;
  for (let index = 0; index < vector.length; index++) length += vector[index]! * vector[index]!;
  length = Math.sqrt(length);
  if (!Number.isFinite(length) || length === 0) throw new EmbeddingError('The model returned an empty vector.');
  const out = new Float32Array(vector.length);
  for (let index = 0; index < vector.length; index++) out[index] = vector[index]! / length;
  return out;
}

/** Some models are trained with a task prefix and match noticeably worse without it. */
function withPrefix(model: string, text: string, kind: EmbedKind): string {
  if (/nomic-embed/i.test(model)) return `${kind === 'query' ? 'search_query' : 'search_document'}: ${text}`;
  if (/(^|\/)(e5|multilingual-e5)/i.test(model)) return `${kind === 'query' ? 'query' : 'passage'}: ${text}`;
  return text;
}

type FeatureExtractor = (texts: string[], options: { pooling: 'mean'; normalize: boolean }) => Promise<{ tolist(): number[][] }>;

/** transformers.js, loaded on first use. It is an optional dependency: a clear error if it is not installed. */
export class LocalEmbedder implements Embedder {
  readonly model: string;
  readonly #cacheDir: string;
  #extractor: Promise<FeatureExtractor> | undefined;

  constructor(model = DEFAULT_LOCAL_MODEL, cacheDir = '.data/models') {
    this.model = model; this.#cacheDir = cacheDir;
  }

  async embed(texts: string[], kind: EmbedKind): Promise<Float32Array[]> {
    if (!texts.length) return [];
    const extractor = await this.#load();
    const output = await extractor(texts.map((text) => withPrefix(this.model, text, kind)), { pooling: 'mean', normalize: true });
    return output.tolist().map(normalize);
  }

  #load(): Promise<FeatureExtractor> {
    this.#extractor ??= (async () => {
      let library: { pipeline: (task: string, model: string, options: object) => Promise<unknown>; env: { cacheDir: string } };
      try {
        library = await import('@huggingface/transformers') as never;
      } catch {
        this.#extractor = undefined;
        throw new EmbeddingError('Local embeddings need the optional package @huggingface/transformers. Run: pnpm install (on Fedora: it downloads ONNX Runtime once).');
      }
      library.env.cacheDir = this.#cacheDir;
      try {
        return await library.pipeline('feature-extraction', this.model, { dtype: 'q8' }) as FeatureExtractor;
      } catch (error) {
        this.#extractor = undefined; // try again later (a first download can fail on a bad network)
        throw new EmbeddingError(`Could not load the embedding model ${this.model}: ${error instanceof Error ? error.message : 'unknown error'}`);
      }
    })();
    return this.#extractor;
  }
}

/** POST {baseUrl}/embeddings, as Ollama (http://localhost:11434/v1), LM Studio, OpenAI and others serve it. */
export class OpenAiCompatibleEmbedder implements Embedder {
  readonly model: string;
  readonly #url: string;
  readonly #apiKey: string | undefined;
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;

  constructor(options: { baseUrl: string; model: string; apiKey?: string; timeoutMs?: number; fetch?: typeof fetch }) {
    const base = new URL(options.baseUrl);
    if (base.protocol !== 'https:' && !['localhost', '127.0.0.1', '::1', 'ollama', 'host.docker.internal'].includes(base.hostname)) {
      throw new EmbeddingError('JOBPILOT_EMBEDDING_BASE_URL must use https, except for a model server on this machine or in Docker.');
    }
    this.model = options.model;
    this.#url = `${options.baseUrl.replace(/\/+$/, '')}/embeddings`;
    this.#apiKey = options.apiKey;
    this.#timeoutMs = options.timeoutMs ?? 30_000;
    this.#fetch = options.fetch ?? fetch;
  }

  async embed(texts: string[], kind: EmbedKind): Promise<Float32Array[]> {
    if (!texts.length) return [];
    let response: Response;
    try {
      response = await this.#fetch(this.#url, {
        method: 'POST', signal: AbortSignal.timeout(this.#timeoutMs),
        headers: { 'content-type': 'application/json', ...(this.#apiKey ? { authorization: `Bearer ${this.#apiKey}` } : {}) },
        body: JSON.stringify({ model: this.model, input: texts.map((text) => withPrefix(this.model, text, kind)) }),
      });
    } catch (error) {
      throw new EmbeddingError(`The embedding server did not answer (${error instanceof Error ? error.name : 'error'}). Is it running?`);
    }
    if (!response.ok) throw new EmbeddingError(`The embedding server answered HTTP ${response.status}.`);
    const body = await response.json().catch(() => null) as { data?: Array<{ index?: number; embedding?: unknown }> } | null;
    const rows = body?.data;
    if (!Array.isArray(rows) || rows.length !== texts.length) throw new EmbeddingError('The embedding server returned the wrong number of vectors.');
    return [...rows].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((row) => {
      if (!Array.isArray(row.embedding) || !row.embedding.every((value) => typeof value === 'number')) {
        throw new EmbeddingError('The embedding server returned a vector that is not a list of numbers.');
      }
      return normalize(row.embedding as number[]);
    });
  }
}

export interface VectorSearchConfig {
  embedder: Embedder;
  /** Lowest similarity (0-1) shown as "similar to your search". */
  minSimilarity: number;
  /** At most this many similar jobs under the word matches. */
  maxSimilar: number;
}

/** Reads JOBPILOT_VECTOR_SEARCH and friends (.env.example). Null when off (the default). */
export function vectorSearchFromEnv(env: Record<string, string | undefined> = process.env): VectorSearchConfig | null {
  const mode = (env.JOBPILOT_VECTOR_SEARCH ?? 'off').trim().toLowerCase();
  if (mode === '' || mode === 'off' || mode === 'false') return null;
  const minSimilarity = readNumber(env.JOBPILOT_VECTOR_MIN_SIMILARITY, 0.5, 0, 1, 'JOBPILOT_VECTOR_MIN_SIMILARITY');
  const maxSimilar = readNumber(env.JOBPILOT_VECTOR_MAX_SIMILAR, 10, 1, 50, 'JOBPILOT_VECTOR_MAX_SIMILAR');
  if (!Number.isInteger(maxSimilar)) throw new EmbeddingError('JOBPILOT_VECTOR_MAX_SIMILAR must be a whole number.');
  const model = env.JOBPILOT_EMBEDDING_MODEL?.trim();
  if (mode === 'local') {
    return { embedder: new LocalEmbedder(model || DEFAULT_LOCAL_MODEL, env.JOBPILOT_MODEL_CACHE_DIR?.trim() || '.data/models'), minSimilarity, maxSimilar };
  }
  if (mode === 'openai-compatible') {
    const baseUrl = env.JOBPILOT_EMBEDDING_BASE_URL?.trim();
    if (!baseUrl) throw new EmbeddingError('JOBPILOT_VECTOR_SEARCH=openai-compatible needs JOBPILOT_EMBEDDING_BASE_URL (for Ollama: http://localhost:11434/v1).');
    return { embedder: new OpenAiCompatibleEmbedder({ baseUrl, model: model || DEFAULT_OLLAMA_MODEL, apiKey: env.JOBPILOT_EMBEDDING_API_KEY?.trim() || undefined }), minSimilarity, maxSimilar };
  }
  throw new EmbeddingError('JOBPILOT_VECTOR_SEARCH must be off, local or openai-compatible.');
}

function readNumber(value: string | undefined, fallback: number, min: number, max: number, name: string): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) throw new EmbeddingError(`${name} must be between ${min} and ${max}.`);
  return parsed;
}

/** The text a job is embedded from: what it is, more than every detail. Models read about 256 words at most. */
export function jobText(job: { title: string; company: string; description: string | null }): string {
  const description = (job.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 1_200);
  return `${job.title}. ${job.company}.${description ? ` ${description}` : ''}`;
}
