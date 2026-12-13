import { EMBEDDING_BATCH_SIZE, embedTexts, requireEmbedder, resolveEmbedder } from "./embeddings.mjs";
import { dbTransaction, getEmbeddings, getMemory, memoryEmbeddingInput, memoryVectorScan, MEMORY_EMBEDDING_CONTENT_LIMIT, nullEquals, openVaultMemoryDb, putEmbeddings } from "./memory-db.mjs";
import { requireProject, VaultToolError } from "./memory-store.mjs";
import { loadSettings } from "./settings.mjs";
import { cosine, packVector, rankByCharSimilarity, unpackVector } from "./similarity.mjs";

const fail = (message) => new VaultToolError("embedding_unavailable", message);
const newerFirst = (a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : b.id - a.id);
const round = (score) => Math.round(Math.max(0, Math.min(1, score)) * 10_000) / 10_000;

async function embedBatch(db, embedder, batch, timeoutMs) {
  const vectors = await embedTexts(embedder, batch.map(({ text }) => text), { timeoutMs });
  dbTransaction(db, () => putEmbeddings(db, embedder.model, batch.map(({ memoryId, textHash }, index) => ({
    memoryId, textHash, vector: packVector(vectors[index]), dim: vectors[index].length,
  }))));
  return vectors;
}

const LITTLE_ENDIAN = new Uint8Array(Uint32Array.of(1).buffer)[0] === 1;

// The stored vector when it embeds the row's present text and decodes to finite numbers; otherwise null, which makes the row
// missing (and eligible for backfill) exactly as an absent vector is. Vectors are stored as little-endian float32, so on a
// little-endian machine an aligned payload is read in place instead of copied.
function usableVector(stored, entry) {
  if (stored?.textHash !== entry.textHash || !(stored.dim > 0)) return null;
  const bytes = stored.vector;
  let vector;
  if (LITTLE_ENDIAN && bytes?.byteLength === stored.dim * 4 && bytes.byteOffset % 4 === 0) vector = new Float32Array(bytes.buffer, bytes.byteOffset, stored.dim);
  else {
    try { vector = unpackVector(bytes, stored.dim); } catch { return null; }
  }
  for (let index = 0; index < vector.length; index++) if (!Number.isFinite(vector[index])) return null;
  return vector;
}

/**
 * Candidates for the embedding pass, as a factory that can be iterated twice: once for coverage, once for scoring.
 * Listed: the caller's rows with their stored vectors (the newest-500 candidate set). Scanned: every memory the namespace
 * filters select, streamed from the store with its vector, so nothing outside a cap is ever missed.
 */
function listedCandidates(db, rows, model) {
  const stored = getEmbeddings(db, model, rows.map(({ id }) => id));
  return () => rows.map((row) => ({ row, stored: stored.get(row.id) }));
}
function scannedCandidates(db, filters, model) {
  return function* () {
    const seen = new Set();
    for (const filter of filters) {
      for (const row of memoryVectorScan(db, filter, model)) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        yield { row, stored: row.dim == null ? undefined : { dim: row.dim, vector: row.vector, textHash: row.textHash } };
      }
    }
  };
}

// Keep the best `limit` entries by score, newer first on ties, without holding every score.
function keepTop(top, item, limit) {
  const better = (a, b) => a.score > b.score || (a.score === b.score && newerFirst(a.row, b.row) < 0);
  if (top.length === limit && !better(item, top[top.length - 1])) return;
  let index = top.length;
  while (index > 0 && better(item, top[index - 1])) index--;
  top.splice(index, 0, item);
  if (top.length > limit) top.pop();
}

/**
 * Rank memories for a similar search. `rows` are the newest candidates (at most 500 per scope), used by character similarity
 * and, without `scan`, by embeddings too. With `scan: { filters }` (the namespace filters that produced `rows`), the embedding
 * pass covers every stored memory those filters select instead, streaming vectors from the store; `auto` still ranks by
 * embedding only when every one of them has a current vector after backfill, and otherwise falls back to `rows` by characters.
 */
