// Retrieval regression evaluation: run user-written cases against recall, long_search and doc_search and report where the expected
// memories and notes rank. Evaluation must not change what it measures, so it never goes through the MCP tools: it opens the store
// read-only, calls the ranking halves (no read counts), never backfills embeddings and pins the recency clock with `now`.
// No model is involved; it measures retrieval, not answers.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AGENT_ROLES, SCOPES, VaultToolError, searchMemory } from "./memory-store.mjs";
import { getMemory, openVaultMemoryDbReadOnly } from "./memory-db.mjs";
import { rankLongSearch, rankRecall } from "./memory-tiers.mjs";
import { SEARCH_METHODS, SEARCH_MODES, TOP_K } from "./search-modes.mjs";
import { findSecretLabel } from "./secret-detector.mjs";
import { loadSettings } from "./settings.mjs";
import { tagAliasesFile } from "./tag-aliases.mjs";

export const EVAL_TOOLS = Object.freeze(["recall", "long_search", "doc_search"]);
/** Fewer valid cases than this in a group and its shares are withheld: they would be noise. */
export const MIN_CASES_FOR_SHARE = 5;
const KEYWORD_K = 20;
const MAX_TARGETS = 10;
const MAX_SUPERSEDE_HOPS = 20;
const CASE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const SLUG = /^[a-z0-9][a-z0-9._-]{0,119}$/;
const fail = (code, message) => new VaultToolError(code, message);
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function checkTarget(target, tool, where) {
  if (!isObject(target)) return `${where} must be an object with memory or path.`;
  const keys = Object.keys(target);
  if (keys.length !== 1 || !["memory", "path"].includes(keys[0])) return `${where} must have exactly one of memory or path.`;
  if (target.path !== undefined) {
    if (tool !== "doc_search") return `${where}: ${tool} returns memories; name a memory, not a path.`;
    const norm = typeof target.path === "string" ? path.posix.normalize(target.path) : "";
    if (!norm.endsWith(".md") || norm.startsWith("/") || norm.startsWith("..") || norm !== target.path) return `${where}.path must be a normalized vault-relative .md path.`;
    return null;
  }
  if (tool === "doc_search") return `${where}: doc_search returns notes; name a path, not a memory.`;
  const memory = target.memory;
  if (!isObject(memory)) return `${where}.memory must be an object.`;
  for (const key of Object.keys(memory)) if (!["scope", "project", "role", "slug"].includes(key)) return `${where}.memory has unknown field '${key}'.`;
  if (!["project", "global"].includes(memory.scope)) return `${where}.memory.scope must be project or global.`;
  if (memory.scope === "project" && typeof memory.project !== "string") return `${where}.memory.project is required for project scope.`;
  if (memory.scope === "global" && memory.project !== undefined) return `${where}.memory: global memory has no project.`;
  if (memory.role !== undefined && !AGENT_ROLES.includes(memory.role)) return `${where}.memory.role must be one of ${AGENT_ROLES.join(", ")}.`;
  if (typeof memory.slug !== "string" || !SLUG.test(memory.slug)) return `${where}.memory.slug must be a memory slug.`;
  return null;
}

