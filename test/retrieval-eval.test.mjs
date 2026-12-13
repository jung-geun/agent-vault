import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { initVault, scaffoldProject } from "../lib/vault-core.mjs";
import { closeMemoryDbs, insertMemory, memoryDbFile, openMemoryDb, openVaultMemoryDbReadOnly, setStatus } from "../lib/memory-db.mjs";
import { saveSettings } from "../lib/settings.mjs";
import { MIN_CASES_FOR_SHARE, compareRuns, defaultCasesFile, parseCases, runRetrievalEval } from "../lib/retrieval-eval.mjs";

const cli = fileURLToPath(new URL("../bin/vault-cli.mjs", import.meta.url));
const runCli = (vault, ...args) => new Promise((resolve) => {
  execFile(process.execPath, [cli, "eval", "retrieval", ...args, "--path", vault], (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
});

const fixtures = new URL("./fixtures/retrieval/", import.meta.url);
const corpus = JSON.parse(readFileSync(new URL("corpus.json", fixtures), "utf8"));
const casesText = readFileSync(new URL("cases.jsonl", fixtures), "utf8");
const NOW = new Date("2026-11-01T00:00:00Z");

// Build a vault from the fixture corpus. The writable connection stays open, as it would be under a live MCP server.
async function benchmarkVault(t) {
  const vault = await realpath(await mkdtemp(path.join(tmpdir(), "agent-vault-retrieval-")));
  t.after(async () => { closeMemoryDbs(); await rm(vault, { recursive: true, force: true }); });
  await initVault(vault);
  await scaffoldProject(vault, corpus.project, corpus.projectTitle);
  await saveSettings(vault, { embedding: { provider: "off" } });
  const db = await openMemoryDb(memoryDbFile(vault));
  const ids = new Map();
  for (const entry of corpus.memories) {
    const { status, supersededBy, createdAt, ...fields } = entry;
    ids.set(entry.slug, insertMemory(db, { ...fields, createdAt }, new Date(createdAt)).memory.id);
  }
  for (const entry of corpus.memories) {
    if (entry.status) setStatus(db, ids.get(entry.slug), entry.status, { supersededBy: entry.supersededBy ? ids.get(entry.supersededBy) : null }, new Date(entry.createdAt));
  }
  for (const note of corpus.notes) {
    await mkdir(path.dirname(path.join(vault, note.path)), { recursive: true });
    await writeFile(path.join(vault, note.path), note.content);
  }
  return { vault, db, ids };
}

const snapshot = (db) => JSON.stringify({
  memories: db.prepare("SELECT * FROM memories ORDER BY id").all(),
  reviews: db.prepare("SELECT * FROM reviews ORDER BY id").all(),
  embeddings: db.prepare("SELECT COUNT(*) AS n FROM memory_embeddings").get().n,
  meta: db.prepare("SELECT * FROM meta ORDER BY k").all(),
});

// Status and best rank per case. A ranking change that moves a case updates this table in the same commit.
const EXPECTED = {
  "recall-canary": ["pass", 2], "recall-rollback": ["pass", 1], "recall-pool-superseded": ["pass", 1], "recall-ko-particle": ["pass", 1],
  "recall-ko-incident": ["pass", 1], "recall-two-hop": ["pass", 1], "recall-archived": ["invalid", null], "recall-missing": ["invalid", null],
  "recall-mixed": ["pass", 1], "recall-global-only": ["pass", 1], "recall-global-from-project": ["pass", 1], "recall-redis": ["pass", 1],
  "recall-role": ["pass", 1], "recall-near-dup": ["pass", 1], "recall-hpa": ["pass", 1], "recall-similar-pool": ["pass", 1],
  "recall-regex-restore": ["pass", 1], "search-migration-lock": ["pass", 1], "search-orbitctl": ["pass", 1], "search-session-ttl": ["pass", 1],
  "search-ko-log": ["pass", 1], "search-regex-env": ["pass", 1], "search-regex-429": ["pass", 1], "search-chars-typo": ["pass", 1],
  "search-chars-partial": ["pass", 1], "search-chars-ko": ["pass", 1], "search-chars-paraphrase": ["pass", 3], "search-embedding-skipped": ["skipped", null],
  "docs-canary": ["pass", 1], "docs-migration": ["pass", 1], "docs-ko": ["pass", 1], "docs-shared": ["pass", 1], "docs-regex": ["pass", 1],
  "docs-chars-typo": ["pass", 1], "docs-forbid": ["pass", 1], "docs-missing": ["invalid", null],
};

test("the repository benchmark ranks as pinned, follows supersession and changes nothing", async (t) => {
  const { vault, db, ids } = await benchmarkVault(t);
  const { cases, errors } = parseCases(casesText);
  assert.deepEqual(errors, []);
  const before = snapshot(db);
  const report = await runRetrievalEval(vault, cases, { now: NOW });
  assert.equal(snapshot(db), before, "evaluation must not change read counts, reviews, embeddings or schema state");
  assert.equal(existsSync(path.join(vault, ".agent-vault", "access.jsonl")), false);
  assert.equal(report.readOnly, true);
  assert.deepEqual(Object.fromEntries(report.cases.map((result) => [result.id, [result.status, result.bestRank ?? null]])), EXPECTED);

  const byId = Object.fromEntries(report.cases.map((result) => [result.id, result]));
  // One hop and two hops of supersession both land on the active successor; the forbidden predecessor stays out.
  assert.deepEqual(byId["recall-pool-superseded"].expected[0], { target: "project:orbit::db-pool-size", rank: 1, resolvedVia: "superseded_by", resolvedId: ids.get("db-pool-size-v2") });
  assert.equal(byId["recall-two-hop"].expected[0].resolvedId, ids.get("release-cadence"));
  assert.deepEqual(byId["recall-two-hop"].forbidden, []);
  assert.deepEqual(byId["recall-archived"].reasons, ["project:orbit::legacy-ftp-upload: memory is archived"]);
  assert.equal(byId["search-embedding-skipped"].method, "embedding");
  assert.equal(report.summary.all.forbiddenHits, 0);
  assert.deepEqual({ ...report.summary.all, hitAt1: undefined, hitAtK: undefined, mrr: undefined },
    { cases: 36, valid: 32, pass: 32, fail: 0, invalid: 3, skipped: 1, error: 0, hits1: 30, hitsK: 32, forbiddenHits: 0, hitAt1: undefined, hitAtK: undefined, mrr: undefined });
  // Invalid cases are grouped by the method they asked for, not a placeholder.
  assert.equal(report.summary["doc_search/keyword/keyword"].invalid, 1);
  // Groups below the minimum report counts but withhold shares.
  assert.equal(report.summary["doc_search/regex/regex"].valid < MIN_CASES_FOR_SHARE, true);
  assert.equal(report.summary["doc_search/regex/regex"].hitAtK, null);
});

test("a forbidden result fails a case even when the expected item ranks first", async (t) => {
  const { vault } = await benchmarkVault(t);
  const { cases, errors } = parseCases([
    JSON.stringify({ id: "near-dup-forbid", tool: "recall", project: "orbit", query: "canary deploy p95 latency", expect: [{ memory: { scope: "project", project: "orbit", slug: "deploy-canary-notes" } }], forbid: [{ memory: { scope: "project", project: "orbit", slug: "deploy-canary" } }] }),
    JSON.stringify({ id: "no-hit", tool: "long_search", project: "orbit", query: "zebra", expect: [{ memory: { scope: "project", project: "orbit", slug: "dns-ttl" } }] }),
  ].join("\n"));
  assert.deepEqual(errors, []);
  const [forbidden, missed] = (await runRetrievalEval(vault, cases, { now: NOW })).cases;
  assert.equal(forbidden.status, "fail");
  assert.equal(forbidden.bestRank, 1);
  assert.deepEqual(forbidden.forbidden, [{ target: "project:orbit::deploy-canary", rank: 2 }]);
  assert.deepEqual([missed.status, missed.bestRank, missed.reciprocalRank, missed.hitAtK], ["fail", null, 0, false]);
});

test("parseCases reports every bad line and accepts comments and blank lines", () => {
  const good = { id: "ok", tool: "recall", project: "orbit", query: "deploy", expect: [{ memory: { scope: "project", project: "orbit", slug: "deploy-canary" } }] };
  const lines = [
    "// comment", "", JSON.stringify(good), JSON.stringify(good), "{not json",
    JSON.stringify({ ...good, id: "secret", query: `token = ${"a".repeat(24)}` }),
    JSON.stringify({ ...good, id: "path-for-recall", expect: [{ path: "projects/orbit/wiki/deploy.md" }] }),
    JSON.stringify({ ...good, id: "k-too-big", mode: "regex", k: 11 }),
    JSON.stringify({ ...good, id: "doc-embedding", tool: "doc_search", mode: "similar", method: "embedding", expect: [{ path: "a.md" }] }),
    JSON.stringify({ ...good, id: "escape", tool: "doc_search", expect: [{ path: "../outside.md" }] }),
    JSON.stringify({ ...good, id: "global-with-project", scope: "global" }),
  ];
  const { cases, errors } = parseCases(lines.join("\n"));
  assert.deepEqual(cases.map((item) => [item.id, item.line]), [["ok", 3]]);
  assert.deepEqual(errors.map(({ line, id }) => [line, id ?? null]), [
    [4, "ok"], [5, null], [6, "secret"], [7, "path-for-recall"], [8, "k-too-big"], [9, "doc-embedding"], [10, "escape"], [11, "global-with-project"],
  ]);
  assert.match(errors[0].message, /Duplicate id; first used on line 3/);
  assert.match(errors[2].message, /looks like a credential/);
});

test("the SQLite evaluation connection refuses writes", async (t) => {
  const { vault } = await benchmarkVault(t);
  const store = await openVaultMemoryDbReadOnly(vault);
  try {
    assert.equal(store.readOnly, true);
    assert.throws(() => store.db.exec("UPDATE memories SET read_count = read_count + 1"), /readonly/i);
  } finally {
    store.close();
  }
});

test("a cold read-only open after every writer closed succeeds and leaves the database bytes unchanged", async (t) => {
  const { vault } = await benchmarkVault(t);
  closeMemoryDbs();
  const file = memoryDbFile(vault);
  const sidecars = () => ["-wal", "-shm", "-journal"].filter((suffix) => existsSync(`${file}${suffix}`));
  assert.deepEqual(sidecars(), []);
  const before = readFileSync(file);
  const { cases } = parseCases(casesText);
  const report = await runRetrievalEval(vault, cases, { now: NOW });
  assert.equal(report.readOnly, true);
  assert.equal(report.summary.all.pass, 32);
  assert.ok(readFileSync(file).equals(before), "memory.db bytes changed");
  if (report.sqliteMode === "immutable") {
    assert.deepEqual(sidecars(), [], "an immutable open must not create sidecars");
  } else {
    // Runtimes without URL paths fall back to an ordinary reader, which may leave sidecars; they must stay owner-only.
    assert.equal(report.sqliteMode, "shared");
    for (const suffix of sidecars()) assert.equal(statSync(`${file}${suffix}`).mode & 0o077, 0);
  }
});

test("a read-only open beside a live writer shares its WAL", async (t) => {
  const { vault } = await benchmarkVault(t);
  const store = await openVaultMemoryDbReadOnly(vault);
  try {
    assert.equal(store.sqliteMode, "shared");
  } finally {
    store.close();
  }
});

test("vault-cli eval retrieval validates, saves a baseline and fails on a regression", async (t) => {
  const { vault } = await benchmarkVault(t);
  await mkdir(path.dirname(defaultCasesFile(vault)), { recursive: true });
  await writeFile(defaultCasesFile(vault), casesText);
  // The CLI is a separate process; close this one's writer so it opens the database cold, as an operator's run would.
  closeMemoryDbs();
  const dbBefore = readFileSync(memoryDbFile(vault));

  const validate = await runCli(vault, "--validate");
  assert.equal(validate.code, 1);
  assert.match(validate.stdout, /0 format problems, 3 unresolved targets/);
  assert.match(validate.stdout, /legacy-ftp-upload: memory is archived/);

  const saved = await runCli(vault, "--as-of", "2026-11-01", "--save-baseline", "base", "--json");
  assert.equal(saved.code, 0, saved.stderr);
  const { report, baseline } = JSON.parse(saved.stdout);
  assert.equal(report.summary.all.pass, 32);
  assert.ok(["immutable", "shared"].includes(report.sqliteMode));
  assert.equal(statSync(baseline).mode & 0o077, 0);
  assert.ok(readFileSync(memoryDbFile(vault)).equals(dbBefore), "the CLI run changed memory.db");

  const again = await runCli(vault, "--save-baseline", "base");
  assert.equal(again.code, 1);
  assert.match(again.stderr, /already exists; pass --force/);
  assert.equal((await runCli(vault, "--fail-on-regression")).code, 1);

  const unchanged = await runCli(vault, "--as-of", "2026-11-01", "--compare", "base", "--fail-on-regression");
  assert.equal(unchanged.code, 0, unchanged.stdout);
  assert.match(unchanged.stdout, /36 unchanged/);

  // A note that now also matches "pool size 25" pushes a forbidden note into docs-forbid's results.
  appendFileSync(path.join(vault, "projects/orbit/wiki/release.md"), "\n- Pool size 25 per worker applies to release workers too.\n");
  const regressed = await runCli(vault, "--as-of", "2026-11-01", "--compare", "base", "--fail-on-regression");
  assert.equal(regressed.code, 1);
  assert.match(regressed.stdout, /REGRESSED\s+docs-forbid: forbidden projects\/orbit\/wiki\/release\.md entered at \d/);
  assert.match(regressed.stdout, /corpus\.notes\.hash/);
  assert.match(regressed.stdout, /may come from content rather than code/);
});

test("compareRuns separates improved, changed, new and filtered-out cases", () => {
  const result = (id, rank, extra = {}) => ({ id, caseHash: "h", status: rank === null ? "fail" : "pass", expected: [{ target: "t", rank }], forbidden: [], ...extra });
  const baseline = { now: "x", cases: [result("better", 3), result("same", 1), result("edited", 1), result("gone", 1)], summary: {} };
  const current = { now: "x", cases: [result("better", 1), result("same", 1), result("edited", 1, { caseHash: "other" }), result("added", 2)], summary: {} };
  const statuses = (comparison) => Object.fromEntries(comparison.cases.map((entry) => [entry.id, entry.status]));
  assert.deepEqual(statuses(compareRuns(baseline, current)), { added: "new", better: "improved", edited: "changed", gone: "removed", same: "unchanged" });
  assert.equal(statuses(compareRuns(baseline, { ...current, filter: { project: "orbit" } })).gone, undefined);
  assert.deepEqual(compareRuns(baseline, current).cases.find((entry) => entry.id === "better").better, [{ target: "t", from: 3, to: 1 }]);
});
