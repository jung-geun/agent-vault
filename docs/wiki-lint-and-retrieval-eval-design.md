# Wiki lint and retrieval regression evaluation: design

Status: implemented. All five steps of the delivery order are done; spec sections 12.8, 12.9 and 14 describe the shipped behavior. The open decisions below remain open.

## Background

The Anthropic `managed-agents/knowledge-wiki` quickstart distills a document corpus into a Markdown wiki and checks it with two tools that Agent Vault lacks:

- `wiki_lint`, a set-level check of the wiki: dangling links, links written as paths, bad slugs, frontmatter names that differ from the file name, aliases claimed by two nodes, files missing from `_index.md`, index entries without a file, leftover stubs and oversized files.
- A question battery with answer keys, used to compare answering from the wiki with answering from raw documents.

Agent Vault already audits tags and links with `tidy` (spec section 12) and ranks memories deterministically (`lib/recall.mjs`, spec section 11). This design adds the two missing pieces without a second convention:

1. **Wiki lint** extends the existing read-only `tidy` audit with checks on curated wiki notes.
2. **Retrieval regression evaluation** measures whether `recall`, `long_search` and `doc_search` still return the expected memories and notes after a code, setting or content change.

Both stay inside the existing constraints: no model processes memory (spec 11.2), knowledge is never rewritten by an audit, and reads during evaluation must not change the state that ranking depends on.

## Part 1: Wiki lint

### Goals

- Find structural defects in curated knowledge notes that make them hard for an agent to navigate or trust: missing index entries, duplicate identities, missing provenance, unmarked staleness, unresolved conflicts and notes too large to read cheaply.
- Report only. Repairs remain explicit user actions; the existing `tidy --plan/--apply` keeps its current scope (tags and wikilinks).

### Non-goals

- No semantic fact checking, no model, no network.
- No checks on legacy journals, `user/`, generated `weekly/` views or SQLite memories. Those are immutable or generated (spec 12.1).
- No duplication of the link audit. Broken, ambiguous and fixable links are already reported by `tidy`; wiki lint references those counts instead of recomputing them.

### Scope: which notes are wiki notes

Lint applies to editable notes (the `doc_write` rule, `noteEditBlock`) under:

| Root | Index note |
| --- | --- |
| `projects/<id>/wiki/**` | `projects/<id>/wiki/index.md`, else `projects/<id>/index.md` |
| `shared/knowledge/**` (excluding `weekly/`) | `shared/knowledge/index.md` |

A note outside these roots opts in with `wiki: true` in frontmatter. A note inside them opts out with `wiki: false`. Keeping the scope explicit avoids flooding the report with session notes and templates.

`projects/<id>/specs/**` is deliberately not a default root. Accepted OpenSpec notes change only through reviewable changes, and many carry `sources: []` and an old `reviewed_at` by design, so `sources-empty` and `stale-review` would flag nearly every one. A spec opts in with `wiki: true`, or a vault adds `specs/` through `wiki.roots`.

### Checks

Severity: `error` means an agent will likely misread or miss the note; `warn` means degraded navigation; `info` is inventory.