/** Problems with one parsed case, in field order. An empty list means the case is well formed. */
function checkCase(item) {
  if (!isObject(item)) return ["A case must be a JSON object."];
  const errors = [];
  const allowed = new Set(["id", "tool", "query", "mode", "method", "flags", "scope", "project", "role", "k", "expect", "forbid", "note"]);
  for (const key of Object.keys(item)) if (!allowed.has(key)) errors.push(`Unknown field '${key}'.`);
  if (typeof item.id !== "string" || !CASE_ID.test(item.id)) errors.push("id must be 1–80 letters, digits, '.', '_' or '-'.");
  if (!EVAL_TOOLS.includes(item.tool)) errors.push(`tool must be one of ${EVAL_TOOLS.join(", ")}.`);
  if (typeof item.query !== "string" || !item.query.trim() || item.query.length > 4000) errors.push("query must be a non-empty string of at most 4000 characters.");
  else if (findSecretLabel(item.query)) errors.push(`query looks like a credential (${findSecretLabel(item.query)}); cases must not hold secrets.`);
  const mode = item.mode ?? "keyword";
  if (!SEARCH_MODES.includes(mode)) errors.push(`mode must be one of ${SEARCH_MODES.join(", ")}.`);
  if (item.method !== undefined && (mode !== "similar" || !SEARCH_METHODS.includes(item.method))) errors.push(`method applies only to mode similar and must be one of ${SEARCH_METHODS.join(", ")}.`);
  if (item.tool === "doc_search" && item.method === "embedding") errors.push("doc_search supports character similarity only; use method chars or auto.");
  if (item.flags !== undefined && (mode !== "regex" || typeof item.flags !== "string")) errors.push("flags apply only to mode regex.");
  const maxK = mode === "keyword" ? KEYWORD_K : TOP_K.max;
  if (item.k !== undefined && (!Number.isInteger(item.k) || item.k < 1 || item.k > maxK)) errors.push(`k must be an integer from 1 to ${maxK} for mode ${mode}.`);
  if (item.tool === "doc_search") {
    if (item.scope !== undefined && !SCOPES.includes(item.scope)) errors.push(`scope must be one of ${SCOPES.join(", ")} for doc_search.`);
  } else if (EVAL_TOOLS.includes(item.tool)) {
    const scope = item.scope ?? (item.project === undefined ? "global" : "project");
    if (!["project", "global"].includes(scope)) errors.push(`scope must be project or global for ${item.tool}.`);
    if (scope === "project" && typeof item.project !== "string") errors.push("project is required for project scope.");
    if (scope === "global" && item.project !== undefined) errors.push("global scope takes no project.");
  }
  if (item.project !== undefined && typeof item.project !== "string") errors.push("project must be a string.");
  if (item.role !== undefined && !AGENT_ROLES.includes(item.role)) errors.push(`role must be one of ${AGENT_ROLES.join(", ")}.`);
  for (const field of ["expect", "forbid"]) {
    const list = item[field];
    if (list === undefined && field === "forbid") continue;
    if (!Array.isArray(list) || (field === "expect" && list.length === 0) || list.length > MAX_TARGETS) {
      errors.push(`${field} must be ${field === "expect" ? "a non-empty" : "an"} array of at most ${MAX_TARGETS} targets.`);
      continue;
    }
    list.forEach((target, index) => { const problem = checkTarget(target, item.tool, `${field}[${index}]`); if (problem) errors.push(problem); });
  }
  if (item.note !== undefined && typeof item.note !== "string") errors.push("note must be a string.");
  return errors;
}

/**
 * Parse a JSONL case file. Blank lines and lines starting with `//` are skipped. Returns every well-formed case and, separately,
 * every problem with its 1-based line, so a single bad line never hides the others.
 */
export function parseCases(text) {
  const cases = [];
  const errors = [];
  const seen = new Map();
  String(text ?? "").split(/\r?\n/).forEach((raw, index) => {
    const line = index + 1;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("//")) return;
    let item;
    try { item = JSON.parse(trimmed); } catch (error) { errors.push({ line, message: `Invalid JSON: ${error.message}` }); return; }
    const problems = checkCase(item);
    if (typeof item?.id === "string" && seen.has(item.id)) problems.push(`Duplicate id; first used on line ${seen.get(item.id)}.`);
    if (problems.length) { errors.push(...problems.map((message) => ({ line, ...(typeof item?.id === "string" ? { id: item.id } : {}), message }))); return; }
    seen.set(item.id, line);
    cases.push({ ...item, line });
  });
  return { cases, errors };
}

const targetLabel = (target) => target.path ?? `${target.memory.scope}:${target.memory.project ?? ""}:${target.memory.role ?? ""}:${target.memory.slug}`;

function findBySlug(db, { scope, project, role, slug }) {
  const row = db.prepare("SELECT id FROM memories WHERE scope = ? AND team_id = '' AND COALESCE(project, '') = ? AND COALESCE(role, '') = ? AND slug = ?")
    .get(scope, project ?? "", role ?? "", slug);
  return row ? getMemory(db, row.id) : null;
}

/**
 * Resolve a target to the key a result carries (memory id or note path). Expected memories follow `superseded_by` to the active
 * successor; forbidden ones are taken as named, because a forbidden superseded memory is exactly what must stay out of results.
 */
