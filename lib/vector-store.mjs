// Inspect and prune the stored embedding vectors (`memory_embeddings`) of a vault's memory store. Works on the default local
// SQLite file and, through the same SQL, on a configured PostgreSQL or MySQL store. Vectors are derived data: deleting one never
// changes knowledge, and the next similar search or `memory embed` recreates whatever is still needed.
import { VaultToolError } from "./memory-store.mjs";
import { MEMORY_EMBEDDING_CONTENT_LIMIT, dbTransaction, memoryEmbeddingInput } from "./memory-db.mjs";

const fail = (code, message) => new VaultToolError(code, message);
const NAMESPACES = ["vault", "project", "global"];

/**
 * Why a stored vector is or is not usable. Any memory a search can rank counts, not only active knowledge: `history` similar
 * search ranks journals, handoffs and archived or superseded entries too, and embeds them on demand. (A vector cannot outlive its
 * memory: the table's foreign key forbids it.)
 *   current   it embeds its memory's present text and has a valid float32 payload
 *   stale     the memory's text changed since it was embedded; a search treats it as missing
 *   invalid   its byte length is not dim × 4, so it cannot be decoded
 */
function vectorStatus(row) {
  if (!(row.dim > 0) || Number(row.bytes) !== row.dim * 4) return "invalid";
  return memoryEmbeddingInput({ id: row.memoryId, title: row.title, content: row.content }).textHash === row.textHash ? "current" : "stale";
}
const activeKnowledge = (row) => row.status === "active" && row.kind === "knowledge";

function namespaceFilter({ scope = "vault", project = null } = {}) {
  if (!NAMESPACES.includes(scope)) throw fail("invalid_scope", "Choose the whole vault, one project, or global memory.");
  if (scope === "project" && !project) throw fail("invalid_scope", "A project scope needs a project id.");
  if (scope !== "project" && project) throw fail("invalid_scope", "Only a project scope takes a project id.");
  if (scope === "vault") return { where: "", params: [] };
  return scope === "global"
    ? { where: "AND m.scope = 'global' AND m.team_id = ''", params: [] }
    : { where: "AND m.scope = 'project' AND m.project = ? AND m.team_id = ''", params: [project] };
}

// One pass over the vectors in a namespace, newest memory first.
function* vectorRows(db, filter, { model, memoryId } = {}) {
  const sql = `SELECT e.memory_id AS "memoryId", e.model, e.dim, length(e.vector) AS bytes, e.text_hash AS "textHash", e.created_at AS "createdAt",
      m.status, m.kind, m.scope, m.project, m.title, substr(m.content, 1, ${MEMORY_EMBEDDING_CONTENT_LIMIT}) AS content
    FROM memory_embeddings e JOIN memories m ON m.id = e.memory_id
    WHERE 1 = 1 ${filter.where} ${model ? "AND e.model = ?" : ""} ${memoryId ? "AND e.memory_id = ?" : ""}
    ORDER BY e.memory_id DESC, e.model`;
  yield* db.prepare(sql).iterate(...filter.params, ...(model ? [model] : []), ...(memoryId ? [memoryId] : []));
}

/**
 * Count stored vectors per model by status, with their dimensions and payload bytes, and the active knowledge entries of the
 * namespace that each model covers. Read-only.
 */
export function vectorInventory(db, { scope = "vault", project = null } = {}) {
  const filter = namespaceFilter({ scope, project });
  const models = new Map();
  for (const row of vectorRows(db, filter)) {
    const entry = models.get(row.model) ?? { model: row.model, vectors: 0, current: 0, stale: 0, invalid: 0, dims: new Set(), bytes: 0, coveredActive: 0 };
    const status = vectorStatus(row);
    entry.vectors++;
    entry[status]++;
    if (status === "current" && activeKnowledge(row)) entry.coveredActive++;
    if (row.dim > 0) entry.dims.add(row.dim);
    entry.bytes += Number(row.bytes) || 0;
    models.set(row.model, entry);
  }
  const active = Number(db.prepare(`SELECT COUNT(*) AS n FROM memories m WHERE m.kind = 'knowledge' AND m.status = 'active' ${filter.where || "AND m.team_id = ''"}`).get(...filter.params).n);
  // `current` counts every usable vector, journals included; `coverage` is how much of the active knowledge recall and
  // long_search rank that model already embeds.
  const list = [...models.values()].sort((a, b) => b.vectors - a.vectors || (a.model < b.model ? -1 : 1))
    .map(({ dims, coveredActive, ...entry }) => ({ ...entry, dims: [...dims].sort((a, b) => a - b), coverage: { current: coveredActive, active } }));
  const totals = list.reduce((sum, entry) => {
    for (const key of ["vectors", "current", "stale", "invalid", "bytes"]) sum[key] += entry[key];
    return sum;
  }, { vectors: 0, current: 0, stale: 0, invalid: 0, bytes: 0 });
  return { scope, project, activeKnowledge: active, models: list, totals, prunable: totals.stale + totals.invalid };
}

