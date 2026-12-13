// Shared plumbing for the non-keyword search modes (regex and similar) used by long_search, history, recall and doc_search.
// Keyword mode is untouched and never reaches this module. Both modes return a top-k list (1..10, default 5), never a page.
import { VaultToolError } from "./memory-store.mjs";
import { searchMemories } from "./memory-db.mjs";
import { REGEX_LIMITS, validateRegex, regexRankMemories } from "./regex-search.mjs";
import { similarRank } from "./similar-search.mjs";

export const SEARCH_MODES = Object.freeze(["keyword", "regex", "similar"]);
export const SEARCH_METHODS = Object.freeze(["auto", "embedding", "chars"]);
export const TOP_K = Object.freeze({ default: 5, max: 10 });
// Literal on purpose: this module sits in an import cycle (memory-store <-> weekly-memory), so it must not read another module's exports while it evaluates. A test pins it to REGEX_LIMITS.maxRows.
export const CANDIDATE_CAP = 500;
const fail = (code, message) => new VaultToolError(code, message);

/**
 * Validate the mode-related arguments. Returns `{ mode: "keyword" }` untouched for the default mode, otherwise
 * `{ mode, limit, query, flags?, method? }`. `teamScope` marks the external team backend, which only supports keyword.
 */
export function parseSearchMode(args = {}, { teamScope = false } = {}) {
  const mode = args.mode ?? "keyword";
  if (!SEARCH_MODES.includes(mode)) throw fail("invalid_mode", `mode must be one of ${SEARCH_MODES.join(", ")}.`);
  if (mode === "keyword") {
    if (args.method !== undefined || args.flags !== undefined) throw fail("invalid_mode", "method and flags apply only to mode similar or regex.");
    return { mode };
  }
  if (teamScope) throw fail("unsupported_mode", "Team memory supports keyword search only; use mode keyword.");
  if (args.offset !== undefined && args.offset !== 0) throw fail("invalid_offset", `mode ${mode} returns a top-${TOP_K.max} list and does not paginate; omit offset.`);
  const limit = args.limit ?? TOP_K.default;
  if (!Number.isInteger(limit) || limit < 1 || limit > TOP_K.max) throw fail("invalid_limit", `mode ${mode} returns at most ${TOP_K.max} results; limit must be an integer from 1 to ${TOP_K.max}.`);
  if (typeof args.query !== "string" || !args.query.trim()) throw fail("invalid_query", `mode ${mode} requires a non-empty query.`);
  if (mode === "regex") {
    if (args.method !== undefined) throw fail("invalid_method", "method applies only to mode similar.");
    const { flags } = validateRegex(args.query, args.flags ?? REGEX_LIMITS.defaultFlags);
    return { mode, limit, query: args.query, flags };
  }
  if (args.flags !== undefined) throw fail("invalid_mode", "flags apply only to mode regex.");
  const method = args.method ?? "auto";
  if (!SEARCH_METHODS.includes(method)) throw fail("invalid_method", `method must be one of ${SEARCH_METHODS.join(", ")}.`);
  return { mode, limit, query: args.query, method };
}

/**
 * Newest rows for the given filters, one namespace per entry, merged newest first and capped. Content is cut at the scan cap.
 * The filters are returned too, so an embedding search can scan the whole namespace instead of the capped rows.
 */
export function candidateRows(db, filters) {
  const list = Array.isArray(filters) ? filters : [filters];
  const lists = list.map((filter) => searchMemories(db, { ...filter, query: undefined, offset: 0, limit: CANDIDATE_CAP + 1, excerptChars: REGEX_LIMITS.maxScanChars }));
  const rows = lists.flat().sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)) || b.id - a.id);
  return { rows: rows.slice(0, CANDIDATE_CAP), capped: rows.length > CANDIDATE_CAP, filters: list };
}

// The whole-store embedding scan covers what `memory embed` keeps embedded: active knowledge. A search over other kinds or
// statuses (`history` passes null for both) ranks its newest capped rows instead, which its own backfill can fill. Undefined
// means the searchMemories defaults, active and knowledge.
const activeKnowledgeOnly = (filters) => filters.every((filter) => (filter.status === undefined ? "active" : filter.status) === "active"
  && (filter.kind === undefined ? "knowledge" : filter.kind) === "knowledge");

/**
 * Rank candidate rows. Each result is the memory plus `score`+`match` (regex) or `similarity` (similar).
 * Regex and character similarity read the capped rows; embeddings scan every memory the filters select when those are active
 * knowledge, and the capped rows otherwise.
 * `backfill: false` ranks with the stored embeddings only and never writes vectors, for side-effect-free evaluation.
 */
export async function rankCandidates(vault, db, { rows, capped, filters }, parsed, { backfill = true } = {}) {
  if (parsed.mode === "regex") {
    const { results, scanned, truncated } = await regexRankMemories(rows, parsed.query, { flags: parsed.flags, limit: parsed.limit });
    return {
      results: results.map(({ memory, score, match }) => ({ ...memory, score, match })),
      search: { mode: "regex", method: "regex", flags: parsed.flags, candidates: rows.length, scanned, truncated: truncated || capped },
    };
  }
  const scan = activeKnowledgeOnly(filters) ? { filters } : undefined;
  const { results, search } = await similarRank(vault, db, rows, parsed.query, { method: parsed.method, limit: parsed.limit, backfill, scan });
  return { results: results.map(({ memory, similarity }) => ({ ...memory, similarity })), search: { ...search, truncated: search.truncated ?? capped } };
}