function resolveTarget(vault, db, target, { follow }) {
  const label = targetLabel(target);
  if (target.path !== undefined) {
    return fs.existsSync(path.join(vault, target.path)) ? { label, key: target.path } : { label, invalid: "note does not exist" };
  }
  let memory = findBySlug(db, target.memory);
  if (!memory) return { label, invalid: "no memory with this slug in the namespace" };
  if (memory.kind !== "knowledge") return { label, invalid: `memory is a ${memory.kind} entry, not knowledge` };
  if (!follow) return { label, key: memory.id };
  let hops = 0;
  while (memory.status === "superseded" && memory.supersededBy != null && hops < MAX_SUPERSEDE_HOPS) {
    memory = getMemory(db, memory.supersededBy);
    hops++;
    if (!memory) return { label, invalid: "superseded_by points to a missing memory" };
  }
  if (memory.status !== "active") return { label, invalid: `memory is ${memory.status}` };
  return { label, key: memory.id, ...(hops ? { resolvedVia: "superseded_by", resolvedId: memory.id } : {}) };
}

async function runSearch(vault, db, item, now) {
  const k = item.k ?? TOP_K.default;
  const modeArgs = { ...(item.mode ? { mode: item.mode } : {}), ...(item.method ? { method: item.method } : {}), ...(item.flags ? { flags: item.flags } : {}) };
  if (item.tool === "doc_search") {
    const found = await searchMemory(vault, { scope: item.scope, project: item.project, role: item.role, query: item.query, limit: k, ...modeArgs });
    return { method: found.search?.method ?? "keyword", search: found.search, ranked: found.results.map((row) => ({ key: row.path, title: row.title })) };
  }
  const namespace = { scope: item.scope ?? (item.project === undefined ? "global" : "project"), project: item.project, role: item.role };
  // maxChars at its ceiling so the character budget, not the ranking, is the last thing to cut a top-k list short.
  const found = item.tool === "recall"
    ? await rankRecall(vault, { ...namespace, query: item.query, limit: k, maxChars: 8000, ...modeArgs }, { db, backfill: false, now })
    : await rankLongSearch(vault, { ...namespace, query: item.query, limit: k, ...modeArgs }, { db, backfill: false });
  return { method: found.search?.method ?? "keyword", search: found.search, ranked: found.results.map((row) => ({ key: row.id, ref: row.ref, title: row.title })) };
}

async function runCase(vault, db, item, now) {
  const mode = item.mode ?? "keyword";
  // The requested method labels cases that never ran (invalid, error); a run replaces it with the method actually used.
  const requested = mode === "similar" ? item.method ?? "auto" : mode;
  const base = { id: item.id, line: item.line, caseHash: caseHash(item), tool: item.tool, mode, method: requested, k: item.k ?? TOP_K.default };
  const expect = item.expect.map((target) => resolveTarget(vault, db, target, { follow: true }));
  const forbid = (item.forbid ?? []).map((target) => resolveTarget(vault, db, target, { follow: false }));
  const unresolved = [...expect, ...forbid].filter((target) => target.invalid);
  if (unresolved.length) return { ...base, status: "invalid", reasons: unresolved.map(({ label, invalid }) => `${label}: ${invalid}`) };
  let run;
  try {
    run = await runSearch(vault, db, item, now);
  } catch (error) {
    if (!(error instanceof VaultToolError)) throw error;
    // Without backfill, a forced embedding search over incomplete vectors cannot run; that is a coverage gap, not a regression.
    if (error.code === "embedding_unavailable") return { ...base, status: "skipped", reasons: [error.message] };
    return { ...base, status: "error", reasons: [`${error.code}: ${error.message}`] };
  }
  const rankOf = (key) => { const index = run.ranked.findIndex((row) => row.key === key); return index < 0 ? null : index + 1; };
  const expected = expect.map(({ label, key, resolvedVia, resolvedId }) => ({ target: label, rank: rankOf(key), ...(resolvedVia ? { resolvedVia, resolvedId } : {}) }));
  const forbidden = forbid.map(({ label, key }) => ({ target: label, rank: rankOf(key) })).filter((entry) => entry.rank !== null);
  const ranks = expected.map((entry) => entry.rank).filter((rank) => rank !== null);
  const best = ranks.length ? Math.min(...ranks) : null;
  return {
    ...base,
    method: run.method,
    ...(run.search?.fallback ? { fallback: run.search.fallback } : {}),
    status: best !== null && forbidden.length === 0 ? "pass" : "fail",
    bestRank: best,
    hitAt1: best === 1,
    hitAtK: best !== null,
    reciprocalRank: best === null ? 0 : Number((1 / best).toFixed(4)),
    expected,
    forbidden,
    top: run.ranked.map(({ key, ref, title }) => ({ ...(ref ? { ref } : { path: key }), title })),
  };
}