/** Every stored vector of one memory, one entry per model, with its status. Read-only. */
export function memoryVectors(db, memoryId) {
  if (!Number.isSafeInteger(memoryId) || memoryId < 1) throw fail("invalid_id", "A positive integer memory id is required.");
  return [...vectorRows(db, { where: "", params: [] }, { memoryId })].map((row) => ({
    model: row.model, dim: row.dim, bytes: Number(row.bytes), createdAt: row.createdAt, status: vectorStatus(row),
    memory: { status: row.status, kind: row.kind, scope: row.scope, project: row.project ?? null, title: row.title },
  }));
}

/**
 * Delete vectors no search can use (stale and invalid), and with `model` every vector of that model, for example after switching
 * embedding models. `dryRun` counts without deleting. Returns per-model counts of what was (or would be) deleted.
 */
export function pruneVectors(db, { scope = "vault", project = null, model = null, dryRun = false } = {}) {
  const filter = namespaceFilter({ scope, project });
  if (model !== null && (typeof model !== "string" || !model.trim())) throw fail("invalid_model", "model must be a model name.");
  const doomed = [];
  for (const row of vectorRows(db, filter)) {
    const status = vectorStatus(row);
    if (status !== "current" || (model !== null && row.model === model)) doomed.push({ memoryId: row.memoryId, model: row.model, textHash: row.textHash, status: row.model === model ? "model" : status });
  }
  const byModel = {};
  for (const { model: name, status } of doomed) {
    byModel[name] ??= { stale: 0, invalid: 0, model: 0 };
    byModel[name][status]++;
  }
  let deleted = 0;
  if (!dryRun && doomed.length) {
    // Another process (an MCP backfill or `memory embed`) may rewrite a stale or invalid vector in place between the scan and the
    // delete. A stale vector goes only if it still carries the hash that was classified; an invalid one only while it is still
    // undecodable, since a repair keeps the same text hash. A dropped model's vectors go regardless.
    const statements = {
      stale: db.prepare("DELETE FROM memory_embeddings WHERE memory_id = ? AND model = ? AND text_hash = ?"),
      invalid: db.prepare("DELETE FROM memory_embeddings WHERE memory_id = ? AND model = ? AND NOT (dim > 0 AND length(vector) = dim * 4)"),
      model: db.prepare("DELETE FROM memory_embeddings WHERE memory_id = ? AND model = ?"),
    };
    dbTransaction(db, () => {
      for (const { memoryId, model: name, textHash, status } of doomed) {
        const result = status === "stale" ? statements.stale.run(memoryId, name, textHash) : statements[status].run(memoryId, name);
        deleted += Number(result.changes ?? 0);
      }
    });
  }
  return { scope, project, dryRun, deleted, matched: doomed.length, models: byModel };
}

export function renderVectorInventory(inventory) {
  const where = inventory.scope === "vault" ? "the whole vault" : inventory.scope === "global" ? "global memory" : `project ${inventory.project}`;
  const lines = [`Stored vectors in ${where}: ${inventory.totals.vectors} (${(inventory.totals.bytes / 1024).toFixed(1)} KiB); ${inventory.activeKnowledge} active knowledge memories.`];
  for (const entry of inventory.models) {
    lines.push(`  ${entry.model}  dim ${entry.dims.join("/") || "?"}  ${entry.vectors} vectors: ${entry.current} current (covers ${entry.coverage.current} of ${inventory.activeKnowledge} active knowledge), ${entry.stale} stale, ${entry.invalid} invalid`);
  }
  if (inventory.models.length === 0) lines.push("  No vectors yet. Run vault-cli memory embed, or search with mode similar, once a local embedding model is available.");
  if (inventory.prunable) lines.push(`${inventory.prunable} vectors are unusable; vault-cli memory vectors --prune --dry-run shows what --prune would delete.`);
  return lines.join("\n");
}
