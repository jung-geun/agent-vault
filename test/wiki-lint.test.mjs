import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildLinkIndex } from "../lib/note-scan.mjs";
import { SettingsError, saveSettings } from "../lib/settings.mjs";
import { initVault, scaffoldProject } from "../lib/vault-core.mjs";
import { auditVault, readTidyState, recordTidyAudit } from "../lib/vault-tidy.mjs";
import { diagnoseMemory } from "../lib/memory-inspect.mjs";
import { lintWiki, readWikiFrontmatter } from "../lib/wiki-lint.mjs";

const NOW = new Date("2026-12-01T00:00:00Z");
const cli = fileURLToPath(new URL("../bin/vault-cli.mjs", import.meta.url));

// A complete, valid frontmatter block; `fields` overrides or adds keys (null removes one).
function frontmatter(id, fields = {}) {
  const base = {
    id, title: JSON.stringify(id), type: "concept", status: "active", summary: "\"A note.\"", created: "2026-11-01", updated: "2026-11-01",
    tags: "[wiki]", sources: "[\"[[x]]\"]", confidence: "high", reviewed_at: "2026-11-01", authority: "derived",
  };
  const merged = { ...base, ...fields };
  return `---\n${Object.entries(merged).filter(([, value]) => value !== null).map(([key, value]) => `${key}: ${value}`).join("\n")}\n---\n`;
}

const W = "projects/alpha/wiki";
function lint(files, options = {}) {
  const notes = Object.entries(files).map(([rel, text]) => ({ rel, kind: options.kinds?.[rel] ?? "mutable", text }));
  return lintWiki(notes, { linkIndex: buildLinkIndex(Object.keys(files)), now: NOW, ...options });
}
const found = (report, check) => (report.checks[check]?.items ?? []).map((item) => item.note);

test("a clean wiki has no findings", () => {
  const report = lint({
    [`${W}/index.md`]: `${frontmatter("alpha-wiki", { type: "index" })}\n- [[deploy]]\n`,
    [`${W}/deploy.md`]: `${frontmatter("deploy")}\n# Deploy\n`,
  });
  assert.deepEqual(report.counts, { error: 0, warn: 0, info: 0 });
  assert.deepEqual(report.scope, { notes: 2, roots: ["projects/*/wiki", "shared/knowledge"], project: null, optedIn: 0, optedOut: 0 });
});

test("frontmatter checks report missing blocks, missing fields and values outside the schema", () => {
  const report = lint({
    [`${W}/index.md`]: `${frontmatter("i", { type: "index" })}[[bare]] [[fields]]`,
    [`${W}/bare.md`]: "# No frontmatter\n",
    [`${W}/fields.md`]: frontmatter("fields", { summary: null, type: "essay", reviewed_at: "2026-13-40" }),
  });
  assert.deepEqual(found(report, "frontmatter-missing"), [`${W}/bare.md`]);
  assert.equal(report.checks["frontmatter-field"].items[0].detail, "missing summary; invalid type: essay; reviewed_at: 2026-13-40");
});

test("duplicate ids and aliases that name several notes are errors; a shared title alone is not", () => {
  const report = lint({
    [`${W}/index.md`]: `${frontmatter("i", { type: "index" })}[[a]] [[b]] [[c]] [[d]] [[e]] [[f]]`,
    [`${W}/a.md`]: frontmatter("same-id"),
    [`${W}/b.md`]: frontmatter("same-id"),
    [`${W}/c.md`]: frontmatter("c", { aliases: "[\"Agent Vault\"]" }),
    // case, whitespace and full-width letters fold together under NFKC
    [`${W}/d.md`]: frontmatter("d", { aliases: "\n  - \"ａｇｅｎｔ   vault\"" }),
    [`${W}/e.md`]: frontmatter("e", { aliases: "[배포 승인]" }),
    [`${W}/f.md`]: frontmatter("f", { title: "\"배포 승인\"" }),
  });
  assert.deepEqual(report.checks["id-duplicate"].items.map((item) => item.notes), [[`${W}/a.md`, `${W}/b.md`]]);
  assert.deepEqual(report.checks["alias-shared"].items.map((item) => item.notes), [[`${W}/c.md`, `${W}/d.md`], [`${W}/e.md`, `${W}/f.md`]]);
  const titles = lint({ [`${W}/index.md`]: `${frontmatter("i", { type: "index" })}[[x]] [[y]]`, [`${W}/x.md`]: frontmatter("x", { title: "Same" }), [`${W}/y.md`]: frontmatter("y", { title: "Same" }) });
  assert.equal(titles.checks["alias-shared"], undefined);
});