| Id | Severity | Condition | Why it matters |
| --- | --- | --- | --- |
| `frontmatter-missing` | error | No frontmatter block | The vault schema (`_meta/SCHEMA.md`) requires it; Bases views and `doc_list` titles depend on it |
| `frontmatter-field` | warn | A required schema field is absent or has a value outside its enum (`type`, `status`, `confidence`, `authority`) | Filters and authority ranking fail silently |
| `id-duplicate` | error | Two wiki notes share a frontmatter `id` | One identity, two bodies |
| `alias-shared` | error | Two notes list the same `aliases` entry (case-folded, NFKC) or one note's alias equals another note's `id` or title | Upstream `shared_aliases`: a name must resolve to one node |
| `not-indexed` | warn | A wiki note is neither linked from nor named by path in the body of its index note (the root's `index.md`, else `projects/<id>/index.md`); also one finding per index note that does not exist | Upstream `not_indexed`: agents start at the index |
| `index-missing-target` | error | A link in the body of an index note resolves to `broken` | Upstream `indexed_missing` |
| `provenance-missing` | warn | Opted-in note (`provenance: claim`) has a bullet fact line without a `[source: … \| as-of: …]` marker | Per-claim provenance is only checked where the note asks for it |
| `sources-empty` | info | `authority: normative` or `derived` note with `sources: []` | Derived knowledge without a cited origin |
| `stale-review` | warn | `status: active` and `reviewed_at` older than `wiki.staleDays` (default 180) | Memory can lag reality |
| `superseded-orphan` | warn | `status: superseded` without a `superseded_by` frontmatter link, or the link does not resolve | Readers cannot find the current version |
| `conflict-open` | info | Body lines starting with `CONFLICT:` or `status: contested` | Inventory of unresolved disagreements, not an error |
| `oversized` | warn | Body over `wiki.largeBytes` (default 20 000 bytes) without a `## Current picture` or `## Summary` heading in the first 60 lines | Agents pay for every line; long notes need an entry section |

Each finding carries `{ check, severity, note, line?, detail }`, plus `notes` for cross-note findings. Every note in scope is editable, so no per-finding flag is needed. Line numbers come from the same frontmatter and code-masking helpers `tidy` uses (`FRONTMATTER`, `maskCode`, `extractLinks`, `resolveLink` in `lib/note-scan.mjs`), so code spans and fenced examples are never checked. `alias-shared` fires when an `aliases` entry folds (NFKC, case, whitespace) to the same name as another note's alias, `id` or title; two notes that only share a title are not reported. Required fields are the twelve keys of the schema's canonical frontmatter; `type` also accepts `reference` and `design`, which `doc_write` and the wiki view use.

### New frontmatter fields

All optional and additive; existing notes stay valid.

```yaml
aliases: ["Agent Vault", "agent-vault-skill"]   # other names for the same subject
provenance: claim                               # opt in to per-line source markers
superseded_by: "[[projects/agent-vault/wiki/new-note]]"
wiki: true | false                              # opt in or out of wiki scope
```

The `_meta/SCHEMA.md` template in `lib/vault-core.mjs` documents these fields and the claim marker:

```markdown
- Search timeout is 2 000 ms. [source: spec.md §11.3 | as-of: 2026-11-18]
- CONFLICT: README says X [source: README.md | as-of: 2026-10-01]; spec says Y [source: spec.md | as-of: 2026-11-18]
```

### Interface

Extend `tidy` rather than add a tool, because the contract is identical: read-only audit, recorded audit time and a `diagnose` reminder.

- CLI: `vault-cli tidy --wiki [--project <id>] [--limit 25] [--json]`. `--project` keeps only notes under `projects/<id>/` and fails for an unknown project.
- MCP: `tidy { wiki: true, project?: string, limit?: number }`. `wiki` with `plan` is refused, as `--wiki` with `--plan` is in the CLI.
- Without `--wiki`, `tidy` output is unchanged.

Report shape:

```json
{
  "wiki": {
    "scope": { "notes": 214, "roots": ["projects/*/wiki", "shared/knowledge"], "project": null, "optedIn": 3, "optedOut": 1 },
    "counts": { "error": 2, "warn": 17, "info": 9 },
    "checks": { "not-indexed": { "total": 6, "items": [] } },
    "links": { "broken": 4, "fixable": 1, "note": "Links in wiki notes only; run vault-cli tidy for each link and its repair." }
  }
}
```

### Implementation

- `lib/wiki-lint.mjs` exports a pure `lintWiki(notes, { linkIndex, now, settings, project, limit })` that takes note texts and returns findings. Pure input makes it testable without a vault.
- `scanVault` in `lib/vault-tidy.mjs` keeps the text of wiki candidates only when a wiki audit is requested: notes under a root, `projects/<id>/index.md`, and notes whose frontmatter says `wiki: true`. One scan serves both audits, within the existing 20 000-file and 1 MB-per-note limits.
- `recordTidyAudit` stores an unfiltered wiki audit under `wiki.full` and a `--project` audit under `wiki.projects.<id>` in `.agent-vault/tidy.json`; a later tag-and-link audit keeps both. `diagnose` trusts only `wiki.full`, so a clean project audit never hides errors in shared knowledge or other projects.
- Settings: `wiki.staleDays` (1–3650, default 180), `wiki.largeBytes` (1000–1 000 000, default 20 000), `wiki.roots` (at most 20 extra folders: inside `projects/<id>/` or `projects/*/`, or `shared/knowledge` and below; a whole project is refused). Configured with `vault-cli config --wiki-stale-days`, `--wiki-large-bytes` and `--wiki-roots a,b|none`.

### Tests

`test/wiki-lint.test.mjs` with an in-memory note list, one case per check plus:

- a code-fenced `[[link]]` and `CONFLICT:` line are ignored;
- a legacy journal and a `weekly/` note are never reported;
- `wiki: false` excludes a note inside a root, `wiki: true` includes one outside;
- case- and NFKC-folded alias collisions (`Agent Vault` versus `agent vault`, full-width letters);
- a Korean alias collision;
- `tidy` without `--wiki` produces byte-identical JSON to the current output.

## Part 2: Retrieval regression evaluation

### Goals

- Detect when a change to ranking code (`recall.mjs`, `search-modes.mjs`, `similarity.mjs`, `similar-search.mjs`), settings (embedding model, tag aliases) or vault content makes a previously found memory or note drop out of the top results.
- Make results comparable across runs: same cases, same corpus fingerprint and recorded code version.

### Non-goals

- No answer generation or LLM judge. Evaluation measures retrieval, not answer quality.
- No automatic case harvesting from prompts or history. Cases are written by the user.
- No team memory. External team stores are keyword-only and shared, so they stay out of scope.

### Side-effect-free execution

Evaluation must not change what it measures. Today, explicit searches have three side effects:

| Side effect | Where | Effect on ranking |
| --- | --- | --- |
| `touchRead` increments `read_count` and `last_read_at` | `longMemorySearch`, `recallMemory`, `longMemoryRead` in `lib/memory-tiers.mjs` | `read_count` is a ranking factor (up to +50%) in `rankMemories` |
| `recordToolUse` counts operations and creates review tickets | MCP wrapper | Schedules maintenance |
| Embedding backfill writes vectors | `similarRank(..., { backfill: true })` | Changes whether `auto` uses embeddings or `chars` |

The evaluator therefore never goes through the MCP tools. It calls pure ranking functions directly:

- Refactor `recallMemory` and `longMemorySearch` so ranking (`rankedRecall`, `searchMemories`, `rankCandidates`) is separable from `touchRead`. The public tools keep their current behavior. The evaluator calls the ranking half only.
- `rankCandidates` and `similarRank` receive `backfill: false` from the evaluator. When `method: "auto"` finds missing vectors, the case result records `method: "chars"` plus `fallback`, exactly as a live search would without backfill. `method: "embedding"` with missing vectors makes the case `skipped`, with the reason, rather than failing the run.
- `doc_search` keyword mode (`searchMemory` in `lib/memory-store.mjs`) only reads files; the access log is written by the MCP wrapper, so the evaluator calls it directly.
- SQLite is opened read-only on a separate connection. When no `-wal` file exists (no writer has the database open), it is opened `immutable`: no locks and no `-wal`/`-shm` sidecars, so a standalone CLI run leaves the database directory untouched. A writer that starts during such a run is not seen and could make its reads inconsistent. Beside a live writer, the connection shares the WAL as an ordinary reader and any sidecar stays owner-only. The report's `sqliteMode` says which applied. For PostgreSQL and MySQL, the evaluator uses the same read paths and never calls `touchRead`; a database-level read-only role is recommended but not required.
- The recency factor depends on `now`. Each run records its `now`. `--as-of <ISO date>` pins it so two runs differ only by code or content.

### Case file

Cases are local and private: `.agent-vault/eval/retrieval.jsonl`, one JSON object per line. The file is never sent anywhere. Queries pass through the secret detector when loaded; a credential-shaped query is rejected with its line number.

```json
{"id": "regex-timeout", "tool": "recall", "project": "agent-vault", "query": "정규식 검색이 멈추지 않게 하는 제한", "k": 5,
 "expect": [{"memory": {"scope": "project", "slug": "regex-worker-timeout"}}],
 "forbid": [{"memory": {"scope": "project", "slug": "regex-timeout-old"}}]}
{"id": "tidy-backups", "tool": "doc_search", "query": "tidy backups undo", "k": 3,
 "expect": [{"path": "projects/agent-vault/wiki/tidy.md"}]}
{"id": "embedding-ko", "tool": "long_search", "mode": "similar", "method": "embedding", "project": "agent-vault",
 "query": "한국어 의역 검색", "k": 5, "expect": [{"memory": {"scope": "project", "slug": "multilingual-embedding-choice"}}]}
```

| Field | Meaning |
| --- | --- |
| `id` | Stable case name, unique in the file |
| `tool` | `recall`, `long_search` or `doc_search` |
| `mode`, `method`, `flags` | As in spec 11.3; default `keyword` |
| `project`, `scope`, `role` | Namespace, as for the tool |
| `k` | Cutoff, 1–10 for regex and similar modes, 1–20 otherwise |
| `expect` | Items that should appear within `k`, in preference order |
| `forbid` | Items that must not appear within `k`, typically superseded or archived memories |

Targets name a memory by `scope`, `project` and `slug`, which is unique per scope (`insertMemory` rejects a duplicate slug), or a note by vault-relative `path`. Memory ids are not used because a case should survive a migration between backends.

Target resolution at run time:

- An expected memory that is superseded is followed through `superseded_by` to its active successor, and the result records `resolvedVia: "superseded_by"` and the successor id. A forbidden memory is taken as named, without following, because a superseded predecessor is exactly what must stay out of results.
- An archived, missing or non-knowledge target, a broken `superseded_by` chain, or a note path that does not exist makes the case `invalid`, not failed, so content cleanup is not reported as a ranking regression.
- A forced `method: "embedding"` search whose candidates lack vectors cannot run without backfill; the case is `skipped`. Any other tool error makes it `error`. Neither counts toward the shares.
- `recall` runs with `maxChars: 8000`, its ceiling, so the character budget cuts a top-`k` list as late as possible. Live calls default to 4000 and may return fewer items.

### Metrics

Per case: the rank of each expected item (`null` when outside `k`), forbidden items found within `k`, the best rank among expected items, `hit@1`, `hit@k`, its reciprocal rank, the method actually used and any fallback reason. A case passes when an expected item is within `k` and no forbidden item is.

Aggregated per `tool × mode × method`:

| Metric | Definition |
| --- | --- |
| `hit@1` | Share of valid cases with an expected item ranked 1 |
| `hit@k` | Share of valid cases with at least one expected item within `k` |
| `MRR` | Mean reciprocal rank of the best-ranked expected item, 0 when none is within `k` |
| `forbiddenHits` | Count of forbidden items within `k` |
| `invalid`, `skipped`, `error` | Counts, reported and excluded from the shares |

These are small-sample counts. The report prints the number of valid cases next to every share and never prints a share for fewer than five cases. Cases that never ran are grouped under the method they asked for (`auto` when a similar case names none).

### Baselines and comparison

```text
vault-cli eval retrieval [--cases <file>] [--project <id>] [--as-of <date>] [--json]
vault-cli eval retrieval --validate [--cases <file>]
vault-cli eval retrieval [--save-baseline <name> [--force]] [--compare <name> [--fail-on-regression]]
```

The case file defaults to `.agent-vault/eval/retrieval.jsonl`. A run refuses to start when any line has a format problem. `--project` keeps only cases that name that project and records the filter, so a later comparison does not report the other cases as removed. `--as-of` takes `YYYY-MM-DD` or a zoned ISO timestamp; without it, every comparison also lists `now` as a difference.

A baseline in `.agent-vault/eval/baselines/<name>.json` (owner-only) stores the whole run, including a fingerprint:

- package version and, in a source checkout, the git commit;
- settings that affect ranking: embedding provider and model, recall settings, and a hash of `tag-aliases.json`;
- a corpus fingerprint per namespace the cases search: count of active knowledge entries plus a hash over sorted `(slug, content_hash)` pairs, and for notes a hash over every visible Markdown path and its bytes;
- the `now` used.

An existing baseline is replaced only with `--force`; the check runs before ranking, so a refused save costs nothing. `--compare` and `--save-baseline` can be combined: compare first, then save.

`--compare` reports per case `improved`, `regressed` (an expected item left the top `k`, its rank worsened, or a forbidden item entered), `unchanged`, `invalid` (a valid case became invalid, skipped or an error, or the reverse), `changed` (the case definition changed, by a hash of its canonical JSON, so ranks are not compared), `new` or `removed`, and per-group deltas of the shares. When the corpus fingerprint differs, the report says that a change may come from content rather than code. `--fail-on-regression` exits 1 on any regression, for use before releasing a ranking change.

`--validate` checks the case file without ranking: JSON syntax, duplicate ids, field ranges, credential-shaped queries and unresolved targets. It exits 1 when anything is wrong.

### Repository benchmark

User vault cases cannot run in CI. The repository therefore ships a fixed benchmark that exercises the same evaluator:

- `test/fixtures/retrieval/corpus.json`: 42 synthetic memories and 14 notes in Korean, English and mixed text, including particle variants (`배포는`), typos, partial identifiers, a one-hop and a two-hop superseded chain, an archived memory, role-scoped and global memories, and near-duplicates.
- `test/fixtures/retrieval/cases.jsonl`: 36 cases covering keyword, regex and `chars` recall; `long_search` keyword, regex and `chars`; `doc_search` keyword, regex and `chars`; plus invalid targets and one forced-embedding case that must be `skipped`. Embedding rankings are excluded because they depend on a local model.
- `test/retrieval-eval.test.mjs` builds a temporary vault from the fixture with a fixed `now`, runs the evaluator and asserts:
  - a known per-case status and best-rank table, so any ranking change is visible in the diff of the test;
  - `forbiddenHits` is 0, and separately that a forbidden hit fails a case even when the expected item ranks first;
  - the `memories`, `reviews` and `meta` rows and the `memory_embeddings` count are unchanged after the run, and no access log is written;
  - one- and two-hop superseded targets are followed and an archived target is `invalid`;
  - the SQLite evaluation connection rejects writes;
  - after every writer has closed, a cold open succeeds, leaves `memory.db` byte-identical and, when opened `immutable`, creates no sidecars;
  - the CLI, run as a separate process, validates the fixture (3 unresolved targets, exit 1), saves an owner-only baseline, refuses to overwrite it, compares cleanly, and exits 1 with a `regressed` case and a content-change notice after a note edit lets a forbidden note in.

A ranking change that intentionally moves results updates the rank table in the same commit, so the review shows exactly which cases moved.

### Implementation

- `lib/retrieval-eval.mjs`: case parsing and validation, target resolution, per-case execution through the ranking halves, metrics, fingerprints, baselines, comparison and text rendering.
- `lib/memory-db.mjs`: `openVaultMemoryDbReadOnly` opens SQLite as a separate read-only connection that never migrates, so a stray write fails at the engine. It refuses a database whose schema predates the running version. A SQL server store reuses the shared connection and relies on the evaluator calling read paths only.
- Refactor in `lib/memory-tiers.mjs`: split ranking from `touchRead` for `recall` and `long_search`; pass `backfill: false` through `rankCandidates` to `similarRank`.
- `bin/vault-cli.mjs`: the `eval retrieval` subcommand. No MCP tool in the first version: evaluation is an operator action, and an MCP tool would invite agents to run it mid-task.
- Spec: new section 14 describing the case file, metrics, side-effect guarantees and limits.

## Delivery order

| Step | Change | Verification |
| --- | --- | --- |
| 1 | Split ranking from `touchRead`; add `backfill` pass-through | Existing `memory-tiers`, `search-modes`, `similarity` and `mcp` tests unchanged |
| 2 | `lib/retrieval-eval.mjs` and the repository benchmark | `node --test test/retrieval-eval.test.mjs`, including the no-side-effect assertions |
| 3 | `vault-cli eval retrieval` with baselines and comparison | CLI test on a temporary vault; manual run against the maintainer vault |
| 4 | `lib/wiki-lint.mjs`, `scanVault` extension, `tidy --wiki` | `node --test test/wiki-lint.test.mjs test/vault-tidy.test.mjs` |
| 5 | Schema template, `diagnose` reminder, spec and README updates | `npm run check`; `diagnose` test |

The evaluator comes first because it gives a measured baseline before any wiki convention or ranking change is introduced.

## Open decisions

1. **Wiki roots.** The defaults are `projects/<id>/wiki/` and `shared/knowledge/`; specs are excluded for the reason given under Scope. If the maintainer vault keeps curated knowledge elsewhere, change the defaults rather than rely on `wiki: true` everywhere.
2. **Required claim provenance.** `provenance-missing` is opt-in per note. Making it the default for `authority: normative` notes would raise many warnings on existing notes; decide after the first audit.
3. **Usage weighting in evaluation.** The evaluator ranks with the real `read_count`, so results reflect live behavior, but accumulated reads can move rankings between runs. A `--ignore-usage` switch can isolate code changes if this proves noisy.
4. **Case location.** `.agent-vault/eval/` keeps private queries out of synced Markdown. If the user wants cases versioned with the vault, a `projects/<id>/eval/retrieval.jsonl` location can be added as a second source.

## Limits

- Lint checks structure and markers, not truth. A note with correct provenance markers can still be wrong.
- Retrieval metrics depend on the cases written. A small battery measures only what it asks.
- Embedding results depend on the local model and are not reproducible across machines; the repository benchmark excludes them.
- The upstream quickstart's cost and accuracy figures come from its own corpus and models and do not predict results here.
