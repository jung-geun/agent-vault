import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { closeMemoryDbs, insertMemory, memoryDbFile, memoryEmbeddingInput, openMemoryDb, putEmbeddings, setStatus } from "../lib/memory-db.mjs";
import { diagnoseMemory } from "../lib/memory-inspect.mjs";
import { packVector } from "../lib/similarity.mjs";
import { initVault, scaffoldProject } from "../lib/vault-core.mjs";
import { memoryVectors, pruneVectors, vectorInventory } from "../lib/vector-store.mjs";

const cli = fileURLToPath(new URL("../bin/vault-cli.mjs", import.meta.url));
const MODEL = "multilingual-e5-small";

// A vault whose SQLite store holds one vector in each state: current (project, global, and an archived memory that `history`
// can still rank), stale, invalid, plus a second model's vector for the same memory.
async function vectorVault(t) {
  const vault = await realpath(await mkdtemp(path.join(tmpdir(), "agent-vault-vectors-")));
  t.after(async () => { closeMemoryDbs(); await rm(vault, { recursive: true, force: true }); });
  await initVault(vault);
  await scaffoldProject(vault, "alpha", "Alpha");
  const db = await openMemoryDb(memoryDbFile(vault));
  const add = (title, scope = "project") => insertMemory(db, { scope, ...(scope === "project" ? { project: "alpha" } : {}), title, content: `${title} notes` }).memory;
  const embed = (memory, { model = MODEL, values = [1, 0, 0, 0], dim = values.length } = {}) => putEmbeddings(db, model, [{
    memoryId: memory.id, dim, vector: packVector(Float32Array.from(values)), textHash: memoryEmbeddingInput(memory).textHash,
  }]);
  const ids = {};
  for (const [name, scope] of [["current", "project"], ["global", "global"], ["stale", "project"], ["invalid", "project"], ["archived", "project"]]) {
    ids[name] = add(`${name} deploy`, scope);
  }
  embed(ids.current);
  embed(ids.global, { values: [0, 1, 0, 0] });
  embed(ids.stale);
  embed(ids.invalid, { values: [1, 0, 0], dim: 4 });
  embed(ids.archived);
  embed(ids.current, { model: "old-model", values: [0.5, 0.5] });
  db.prepare("UPDATE memories SET content = 'edited after embedding' WHERE id = ?").run(ids.stale.id);
  setStatus(db, ids.archived.id, "archived");
  return { vault, db, ids };
}

test("the inventory classifies every stored vector per model and namespace", async (t) => {
  const { db } = await vectorVault(t);
  const all = vectorInventory(db);
  assert.deepEqual(all.models.map(({ model, vectors, current, stale, invalid, dims, bytes, coverage }) => ({ model, vectors, current, stale, invalid, dims, bytes, coverage })), [
    { model: MODEL, vectors: 5, current: 3, stale: 1, invalid: 1, dims: [4], bytes: 4 * 16 + 12, coverage: { current: 2, active: 4 } },
    { model: "old-model", vectors: 1, current: 1, stale: 0, invalid: 0, dims: [2], bytes: 8, coverage: { current: 1, active: 4 } },
  ]);
  assert.equal(all.activeKnowledge, 4);
  assert.equal(all.prunable, 2);
  const alpha = vectorInventory(db, { scope: "project", project: "alpha" });
  assert.deepEqual([alpha.totals.vectors, alpha.totals.current, alpha.activeKnowledge], [5, 3, 3]);
  const global = vectorInventory(db, { scope: "global" });
  assert.deepEqual([global.totals.vectors, global.totals.current, global.activeKnowledge], [1, 1, 1]);
  assert.throws(() => vectorInventory(db, { scope: "project" }), /needs a project id/);
});

test("one memory's vectors are listed per model with their status", async (t) => {
  const { db, ids } = await vectorVault(t);
  assert.deepEqual(memoryVectors(db, ids.current.id).map(({ model, dim, status }) => [model, dim, status]), [["multilingual-e5-small", 4, "current"], ["old-model", 2, "current"]]);
  assert.equal(memoryVectors(db, ids.archived.id)[0].status, "current");
  assert.deepEqual(memoryVectors(db, 9999), []);
});

test("prune previews, deletes only unusable vectors, and drops a whole model on request", async (t) => {
  const { db, ids } = await vectorVault(t);
  const count = () => db.prepare("SELECT COUNT(*) AS n FROM memory_embeddings").get().n;
  const preview = pruneVectors(db, { dryRun: true });
  assert.deepEqual([preview.matched, preview.deleted, count()], [2, 0, 6]);
  assert.deepEqual(preview.models, { [MODEL]: { stale: 1, invalid: 1, model: 0 } });
  // A project prune never touches global memory.
  assert.equal(pruneVectors(db, { scope: "global" }).matched, 0);
  const done = pruneVectors(db);
  assert.deepEqual([done.deleted, count(), vectorInventory(db).prunable], [2, 4, 0]);
  // The archived memory's vector stays: history similar search can still rank it.
  assert.equal(memoryVectors(db, ids.archived.id).length, 1);
  const dropped = pruneVectors(db, { model: "old-model" });
  assert.deepEqual([dropped.deleted, dropped.models], [1, { "old-model": { stale: 0, invalid: 0, model: 1 } }]);
  assert.deepEqual(memoryVectors(db, ids.current.id).map(({ model }) => model), [MODEL]);
});

test("diagnose reports unusable vectors until they are pruned", async (t) => {
  const { vault, db } = await vectorVault(t);
  const vectorsCheck = async () => (await diagnoseMemory(vault, {})).checks.find((item) => item.name === "vectors");
  const before = await vectorsCheck();
  assert.equal(before.status, "info");
  assert.match(before.detail, /^6 stored vectors across 2 model\(s\) \([\d.]+ KiB\): 4 current, 1 stale, 1 invalid\.$/);
  assert.match(before.fix, /memory vectors --prune --dry-run/);
  pruneVectors(db);
  assert.equal((await vectorsCheck()).status, "ok");
});

test("vault-cli memory vectors inspects read-only, prunes, and rejects misuse", async (t) => {
  const { vault, ids } = await vectorVault(t);
  closeMemoryDbs();
  const run = (...args) => new Promise((resolve) => execFile(process.execPath, [cli, "memory", "vectors", ...args, "--path", vault], (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr })));
  const listed = await run();
  assert.equal(listed.code, 0, listed.stderr);
  assert.match(listed.stdout, /Stored vectors in the whole vault: 6 .*4 active knowledge memories\./);
  assert.match(listed.stdout, /multilingual-e5-small {2}dim 4 {2}5 vectors: 3 current \(covers 2 of 4 active knowledge\), 1 stale, 1 invalid/);
  assert.equal(JSON.parse((await run("--project", "alpha", "--json")).stdout).totals.vectors, 5);
  assert.match((await run("--memory", String(ids.stale.id))).stdout, /multilingual-e5-small {2}dim 4 {2}stale/);
  const preview = await run("--prune", "--dry-run");
  assert.match(preview.stdout, /Would delete 2 vectors\.\n {2}multilingual-e5-small: 1 stale, 1 invalid/);
  assert.match((await run("--prune", "--model", "old-model")).stdout, /Deleted 3 vectors\.[\s\S]*old-model: 1 of the dropped model/);
  assert.match((await run()).stdout, /Stored vectors in the whole vault: 3 /);
  assert.match((await run("--dry-run")).stderr, /only apply with --prune/);
  assert.match((await run("--memory", "1", "--prune")).stderr, /takes no other selector/);
  assert.match((await run("--project", "missing")).stderr, /missing/);
});