test("index coverage: unlisted notes, listing by path, broken index links and a missing index note", () => {
  const report = lint({
    [`${W}/index.md`]: `${frontmatter("i", { type: "index" })}- [[listed]]\n- ${W}/by-path.md\n- [[gone]]\n- \`[[in-code]]\`\n`,
    [`${W}/listed.md`]: frontmatter("listed"),
    [`${W}/by-path.md`]: frontmatter("by-path"),
    [`${W}/by-path-old.md`]: frontmatter("by-path-old"),
    "shared/knowledge/orphan.md": frontmatter("orphan"),
  });
  assert.deepEqual(found(report, "not-indexed"), [`${W}/by-path-old.md`, "shared/knowledge/index.md"]);
  assert.match(report.checks["not-indexed"].items[1].detail, /index note does not exist; 1 wiki notes/);
  assert.deepEqual(report.checks["index-missing-target"].items.map((item) => [item.line, item.detail]), [[17, "[[gone]] resolves to no note."]]);
});

test("a wiki folder without its own index falls back to the project index", () => {
  const report = lint({ "projects/alpha/index.md": "- [[topic]]\n", [`${W}/topic.md`]: frontmatter("topic") }, { kinds: {} });
  assert.equal(report.checks["not-indexed"], undefined);
});

test("claim provenance, empty sources, stale reviews and superseded notes", () => {
  const report = lint({
    [`${W}/index.md`]: `${frontmatter("i", { type: "index" })}[[claims]] [[nosrc]] [[old]] [[orphan]] [[replaced]] [[successor]] [[dangling]]`,
    [`${W}/claims.md`]: `${frontmatter("claims", { provenance: "claim" })}\n- Timeout is 2 s. [source: spec.md §11 | as-of: 2026-11-18]\n- Pool size is 25.\n\`\`\`\n- code is not a claim\n\`\`\`\n1. Retry 5 times.\n`,
    [`${W}/nosrc.md`]: frontmatter("nosrc", { sources: "[]", authority: "normative" }),
    [`${W}/old.md`]: frontmatter("old", { reviewed_at: "2026-01-01" }),
    [`${W}/orphan.md`]: frontmatter("orphan", { status: "superseded" }),
    [`${W}/replaced.md`]: frontmatter("replaced", { status: "superseded", superseded_by: "\"[[successor]]\"" }),
    [`${W}/successor.md`]: frontmatter("successor"),
    [`${W}/dangling.md`]: frontmatter("dangling", { status: "superseded", superseded_by: "\"[[nowhere]]\"" }),
  });
  assert.deepEqual(report.checks["provenance-missing"].items.map((item) => [item.note, item.line, item.detail]), [[`${W}/claims.md`, 18, "2 fact lines without [source: … | as-of: YYYY-MM-DD]; lines 18, 22."]]);
  assert.deepEqual(found(report, "sources-empty"), [`${W}/nosrc.md`]);
  assert.deepEqual(report.checks["stale-review"].items.map((item) => item.detail), ["reviewed 334 days ago (2026-01-01); threshold 180."]);
  assert.deepEqual(found(report, "superseded-orphan"), [`${W}/orphan.md`, `${W}/dangling.md`]);
  assert.equal(lint({ [`${W}/old.md`]: frontmatter("old", { reviewed_at: "2026-01-01" }) }, { settings: { staleDays: 400 } }).checks["stale-review"], undefined);
});

test("open conflicts are inventory; fenced CONFLICT lines are ignored; large notes need an entry section", () => {
  const big = "x".repeat(25_000);
  const report = lint({
    [`${W}/index.md`]: `${frontmatter("i", { type: "index" })}[[c]] [[big]] [[framed]] [[contested]]`,
    [`${W}/c.md`]: `${frontmatter("c")}\n- CONFLICT: README says 3 [source: a | as-of: 2026-10-01]; spec says 5\n\`\`\`\nCONFLICT: example only\n\`\`\`\n`,
    [`${W}/contested.md`]: frontmatter("contested", { status: "contested" }),
    [`${W}/big.md`]: `${frontmatter("big")}\n# Big\n${big}\n`,
    [`${W}/framed.md`]: `${frontmatter("framed")}\n# Framed\n\n## Current picture\n- short\n\n${big}\n`,
  });
  assert.deepEqual(report.checks["conflict-open"].items.map((item) => [item.note, item.detail]), [[`${W}/c.md`, "1 CONFLICT lines."], [`${W}/contested.md`, "status contested."]]);
  assert.deepEqual(found(report, "oversized"), [`${W}/big.md`]);
});