function summarize(results) {
  const groups = new Map();
  const add = (key, result) => {
    const group = groups.get(key) ?? { cases: 0, valid: 0, pass: 0, fail: 0, invalid: 0, skipped: 0, error: 0, hits1: 0, hitsK: 0, rrSum: 0, forbiddenHits: 0 };
    group.cases++;
    group[result.status]++;
    if (result.status === "pass" || result.status === "fail") {
      group.valid++;
      group.hits1 += result.hitAt1 ? 1 : 0;
      group.hitsK += result.hitAtK ? 1 : 0;
      group.rrSum += result.reciprocalRank;
      group.forbiddenHits += result.forbidden.length;
    }
    groups.set(key, group);
  };
  for (const result of results) {
    add("all", result);
    add(`${result.tool}/${result.mode}/${result.method}`, result);
  }
  const share = (count, group) => (group.valid >= MIN_CASES_FOR_SHARE ? Number((count / group.valid).toFixed(4)) : null);
  return Object.fromEntries([...groups].sort(([a], [b]) => (a === "all" ? -1 : b === "all" ? 1 : a.localeCompare(b))).map(([key, group]) => {
    const { rrSum, ...counts } = group;
    return [key, { ...counts, hitAt1: share(group.hits1, group), hitAtK: share(group.hitsK, group), mrr: share(rrSum, group) }];
  }));
}

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

/** Key order in JSON must not matter: hash a canonical form so reformatting a case file does not look like a changed case. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isObject(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

function caseHash(item) {
  const { line, note, ...definition } = item;
  return sha256(canonical(definition)).slice(0, 16);
}

// Namespaces a case can return results from: recall reads its project plus global, long_search its own scope.
function searchedNamespaces(item) {
  if (item.tool === "doc_search") return [];
  const scope = item.scope ?? (item.project === undefined ? "global" : "project");
  if (scope === "global") return [{ scope: "global", project: "" }];
  return item.tool === "recall" ? [{ scope: "project", project: item.project }, { scope: "global", project: "" }] : [{ scope: "project", project: item.project }];
}

function* markdownFiles(root, dir = "") {
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (entry.name.startsWith(".")) continue;
    const rel = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) yield* markdownFiles(root, rel);
    else if (entry.isFile() && entry.name.endsWith(".md")) yield rel;
  }
}

/**
 * What the cases searched over: per memory namespace, the count and a hash of active knowledge identities and content hashes; for
 * notes, the count and a hash of every visible Markdown path and its bytes. Two runs with equal fingerprints searched the same content.
 */