export async function similarRank(vault, db, rows, query, { method = "auto", limit = 5, backfill = true, timeoutMs, scan } = {}) {
  if (!["auto", "embedding", "chars"].includes(method)) throw new VaultToolError("invalid_method", "Similar search method must be auto, embedding or chars.");
  if (!Number.isInteger(limit) || limit < 1 || limit > 10) throw new VaultToolError("invalid_limit", "Similar search limit must be an integer from 1 to 10.");
  const search = { mode: "similar", candidates: rows.length };
  const byChars = (metadata = {}) => ({
    results: rankByCharSimilarity(rows, query, { limit: rows.length })
      .sort((a, b) => b.score - a.score || newerFirst(a.row, b.row)).slice(0, limit)
      .map(({ row, score }) => ({ memory: row, similarity: round(score) })),
    search: { ...search, method: "chars", ...metadata },
  });
  if (method === "chars") return byChars();
  const embedder = await resolveEmbedder(vault);
  if (!embedder.available) {
    if (method === "embedding") requireEmbedder(embedder);
    return byChars({ fallback: embedder.reason });
  }
  const settings = loadSettings(vault).embedding;
  const deadline = performance.now() + (timeoutMs ?? settings.timeoutMs);
  const candidates = scan ? scannedCandidates(db, scan.filters, embedder.model) : listedCandidates(db, rows, embedder.model);

  // Coverage pass: count usable vectors and collect the newest missing ones the backfill may embed.
  const budget = backfill ? settings.backfillPerCall : 0;
  const missing = [];
  let total = 0;
  let covered = 0;
  let withheld = 0;
  // The embedding input of every candidate, by id: the scoring pass reuses it instead of hashing and secret-scanning each text again.
  const hashes = new Map();
  for (const { row, stored } of candidates()) {
    total++;
    const entry = memoryEmbeddingInput(row);
    hashes.set(row.id, entry.textHash);
    if (entry.withheld) withheld++;
    if (usableVector(stored, entry)) covered++;
    else if (missing.length < budget) missing.push(entry);
  }

  const fresh = new Map();
  let backfillError;
  for (let start = 0; start < missing.length; start += EMBEDDING_BATCH_SIZE) {
    const remainingMs = Math.ceil(deadline - performance.now());
    if (remainingMs <= 0) break;
    const batch = missing.slice(start, start + EMBEDDING_BATCH_SIZE);
    try {
      const completed = await embedBatch(db, embedder, batch, remainingMs);
      for (let index = 0; index < batch.length; index++) fresh.set(batch[index].memoryId, { textHash: batch[index].textHash, vector: completed[index] });
    } catch (error) {
      if (error.code !== "embedding_unavailable") throw error;
      backfillError = error;
      break;
    }
  }
  const embedded = covered + fresh.size;
  const pending = total - embedded;
  const metadata = { model: embedder.model, embedded, pending, ...(scan ? { scanned: total } : {}), ...(withheld ? { withheld } : {}) };
  const unavailable = (reason) => {
    if (method === "embedding") throw fail(`${reason}. ${backfillError ? `${backfillError.message} ` : ""}Run vault-cli memory embed to backfill active knowledge.`);
    return byChars({ ...metadata, fallback: backfillError ? `${reason}; ${shortReason(backfillError)}` : reason });
  };
  if (pending > 0) return unavailable(`embeddings incomplete: ${pending} of ${total} candidates pending`);
  const embeddingSearch = { ...search, candidates: total, method: "embedding", ...metadata, ...(scan ? { truncated: false } : {}) };
  if (total === 0) return { results: [], search: embeddingSearch };

  try {
    const [queryVector] = await embedTexts(embedder, [query], { timeoutMs: Math.ceil(deadline - performance.now()) });
    // Scoring pass: decode one vector at a time and keep only the top `limit`, so a large store never sits in memory.
    const top = [];
    let changed = 0;
    for (const { row, stored } of candidates()) {
      const textHash = hashes.get(row.id);
      const vector = textHash === undefined ? null : (fresh.get(row.id)?.textHash === textHash ? fresh.get(row.id).vector : null) ?? usableVector(stored, { textHash });
      // A memory added, or a vector rewritten, since the coverage pass: the set is no longer fully embedded.
      if (!vector) { changed++; continue; }
      if (vector.length !== queryVector.length) throw fail("Stored and new embedding dimensions do not match. Check the local server or configure a model with a distinct name.");
      keepTop(top, { row, score: cosine(vector, queryVector) }, limit);
    }
    if (changed > 0) return unavailable(`embeddings incomplete: ${changed} of ${total} candidates pending`);
    // A scan streams only the fields the embedding reads; callers get the whole memory row, as from the candidate set.
    const results = top.map(({ row, score }) => ({ memory: scan ? getMemory(db, row.id) : row, similarity: round(score) }));
    return { results, search: embeddingSearch };
  } catch (error) {
    if (method === "embedding" || error.code !== "embedding_unavailable") throw error;
    return byChars({ ...metadata, fallback: shortReason(error) });
  }
}