test("scope: opt-in and opt-out flags, read-only notes, extra roots and a project filter", () => {
  const files = {
    [`${W}/index.md`]: `${frontmatter("i", { type: "index" })}[[kept]]`,
    [`${W}/kept.md`]: frontmatter("kept"),
    [`${W}/out.md`]: `${frontmatter("out", { wiki: "false" })}`,
    "projects/alpha/notes/in.md": `${frontmatter("in", { wiki: "true", summary: null })}`,
    "projects/alpha/specs/s.md": frontmatter("s", { summary: null }),
    "projects/beta/wiki/b.md": frontmatter("b", { summary: null }),
    "projects/alpha/long-term/old.md": "# legacy\n",
    "shared/knowledge/weekly/2026-48.md": "# generated\n",
  };
  const kinds = { "projects/alpha/long-term/old.md": "legacy", "shared/knowledge/weekly/2026-48.md": "generated" };
  const report = lint(files, { kinds });
  assert.deepEqual([report.scope.notes, report.scope.optedIn, report.scope.optedOut], [4, 1, 1]);
  assert.deepEqual(found(report, "frontmatter-field").sort(), ["projects/alpha/notes/in.md", "projects/beta/wiki/b.md"]);
  assert.ok(!JSON.stringify(report).includes("long-term") && !JSON.stringify(report).includes("weekly"));
  const withSpecs = lint(files, { kinds, settings: { roots: ["projects/*/specs"] } });
  assert.ok(found(withSpecs, "frontmatter-field").includes("projects/alpha/specs/s.md"));
  const alphaOnly = lint(files, { kinds, project: "alpha" });
  assert.equal(alphaOnly.scope.notes, 3);
  assert.ok(!found(alphaOnly, "frontmatter-field").includes("projects/beta/wiki/b.md"));
});

test("frontmatter reader handles inline lists, block lists, quotes and comments", () => {
  const fm = readWikiFrontmatter("---\naliases: [\"A, Inc\", 'B']\nsources:\n  - \"[[x]]\"\n  - y\nwiki: true # opt in\ntitle: \"Q: a\"\n---\nbody");
  assert.deepEqual(fm.data, { aliases: ["A, Inc", "B"], sources: ["[[x]]", "y"], wiki: "true", title: "Q: a" });
  assert.equal(fm.line.wiki, 6);
  assert.equal(readWikiFrontmatter("no frontmatter"), null);
});

test("wiki settings accept folders under projects or shared/knowledge only", async (t) => {
  const vault = await realpath(await mkdtemp(path.join(tmpdir(), "agent-vault-wiki-settings-")));
  t.after(() => rm(vault, { recursive: true, force: true }));
  await initVault(vault);
  assert.deepEqual((await saveSettings(vault, { wiki: { roots: ["projects/*/specs", "shared/knowledge/faq"] } })).wiki.roots, ["projects/*/specs", "shared/knowledge/faq"]);
  for (const roots of [["projects/alpha"], ["user/notes"], ["projects/*/../x"], ["projects/*/.hidden"], ["/abs"]]) {
    await assert.rejects(saveSettings(vault, { wiki: { roots } }), SettingsError, JSON.stringify(roots));
  }
  await assert.rejects(saveSettings(vault, { wiki: { staleDays: 0 } }), SettingsError);
});