function corpusFingerprint(vault, db, cases) {
  const memories = {};
  const seen = new Set();
  for (const namespace of cases.flatMap(searchedNamespaces)) {
    const key = `${namespace.scope}:${namespace.project}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const rows = db.prepare("SELECT id, slug, content_hash FROM memories WHERE scope = ? AND team_id = '' AND COALESCE(project, '') = ? AND kind = 'knowledge' AND status = 'active'")
      .all(namespace.scope, namespace.project).map((row) => `${row.slug ?? `#${row.id}`}\t${row.content_hash}`).sort();
    memories[key] = { count: rows.length, hash: sha256(rows.join("\n")).slice(0, 16) };
  }
  let notes = null;
  if (cases.some((item) => item.tool === "doc_search")) {
    const hash = createHash("sha256");
    let count = 0;
    for (const rel of markdownFiles(vault)) {
      count++;
      hash.update(`${rel}\t${sha256(fs.readFileSync(path.join(vault, rel)))}\n`);
    }
    notes = { count, hash: hash.digest("hex").slice(0, 16) };
  }
  return { memories: Object.fromEntries(Object.entries(memories).sort(([a], [b]) => a.localeCompare(b))), notes };
}

const packageRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/** The code and settings a run depended on: package version, git commit in a source checkout, ranking settings and tag aliases. */
function codeAndSettings(vault) {
  const version = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8")).version;
  let commit = null;
  if (fs.existsSync(path.join(packageRoot, ".git"))) {
    try { commit = execFileSync("git", ["-C", packageRoot, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null; } catch { commit = null; }
  }
  const settings = loadSettings(vault);
  let tagAliases = null;
  try { tagAliases = sha256(fs.readFileSync(tagAliasesFile(vault))).slice(0, 16); } catch (error) { if (error.code !== "ENOENT") throw error; }
  return {
    code: { version, commit },
    settings: { embedding: { provider: settings.embedding.provider, model: settings.embedding.model }, recall: { ...settings.recall }, tagAliases },
  };
}

/**
 * Run parsed cases. `now` pins keyword recall's recency factor so two runs differ only by code, settings or content.
 * Opens the store read-only and closes it afterwards. Returns per-case results, per tool/mode/method summaries (shares are null for
 * groups with fewer than MIN_CASES_FOR_SHARE valid cases) and a fingerprint of code, settings and searched content.
 * `filter` is recorded so a comparison can tell a narrowed run from removed cases.
 */
export async function runRetrievalEval(vault, cases, { now = new Date(), filter = null } = {}) {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw fail("invalid_date", "now must be a valid date.");
  const needsDb = cases.some((item) => item.tool !== "doc_search");
  const store = needsDb ? await openVaultMemoryDbReadOnly(vault) : null;
  if (needsDb && !store) throw fail("not_found", "This vault has no memory database yet; there is nothing for recall or long_search to rank.");
  try {
    const results = [];
    for (const item of cases) results.push(await runCase(vault, store?.db, item, now));
    return {
      now: now.toISOString(), filter, readOnly: store ? store.readOnly : true, sqliteMode: store?.sqliteMode ?? null,
      fingerprint: { ...codeAndSettings(vault), corpus: corpusFingerprint(vault, store?.db, cases) },
      cases: results, summary: summarize(results),
    };
  } finally {
    store?.close();
  }
}

/** Targets that do not resolve, without ranking anything. An empty list means every case can run. */
export async function checkTargets(vault, cases) {
  const needsDb = cases.some((item) => [...item.expect, ...(item.forbid ?? [])].some((target) => target.memory));
  const store = needsDb ? await openVaultMemoryDbReadOnly(vault) : null;
  if (needsDb && !store) throw fail("not_found", "This vault has no memory database yet, so no memory target can resolve.");
  try {
    const problems = [];
    for (const item of cases) {
      for (const [field, follow] of [["expect", true], ["forbid", false]]) {
        for (const target of item[field] ?? []) {
          const resolved = resolveTarget(vault, store?.db, target, { follow });
          if (resolved.invalid) problems.push({ line: item.line, id: item.id, target: resolved.label, message: resolved.invalid });
        }
      }
    }
    return problems;
  } finally {
    store?.close();
  }
}

// ---------------------------------------------------------------- baselines and comparison

const BASELINE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const evalDir = (vault) => path.join(vault, ".agent-vault", "eval");
export const defaultCasesFile = (vault) => path.join(evalDir(vault), "retrieval.jsonl");

export function baselineFile(vault, name) {
  if (typeof name !== "string" || !BASELINE_NAME.test(name)) throw fail("invalid_name", "A baseline name is 1–64 letters, digits, '.', '_' or '-'.");
  return path.join(evalDir(vault), "baselines", `${name}.json`);
}

/** Store a run as a named baseline, owner-only. An existing baseline is replaced only with `force`. Returns the file path. */
export function saveBaseline(vault, name, report, { force = false } = {}) {
  const file = baselineFile(vault, name);
  if (!force && fs.existsSync(file)) throw fail("exists", `Baseline '${name}' already exists; pass --force to replace it.`);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify({ version: 1, name, savedAt: new Date().toISOString(), report }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  fs.renameSync(temporary, file);
  return file;
}

export function loadBaseline(vault, name) {
  const file = baselineFile(vault, name);
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(file, "utf8")); } catch (error) {
    if (error.code === "ENOENT") throw fail("not_found", `No baseline named '${name}'. Save one with --save-baseline ${name}.`);
    throw fail("invalid_baseline", `Baseline '${name}' is not readable JSON: ${error.message}`);
  }
  if (parsed?.version !== 1 || !Array.isArray(parsed.report?.cases)) throw fail("invalid_baseline", `Baseline '${name}' has an unsupported format.`);
  return parsed;
}

const isValid = (result) => result?.status === "pass" || result?.status === "fail";

function compareCase(before, after) {
  if (!before) return { status: "new" };
  if (!after) return { status: "removed" };
  if (before.caseHash !== after.caseHash) return { status: "changed", note: "the case definition changed; ranks are not comparable" };
  if (!isValid(before) || !isValid(after)) return { status: before.status === after.status ? "unchanged" : "invalid", from: before.status, to: after.status };
  const ranksBefore = new Map(before.expected.map((entry) => [entry.target, entry.rank]));
  const worse = [];
  const better = [];
  for (const { target, rank } of after.expected) {
    const was = ranksBefore.get(target) ?? null;
    if (was === rank) continue;
    (rank === null || (was !== null && rank > was) ? worse : better).push({ target, from: was, to: rank });
  }
  const forbiddenBefore = new Set(before.forbidden.map((entry) => entry.target));
  const forbiddenAfter = new Set(after.forbidden.map((entry) => entry.target));
  const entered = after.forbidden.filter((entry) => !forbiddenBefore.has(entry.target));
  const left = before.forbidden.filter((entry) => !forbiddenAfter.has(entry.target)).map((entry) => entry.target);
  const details = { ...(worse.length ? { worse } : {}), ...(better.length ? { better } : {}), ...(entered.length ? { forbiddenEntered: entered } : {}), ...(left.length ? { forbiddenLeft: left } : {}) };
  if (worse.length || entered.length) return { status: "regressed", ...details };
  if (better.length || left.length) return { status: "improved", ...details };
  return { status: "unchanged" };
}

function differences(before, after, prefix = "") {
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
  const out = [];
  for (const key of [...keys].sort()) {
    const a = before?.[key];
    const b = after?.[key];
    const name = prefix ? `${prefix}.${key}` : key;
    if (isObject(a) && isObject(b)) out.push(...differences(a, b, name));
    else if (canonical(a ?? null) !== canonical(b ?? null)) out.push(name);
  }
  return out;
}

const delta = (a, b) => (a === null || a === undefined || b === null || b === undefined ? null : Number((b - a).toFixed(4)));

/**
 * Compare a run with a baseline report, case by case and per summary group. When the current run was narrowed with a filter, cases
 * outside it are not reported as removed. `fingerprint` lists the code, settings and content fields that differ, so a moved rank
 * can be attributed to content rather than code.
 */
export function compareRuns(baseline, current) {
  const beforeById = new Map(baseline.cases.map((result) => [result.id, result]));
  const afterById = new Map(current.cases.map((result) => [result.id, result]));
  const ids = [...new Set([...beforeById.keys(), ...afterById.keys()])].sort();
  const cases = [];
  for (const id of ids) {
    if (!afterById.has(id) && current.filter) continue;
    cases.push({ id, ...compareCase(beforeById.get(id), afterById.get(id)) });
  }
  const counts = {};
  for (const entry of cases) counts[entry.status] = (counts[entry.status] ?? 0) + 1;
  const groups = [...new Set([...Object.keys(baseline.summary ?? {}), ...Object.keys(current.summary ?? {})])].sort((a, b) => (a === "all" ? -1 : b === "all" ? 1 : a.localeCompare(b)));
  const summary = Object.fromEntries(groups.map((group) => {
    const a = baseline.summary?.[group] ?? {};
    const b = current.summary?.[group] ?? {};
    return [group, { validBefore: a.valid ?? 0, validAfter: b.valid ?? 0, hitAt1: delta(a.hitAt1, b.hitAt1), hitAtK: delta(a.hitAtK, b.hitAtK), mrr: delta(a.mrr, b.mrr), forbiddenHits: (b.forbiddenHits ?? 0) - (a.forbiddenHits ?? 0) }];
  }));
  const fingerprint = differences(baseline.fingerprint ?? {}, current.fingerprint ?? {});
  if (baseline.now !== current.now) fingerprint.push("now");
  return {
    regressed: counts.regressed ?? 0, counts, cases, summary, fingerprint,
    contentChanged: fingerprint.some((name) => name.startsWith("corpus.")),
  };
}

// ---------------------------------------------------------------- rendering

const pct = (value) => (value === null || value === undefined ? "—" : `${(value * 100).toFixed(1)}%`);
const signed = (value, scale = 100, unit = " pt") => (value === null ? "—" : `${value > 0 ? "+" : ""}${(value * scale).toFixed(1)}${unit}`);

export function renderReport(report) {
  const lines = [`Retrieval evaluation at ${report.now}${report.filter?.project ? ` (project ${report.filter.project})` : ""}; store ${report.readOnly ? `read-only${report.sqliteMode ? `, ${report.sqliteMode}` : ""}` : "shared SQL connection (read paths only)"}.`];
  const notable = report.cases.filter((result) => result.status !== "pass");
  if (notable.length) {
    lines.push("", "Cases that did not pass:");
    for (const result of notable) {
      const where = `${result.tool}/${result.mode}/${result.method}`;
      if (result.status === "fail") {
        const ranks = result.expected.map((entry) => `${entry.target} → ${entry.rank ?? `not in top ${result.k}`}`).join("; ");
        const forbidden = result.forbidden.map((entry) => `${entry.target} at ${entry.rank}`).join("; ");
        lines.push(`  FAIL     ${result.id} (line ${result.line}, ${where}): ${ranks}${forbidden ? `; forbidden: ${forbidden}` : ""}`);
      } else {
        lines.push(`  ${result.status.toUpperCase().padEnd(8)} ${result.id} (line ${result.line}, ${where}): ${result.reasons.join("; ")}`);
      }
    }
  }
  lines.push("", "group                               valid  pass  hit@1   hit@k   MRR     forbidden  invalid  skipped  error");
  for (const [group, s] of Object.entries(report.summary)) {
    lines.push(`${group.padEnd(36)}${String(s.valid).padStart(5)}${String(s.pass).padStart(6)}  ${pct(s.hitAt1).padEnd(7)} ${pct(s.hitAtK).padEnd(7)} ${(s.mrr === null ? "—" : s.mrr.toFixed(3)).padEnd(7)} ${String(s.forbiddenHits).padStart(9)}${String(s.invalid).padStart(9)}${String(s.skipped).padStart(9)}${String(s.error).padStart(7)}`);
  }
  lines.push("", `Shares need at least ${MIN_CASES_FOR_SHARE} valid cases in a group; "—" means fewer.`);
  return lines.join("\n");
}

export function renderComparison(comparison, name) {
  const lines = [`Compared with baseline '${name}': ${Object.entries(comparison.counts).map(([status, count]) => `${count} ${status}`).join(", ") || "no cases"}.`];
  for (const entry of comparison.cases.filter((item) => item.status !== "unchanged")) {
    const parts = [
      ...(entry.worse ?? []).map((move) => `${move.target} ${move.from ?? "—"} → ${move.to ?? "out"}`),
      ...(entry.better ?? []).map((move) => `${move.target} ${move.from ?? "out"} → ${move.to}`),
      ...(entry.forbiddenEntered ?? []).map((hit) => `forbidden ${hit.target} entered at ${hit.rank}`),
      ...(entry.forbiddenLeft ?? []).map((target) => `forbidden ${target} left`),
      ...(entry.from ? [`${entry.from} → ${entry.to}`] : []),
      ...(entry.note ? [entry.note] : []),
    ];
    lines.push(`  ${entry.status.toUpperCase().padEnd(9)} ${entry.id}${parts.length ? `: ${parts.join("; ")}` : ""}`);
  }
  lines.push("", "group                               valid    Δhit@1     Δhit@k     ΔMRR     Δforbidden");
  for (const [group, s] of Object.entries(comparison.summary)) {
    lines.push(`${group.padEnd(36)}${`${s.validBefore}→${s.validAfter}`.padStart(7)}  ${signed(s.hitAt1).padEnd(10)} ${signed(s.hitAtK).padEnd(10)} ${signed(s.mrr, 1, "").padEnd(8)} ${String(s.forbiddenHits).padStart(10)}`);
  }
  if (comparison.fingerprint.length) {
    lines.push("", `Differs from the baseline in: ${comparison.fingerprint.join(", ")}.`);
    if (comparison.contentChanged) lines.push("The searched content changed, so moved ranks may come from content rather than code.");
  }
  return lines.join("\n");
}
