# Hybrid search: words first, then "Similar to your search"

Job search matches **words** (with [other spellings and job titles](recommendations.md#words-and-titles)). That is
fast, predictable and explainable, but it misses a job that describes the same work in different words. Hybrid
search adds a second list under the word matches: jobs **close in meaning** that the words did not find.

Off by default. Free to run: an open model inside JobPilot, or Ollama on your own machine.

```mermaid
flowchart LR
  Q[Search: 'api services'] --> W[Word search<br/>pg_trgm indexes · SQLite FTS5]
  Q --> E[Embed the search<br/>384 numbers]
  E --> V[pgvector HNSW · sqlite-vec: nearest 100 jobs]
  V --> F[Same filters as the word search<br/>location, pay, excluded words, duplicates<br/>minus jobs the words found]
  W --> R1[Word matches, each with its reason]
  F --> R2[Similar to your search, with % similar]
```

## What you see

- **Word matches**, as before, each card saying why: *"kubernetes" in description (same thing)*, *Title: node.js developer*.
- **Similar to your search** (first page only, at most 10): each card says how close, e.g. *72% similar in meaning*,
  and the list reminds you to check the title before you apply. A job is never in both lists.
- If the model is down, the word matches still load and the similar list says it is unavailable.

## Turn it on

```bash
# .env, either:
JOBPILOT_VECTOR_SEARCH=local                 # free, in-process, all-MiniLM-L6-v2 (~23 MB, downloads once)
# or, with Ollama on Fedora (curl -fsSL https://ollama.com/install.sh | sh; ollama pull nomic-embed-text):
JOBPILOT_VECTOR_SEARCH=openai-compatible
JOBPILOT_EMBEDDING_BASE_URL=http://localhost:11434/v1

pnpm vectors:check     # loads the model, checks it ranks meaning sensibly, shows how many jobs have vectors
```

Restart the API and the worker. The worker embeds jobs in the background, newest first, 32 at a time, and again
when a posting changes; vectors of closed jobs are removed. All settings are in `.env.example` (*Hybrid search*).

## How it works

| Piece | Where | Notes |
|---|---|---|
| Embedding model | `packages/vector-search/src/embedder.ts` | `local`: transformers.js (Apache-2.0, optional dependency) running ONNX Runtime. `openai-compatible`: any `/v1/embeddings` server. Vectors are normalized. nomic and e5 models get their task prefixes. |
| Vector index | `packages/vector-search/src/vector-index.ts` | On PostgreSQL: pgvector `job_vectors` with an HNSW cosine index (when the model has ≤ 2,000 dimensions; above that an exact scan). On SQLite: sqlite-vec (MIT/Apache-2.0) `vec0` table with cosine distance. `job_embeddings` (migration 046) records each job's posting hash, so changed postings are embedded again. |
| Background embedding | worker loop `vectors` | 32 jobs per batch; on a model error it retries after 5 minutes. |
| Similar jobs | `packages/vector-search/src/similar-jobs.ts` | Nearest 100 above `JOBPILOT_VECTOR_MIN_SIMILARITY` (default 0.5), then `listJobs` with `similarIds`: every filter, duplicates hidden, word matches removed. The search's vector is cached for 10 minutes. |
| Match reasons | `wordMatchReason` in `packages/matching/src/roles.ts` | Same terms, same order as the SQL, so a listed job always has a reason. |

**Changing the model** removes every stored vector (two models' vectors cannot be compared) and the worker embeds
everything again. With 10,000 jobs, the local model takes a few minutes on a small server.

## Trade-offs

- **Explainable vs found.** Word matches say exactly why. Similar jobs only say how close: the model cannot point at a
  word. That is why they are a separate, labelled list and never mixed into the word matches.
- **Space and memory.** About 1.5 KB per job (384 numbers): 100,000 jobs ≈ 150 MB. The local model adds about
  100 MB of memory to the API and the worker each, and about 60 MB of ONNX Runtime to the Docker image.
- **Privacy.** Only job postings (public) and search words go to the model; never a CV or profile. With `local`
  or Ollama, nothing leaves the server.
- **Not used for matching (yet).** Saved searches and the fit score still use words. Meaning could widen matches
  later, after the similarity floor is tuned on real searches.
- **Two index engines.** pgvector on PostgreSQL (production), sqlite-vec on SQLite (development). `tests/postgres.integration.test.ts` checks nearest, prune and rebuild on pgvector.
- sqlite-vec is pre-1.0 (0.1.x): its file format may change on an upgrade, which at worst means re-embedding.

## Tests

`tests/hybrid-search.test.ts` (settings, the OpenAI-compatible client, embedding pass, filters and duplicates,
match reasons) and `tests/hybrid-search-api.integration.test.ts` (the real API with a fake Ollama, including a
stopped model). They use a stand-in model (`tests/support/concept-embeddings.ts`) so they need no download; run
`pnpm vectors:check` to try the real model.