test("tidy without wiki is unchanged; tidy --wiki adds the lint, records it and validates its project", async (t) => {
  const vault = await realpath(await mkdtemp(path.join(tmpdir(), "agent-vault-wiki-tidy-")));
  t.after(() => rm(vault, { recursive: true, force: true }));
  await initVault(vault);
  await scaffoldProject(vault, "alpha", "Alpha");
  await mkdir(path.join(vault, W), { recursive: true });
  await writeFile(path.join(vault, W, "index.md"), `${frontmatter("alpha-wiki", { type: "index" })}[[topic]]\n`);
  await writeFile(path.join(vault, W, "topic.md"), frontmatter("topic", { aliases: "[Topic]" }));
  await writeFile(path.join(vault, W, "unlisted.md"), "# no frontmatter\n");

  const plain = await auditVault(vault, { now: NOW });
  const withWiki = await auditVault(vault, { now: NOW, wiki: { project: null } });
  assert.equal(Object.hasOwn(plain, "wiki"), false);
  const { wiki, ...rest } = withWiki;
  assert.equal(JSON.stringify(rest), JSON.stringify(plain));
  assert.deepEqual(wiki.counts, { error: 1, warn: 1, info: 0 });
  assert.deepEqual(Object.keys(wiki.checks), ["frontmatter-missing", "not-indexed"]);

  await recordTidyAudit(vault, withWiki);
  await recordTidyAudit(vault, plain);
  assert.deepEqual(readTidyState(vault).wiki, { full: { auditedAt: NOW.toISOString(), notes: 3, counts: { error: 1, warn: 1, info: 0 } }, projects: {} });
  await assert.rejects(auditVault(vault, { wiki: { project: "missing" } }), /missing/);

  const run = (...args) => new Promise((resolve) => execFile(process.execPath, [cli, "tidy", ...args, "--path", vault], (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr })));
  const text = await run("--wiki", "--project", "alpha");
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /## Wiki\n {2}3 wiki notes in project alpha .*: 1 errors, 1 warnings, 0 notices\./);
  assert.match(text.stdout, /not-indexed \(warn, 1\)\n {2}projects\/alpha\/wiki\/unlisted\.md not linked or named in projects\/alpha\/wiki\/index\.md\./);
  assert.match((await run("--project", "alpha")).stderr, /--project only applies with --wiki/);
  assert.match((await run("--wiki", "--plan")).stderr, /read-only audit/);
});

test("diagnose trusts only an unfiltered wiki lint: a clean project lint never hides errors elsewhere", async (t) => {
  const vault = await realpath(await mkdtemp(path.join(tmpdir(), "agent-vault-wiki-diagnose-")));
  t.after(() => rm(vault, { recursive: true, force: true }));
  await initVault(vault);
  await scaffoldProject(vault, "alpha", "Alpha");
  await mkdir(path.join(vault, W), { recursive: true });
  await writeFile(path.join(vault, W, "index.md"), `${frontmatter("alpha-wiki", { type: "index" })}[[topic]]\n`);
  await writeFile(path.join(vault, W, "topic.md"), frontmatter("topic"));
  await mkdir(path.join(vault, "shared/knowledge"), { recursive: true });
  await writeFile(path.join(vault, "shared/knowledge/index.md"), `${frontmatter("shared-index", { type: "index" })}[[broken-note]]\n`);
  const wikiCheck = async (now) => (await diagnoseMemory(vault, {}, { now })).checks.find((item) => item.name === "wiki");

  assert.match((await wikiCheck(NOW)).detail, /not been linted as a whole/);
  const alpha = await auditVault(vault, { now: NOW, wiki: { project: "alpha" } });
  assert.deepEqual(alpha.wiki.counts, { error: 0, warn: 0, info: 0 });
  await recordTidyAudit(vault, alpha);
  const onlyProject = await wikiCheck(NOW);
  assert.equal(onlyProject.status, "info");
  assert.match(onlyProject.detail, /Only project lints exist \(alpha\)/);

  const full = await auditVault(vault, { now: NOW, wiki: { project: null } });
  assert.equal(full.wiki.counts.error, 1);
  await recordTidyAudit(vault, full);
  // A later clean project lint must not overwrite the full result.
  await recordTidyAudit(vault, await auditVault(vault, { now: NOW, wiki: { project: "alpha" } }));
  const withErrors = await wikiCheck(NOW);
  assert.equal(withErrors.status, "info");
  assert.match(withErrors.detail, /Last full wiki lint .*: 3 notes, 1 errors/);
  assert.match(withErrors.fix, /list the errors/);
  assert.deepEqual(Object.keys(readTidyState(vault).wiki.projects), ["alpha"]);

  await writeFile(path.join(vault, "shared/knowledge/index.md"), `${frontmatter("shared-index", { type: "index" })}Nothing yet.\n`);
  await recordTidyAudit(vault, await auditVault(vault, { now: NOW, wiki: { project: null } }));
  assert.equal((await wikiCheck(NOW)).status, "ok");
  assert.match((await wikiCheck(new Date(NOW.getTime() + 40 * 86_400_000))).fix, /stale/);
});
