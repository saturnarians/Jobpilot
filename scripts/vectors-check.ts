/**
 * pnpm vectors:check — is hybrid search working on this machine? (docs/features/hybrid-search.md)
 *
 * 1. Loads the embedding model from your settings (the first run downloads the local model, ~23 MB).
 * 2. Checks it ranks meaning sensibly: "backend engineer" must be closer to "server-side developer" than to
 *    "pastry chef". A model that fails this would make "Similar to your search" noise.
 * 3. Shows how many jobs have vectors in the database, if it exists.
 *
 * Exit code 1 when something is wrong. Reads only; the worker does the embedding.
 */
import { existsSync } from 'node:fs';
import { vectorSearchFromEnv } from '../packages/vector-search/src/embedder.ts';

const config = vectorSearchFromEnv();
if (!config) {
  console.log('Hybrid search is off. Set JOBPILOT_VECTOR_SEARCH=local in .env (or openai-compatible with JOBPILOT_EMBEDDING_BASE_URL), then run this again.');
  process.exit(1);
}

const cosine = (a: Float32Array, b: Float32Array) => a.reduce((sum, value, index) => sum + value * b[index]!, 0);
const started = Date.now();
console.log(`Model: ${config.embedder.model}`);
let vectors: Float32Array[];
try {
  const [first] = await config.embedder.embed(['backend engineer'], 'query');
  vectors = [first!, ...await config.embedder.embed(['Server-side developer. Build APIs in Node.js.', 'Pastry chef. Bake bread and cakes.'], 'document')];
} catch (error) {
  console.log(`✗ ${error instanceof Error ? error.message : 'The model did not answer.'}`);
  console.log('  Local model: the first run needs to reach huggingface.co. Ollama: is `ollama serve` running, and the model pulled (ollama pull nomic-embed-text)?');
  process.exit(1);
}
const [query, close, far] = vectors;
const near = cosine(query!, close!), unrelated = cosine(query!, far!);
console.log(`Loaded and answered in ${((Date.now() - started) / 1000).toFixed(1)} s. Vector size: ${query!.length}.`);
console.log(`Similarity to "server-side developer": ${near.toFixed(2)}   to "pastry chef": ${unrelated.toFixed(2)}   (shown when ≥ ${config.minSimilarity})`);
let ok = near > unrelated;
if (!ok) console.log('✗ The model ranks an unrelated job closer. Use another model (JOBPILOT_EMBEDDING_MODEL).');
else if (near < config.minSimilarity) console.log(`! Related jobs score below JOBPILOT_VECTOR_MIN_SIMILARITY (${config.minSimilarity}); consider lowering it to about ${(near - 0.05).toFixed(2)}.`);
else console.log('✓ The model ranks meaning sensibly.');

const dbPath = process.env.JOBPILOT_DB_PATH ?? '.data/jobpilot.sqlite';
if (existsSync(dbPath)) {
  const { SqliteStore } = await import('../packages/persistence/src/sqlite-store.ts');
  const { VectorIndex } = await import('../packages/vector-search/src/vector-index.ts');
  const store = new SqliteStore(dbPath);
  try {
    const counts = await VectorIndex.open(store).counts();
    console.log(`Database: ${counts.embedded.toLocaleString()} jobs with vectors (${counts.model ?? 'none yet'}), ${counts.waiting.toLocaleString()} waiting for the worker.`);
    if (counts.model && counts.model !== config.embedder.model) console.log('! Stored vectors are from another model; the worker rebuilds them on its next pass.');
  } catch (error) {
    ok = false;
    console.log(`✗ ${error instanceof Error ? error.message : 'The vector index could not be read.'}`);
  } finally { store.close(); }
} else {
  console.log(`No database at ${dbPath} yet: run pnpm collect, then the worker.`);
}
process.exit(ok ? 0 : 1);