function shortReason(error) {
  const sentenceEnd = error.message.indexOf(". ");
  const message = sentenceEnd === -1 ? error.message : error.message.slice(0, sentenceEnd);
  return message[0].toLowerCase() + message.slice(1);
}

export async function embedMemoryScope(vault, { scope = "project", project, cwd, limit = 500 } = {}) {
  if (!["project", "global"].includes(scope) || (scope === "global" && project != null)) throw new VaultToolError("invalid_scope", "Choose a project or global scope.");
  if (!Number.isInteger(limit) || limit < 1 || limit > 5000) throw new VaultToolError("invalid_limit", "Embedding limit must be an integer from 1 to 5000.");
  const projectId = scope === "project" ? await requireProject(vault, { project, cwd }) : null;
  const embedder = requireEmbedder(await resolveEmbedder(vault));
  const { timeoutMs } = loadSettings(vault).embedding;
  const db = await openVaultMemoryDb(vault);
  const batchSize = 500;
  const select = (after) => db.prepare(`SELECT m.id, m.title, substr(m.content, 1, ${MEMORY_EMBEDDING_CONTENT_LIMIT}) AS content, m.updated_at AS "updatedAt", e.text_hash AS "textHash"
    FROM memories m LEFT JOIN memory_embeddings e ON e.memory_id = m.id AND e.model = ?
    WHERE m.scope = ? AND ${nullEquals(db, "m.project")} AND m.team_id = '' AND m.kind = 'knowledge' AND m.status = 'active'
      ${after ? "AND (m.updated_at, m.id) < (?, ?)" : ""} ORDER BY m.updated_at DESC, m.id DESC LIMIT ${batchSize}`);
  const first = select(false);
  const next = select(true);
  let cursor;
  let embedded = 0;
  let remaining = 0;
  const batch = [];
  async function flush() {
    await embedBatch(db, embedder, batch, timeoutMs);
    embedded += batch.length;
    batch.length = 0;
  }
  for (;;) {
    const rows = cursor ? next.all(embedder.model, scope, projectId, cursor.updatedAt, cursor.id) : first.all(embedder.model, scope, projectId);
    for (const row of rows) {
      const entry = memoryEmbeddingInput(row);
      if (entry.textHash === row.textHash) continue;
      if (embedded + batch.length >= limit) { remaining++; continue; }
      batch.push(entry);
      if (batch.length === EMBEDDING_BATCH_SIZE) await flush();
    }
    if (rows.length < batchSize) break;
    cursor = rows.at(-1);
  }
  if (batch.length > 0) await flush();
  return { model: embedder.model, embedded, remaining };
}
