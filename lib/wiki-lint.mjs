// Structural lint for curated wiki notes: missing index entries, duplicate identities, missing provenance, unmarked staleness,
// open conflicts and notes too large to read cheaply. Pure: it takes note texts and the vault's link index and returns findings,
// so every rule is testable on plain strings. It reports only; it never edits a note. No model and no network are involved.
import { FRONTMATTER, extractLinks, maskCode, resolveLink, splitFlow, unquote } from "./note-scan.mjs";

export const WIKI_CHECKS = Object.freeze({
  "frontmatter-missing": "error",
  "frontmatter-field": "warn",
  "id-duplicate": "error",
  "alias-shared": "error",
  "not-indexed": "warn",
  "index-missing-target": "error",
  "provenance-missing": "warn",
  "sources-empty": "info",
  "stale-review": "warn",
  "superseded-orphan": "warn",
  "conflict-open": "info",
  oversized: "warn",
});

const DEFAULT_ROOTS = ["projects/*/wiki", "shared/knowledge"];
const REQUIRED_FIELDS = ["id", "title", "type", "status", "summary", "created", "updated", "tags", "sources", "confidence", "reviewed_at", "authority"];
// The union of the types the vault schema, doc_write and the wiki view write.
const ENUMS = {
  type: ["spec", "project", "concept", "decision", "source", "report", "index", "template", "reference", "design"],
  status: ["active", "draft", "contested", "superseded", "archived"],
  confidence: ["high", "medium", "low"],
  authority: ["normative", "derived", "evidence", "historical"],
};
const DATE_FIELDS = ["created", "updated", "reviewed_at"];
const ENTRY_HEADING = /^#{2,3}\s+(?:current picture|summary)\s*$/im;
const ENTRY_LINES = 60;
const BULLET = /^\s*(?:[-*+]|\d+[.)])\s+(\S.*)$/;
const CLAIM_MARKER = /\[source:\s*[^\]|]+?\s*\|\s*as-of:\s*\d{4}-\d{2}-\d{2}\s*\]/i;
const CONFLICT = /^\s*(?:(?:[-*+]|\d+[.)])\s+)?CONFLICT:/;
const LINE_SAMPLE = 5;
const DAY_MS = 86_400_000;

const isDate = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(`${value}T00:00:00Z`));
const nameKey = (value) => String(value).normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
// Whether `text` names a note by vault path, with or without .md, as a whole path (deploy must not match deploy-old).
const namesPath = (text, rel) => new RegExp(`(?<![\\w/-])${rel.slice(0, -3).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\.md)?(?![\\w/-])`).test(text);

/**
 * Parse the frontmatter fields the lint reads: scalars, inline `[a, "b"]` lists and block lists. Values are unquoted strings or
 * string arrays. Returns null when there is no frontmatter block. `line` maps a key to its 1-based line in the note.
 */
export function readWikiFrontmatter(text) {
  const match = FRONTMATTER.exec(text);
  if (!match) return null;
  const lines = match[1].split(/\r?\n/);
  const data = {};
  const line = {};
  for (let index = 0; index < lines.length; index++) {
    const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*?)\s*$/.exec(lines[index]);
    if (!kv) continue;
    const [, key, raw] = kv;
    const rest = raw.replace(/\s+#.*$/, "");
    line[key] = index + 2;
    if (rest.startsWith("[") && rest.endsWith("]")) {
      data[key] = splitFlow(rest.slice(1, -1)).map(unquote).filter(Boolean);
    } else if (rest === "") {
      const items = [];
      while (index + 1 < lines.length) {
        const item = /^\s+-\s*(.*?)\s*$/.exec(lines[index + 1]);
        if (!item) break;
        index++;
        if (item[1]) items.push(unquote(item[1]));
      }
      data[key] = items.length ? items : "";
    } else {
      data[key] = unquote(rest);
    }
  }
  return { data, line, bodyStart: match[0].length, bodyLine: lines.length + 3 };
}

/** Compile configured roots (`projects/*` segments match one project id) plus the defaults, most specific first. */
function compileRoots(extra) {
  return [...new Set([...DEFAULT_ROOTS, ...extra])].map((root) => ({
    root,
    pattern: new RegExp(`^(${root.split("/").map((part) => (part === "*" ? "[^/]+" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("/")})/`),
  }));
}

const projectOf = (rel) => /^projects\/([^/]+)\//.exec(rel)?.[1] ?? null;

/** Index notes that may list a note: its root's own index.md, then the project's index.md. */
function indexCandidates(rel, matchedRoot) {
  const project = projectOf(rel);
  return [...new Set([...(matchedRoot ? [`${matchedRoot}/index.md`] : []), ...(project ? [`projects/${project}/index.md`] : [])])];
}

const box = () => ({ total: 0, items: [] });

/**
 * Lint wiki notes. `notes` are `{ rel, kind, text }` for editable candidates (and any index note they may need); `linkIndex` is
 * `buildLinkIndex` over every vault file. Scope: editable notes under the default or configured roots, plus notes with
 * `wiki: true`, minus notes with `wiki: false`; `project` narrows it to one project. Returns `{ scope, counts, checks, links }`;
 * each check lists at most `limit` findings and reports its total.
 */
export function lintWiki(notes, { linkIndex, now = new Date(), settings = {}, project = null, limit = 25 } = {}) {
  const staleDays = settings.staleDays ?? 180;
  const largeBytes = settings.largeBytes ?? 20_000;
  const roots = compileRoots(settings.roots ?? []);
  const byRel = new Map(notes.map((note) => [note.rel, note]));
  const parsed = new Map();
  const parse = (note) => {
    if (!parsed.has(note.rel)) {
      const fm = readWikiFrontmatter(note.text);
      const masked = maskCode(note.text);
      parsed.set(note.rel, { fm, masked, body: masked.slice(fm?.bodyStart ?? 0), bodyLine: fm?.bodyLine ?? 1 });
    }
    return parsed.get(note.rel);
  };

  // ------------------------------------------------------------ scope
  let optedIn = 0;
  let optedOut = 0;
  const scoped = [];
  for (const note of notes) {
    if (note.kind !== "mutable") continue;
    if (project && projectOf(note.rel) !== project) continue;
    const matched = roots.find(({ pattern }) => pattern.test(note.rel));
    const flag = parse(note).fm?.data.wiki;
    if (matched && flag === "false") { optedOut++; continue; }
    if (!matched && flag !== "true") continue;
    if (!matched) optedIn++;
    scoped.push({ note, root: matched ? matched.pattern.exec(note.rel)[1] : null });
  }

  const checks = Object.fromEntries(Object.keys(WIKI_CHECKS).map((id) => [id, box()]));
  const add = (check, finding) => {
    const target = checks[check];
    target.total++;
    if (target.items.length < limit) target.items.push({ check, severity: WIKI_CHECKS[check], ...finding });
  };
  const nowMs = now.getTime();

  // ------------------------------------------------------------ per-note checks
  const ids = new Map();
  const names = new Map(); // nameKey -> [{ rel, as }]
  const indexes = new Map(); // index rel -> [rel of notes it should list]
  const isIndex = (rel) => /(?:^|\/)index\.md$/.test(rel);
  let brokenLinks = 0;
  let fixableLinks = 0;
  for (const { note, root } of scoped) {
    const { fm, masked, body, bodyLine } = parse(note);
    for (const link of extractLinks(masked)) {
      const res = resolveLink(linkIndex, note.rel, link.target);
      if (res.status === "broken") brokenLinks++;
      else if (["case", "folder", "moved"].includes(res.status)) fixableLinks++;
    }
    if (!isIndex(note.rel)) {
      const candidates = indexCandidates(note.rel, root);
      const index = candidates.find((rel) => byRel.has(rel)) ?? candidates[0] ?? null;
      if (index) indexes.set(index, [...(indexes.get(index) ?? []), note.rel]);
    }
    if (!fm) {
      add("frontmatter-missing", { note: note.rel, line: 1, detail: "No YAML frontmatter block." });
      continue;
    }
    const { data, line } = fm;
    const missing = REQUIRED_FIELDS.filter((key) => data[key] === undefined || (key !== "sources" && key !== "tags" && data[key] === ""));
    const invalid = [];
    for (const [key, allowed] of Object.entries(ENUMS)) {
      if (typeof data[key] === "string" && data[key] !== "" && !allowed.includes(data[key])) invalid.push(`${key}: ${data[key]}`);
    }
    for (const key of DATE_FIELDS) if (typeof data[key] === "string" && data[key] !== "" && !isDate(data[key])) invalid.push(`${key}: ${data[key]}`);
    if (missing.length || invalid.length) {
      add("frontmatter-field", {
        note: note.rel, line: 1,
        detail: [missing.length ? `missing ${missing.join(", ")}` : "", invalid.length ? `invalid ${invalid.join("; ")}` : ""].filter(Boolean).join("; "),
      });
    }

    if (typeof data.id === "string" && data.id) ids.set(data.id, [...(ids.get(data.id) ?? []), note.rel]);
    const aliases = Array.isArray(data.aliases) ? data.aliases : typeof data.aliases === "string" && data.aliases ? [data.aliases] : [];
    for (const [as, values] of [["alias", aliases], ["id", typeof data.id === "string" && data.id ? [data.id] : []], ["title", typeof data.title === "string" && data.title ? [data.title] : []]]) {
      for (const value of values) {
        const key = nameKey(value);
        if (key) names.set(key, [...(names.get(key) ?? []), { rel: note.rel, as, value }]);
      }
    }

    if (data.provenance === "claim") {
      const lines = body.split(/\r?\n/);
      const unmarked = [];
      for (let index = 0; index < lines.length; index++) {
        if (BULLET.test(lines[index]) && !CLAIM_MARKER.test(lines[index])) unmarked.push(bodyLine + index);
      }
      if (unmarked.length) {
        add("provenance-missing", { note: note.rel, line: unmarked[0], detail: `${unmarked.length} fact lines without [source: … | as-of: YYYY-MM-DD]; lines ${unmarked.slice(0, LINE_SAMPLE).join(", ")}${unmarked.length > LINE_SAMPLE ? ", …" : ""}.` });
      }
    }

    const sources = data.sources;
    if (["normative", "derived"].includes(data.authority) && (sources === undefined || sources === "" || (Array.isArray(sources) && sources.length === 0))) {
      add("sources-empty", { note: note.rel, line: line.sources ?? 1, detail: `authority ${data.authority} with no sources.` });
    }

    if (data.status === "active" && isDate(data.reviewed_at)) {
      const days = Math.floor((nowMs - Date.parse(`${data.reviewed_at}T00:00:00Z`)) / DAY_MS);
      if (days > staleDays) add("stale-review", { note: note.rel, line: line.reviewed_at, detail: `reviewed ${days} days ago (${data.reviewed_at}); threshold ${staleDays}.` });
    }

    if (data.status === "superseded") {
      const raw = typeof data.superseded_by === "string" ? data.superseded_by : "";
      const target = /^\[\[([^\]|#^]+)/.exec(raw)?.[1] ?? raw;
      if (!target.trim()) add("superseded-orphan", { note: note.rel, line: line.status, detail: "status superseded without superseded_by." });
      else {
        const res = resolveLink(linkIndex, note.rel, target);
        if (res.status !== "ok") add("superseded-orphan", { note: note.rel, line: line.superseded_by, detail: `superseded_by ${raw} does not resolve (${res.status}).` });
      }
    }

    const conflictLines = [];
    body.split(/\r?\n/).forEach((text, index) => { if (CONFLICT.test(text)) conflictLines.push(bodyLine + index); });
    if (conflictLines.length || data.status === "contested") {
      add("conflict-open", { note: note.rel, line: conflictLines[0] ?? line.status, detail: [data.status === "contested" ? "status contested" : "", conflictLines.length ? `${conflictLines.length} CONFLICT lines` : ""].filter(Boolean).join("; ") + "." });
    }

    const bytes = Buffer.byteLength(note.text.slice(fm.bodyStart));
    if (bytes > largeBytes && !ENTRY_HEADING.test(note.text.slice(fm.bodyStart).split(/\r?\n/).slice(0, ENTRY_LINES).join("\n"))) {
      add("oversized", { note: note.rel, line: bodyLine, detail: `${bytes} bytes of body without a "## Current picture" or "## Summary" heading in its first ${ENTRY_LINES} lines.` });
    }
  }

  // ------------------------------------------------------------ cross-note checks
  for (const [id, rels] of [...ids].sort(([a], [b]) => a.localeCompare(b))) {
    if (rels.length > 1) add("id-duplicate", { note: rels[0], detail: `id ${id} is also used by ${rels.slice(1).join(", ")}.`, notes: rels });
  }
  // An alias must name one note. Two notes sharing only a title is common and not reported; an alias meeting another note's
  // alias, id or title is.
  for (const [, owners] of [...names].sort(([a], [b]) => a.localeCompare(b))) {
    const notesHere = [...new Set(owners.map((owner) => owner.rel))];
    const alias = owners.find((owner) => owner.as === "alias");
    if (notesHere.length < 2 || !alias) continue;
    add("alias-shared", { note: alias.rel, detail: `"${alias.value}" names ${notesHere.length} notes: ${owners.map((owner) => `${owner.rel} (${owner.as})`).join(", ")}.`, notes: notesHere });
  }

  // Every index note in scope has its links checked, even when no other note is filed under it yet.
  for (const { note } of scoped) if (isIndex(note.rel) && !indexes.has(note.rel)) indexes.set(note.rel, []);
  for (const [indexRel, members] of [...indexes].sort(([a], [b]) => a.localeCompare(b))) {
    const index = byRel.get(indexRel);
    if (!index) {
      add("not-indexed", { note: indexRel, detail: `index note does not exist; ${members.length} wiki notes have no index to be listed in.`, notes: members.slice(0, LINE_SAMPLE) });
      continue;
    }
    const { fm, masked } = parse(index);
    const listed = new Set();
    // Only the body lists notes; a link in the index's own frontmatter (sources, superseded_by) is not an entry.
    for (const link of extractLinks(masked)) {
      if (link.start < (fm?.bodyStart ?? 0)) continue;
      const res = resolveLink(linkIndex, indexRel, link.target);
      if (res.status === "ok" && res.key) listed.add(`${res.key}.md`);
      else if (res.status === "broken") add("index-missing-target", { note: indexRel, line: link.line, detail: `${link.kind === "wiki" ? `[[${link.target}]]` : link.target} resolves to no note.` });
    }
    for (const rel of members) {
      const mentioned = listed.has(rel) || namesPath(masked.slice(fm?.bodyStart ?? 0), rel);
      if (!mentioned) add("not-indexed", { note: rel, detail: `not linked or named in ${indexRel}.` });
    }
  }

  const counts = { error: 0, warn: 0, info: 0 };
  for (const [id, found] of Object.entries(checks)) counts[WIKI_CHECKS[id]] += found.total;
  return {
    scope: { notes: scoped.length, roots: roots.map(({ root }) => root), project, optedIn, optedOut },
    counts,
    checks: Object.fromEntries(Object.entries(checks).filter(([, found]) => found.total > 0)),
    links: { broken: brokenLinks, fixable: fixableLinks, note: "Links in wiki notes only; run vault-cli tidy for each link and its repair." },
  };
}

/** Whether the scan must keep a note's text for the lint: wiki candidates, opt-ins and every index note they may need. */
export function wikiCandidate(rel, text, extraRoots = []) {
  if (/^projects\/[^/]+\/index\.md$/.test(rel)) return true;
  if (compileRoots(extraRoots).some(({ pattern }) => pattern.test(rel))) return true;
  return /^wiki\s*:\s*["']?true/m.test(FRONTMATTER.exec(text)?.[1] ?? "");
}

export function renderWikiReport(wiki) {
  const out = ["", "## Wiki"];
  const { scope, counts, checks, links } = wiki;
  out.push(`  ${scope.notes} wiki notes${scope.project ? ` in project ${scope.project}` : ""} under ${scope.roots.join(", ")} (${scope.optedIn} opted in, ${scope.optedOut} opted out): ${counts.error} errors, ${counts.warn} warnings, ${counts.info} notices.`);
  out.push(`  Links in wiki notes: ${links.broken} broken, ${links.fixable} fixable (details: vault-cli tidy).`);
  for (const [id, found] of Object.entries(checks)) {
    out.push("", `  ${id} (${WIKI_CHECKS[id]}, ${found.total})`);
    for (const item of found.items) out.push(`  ${item.note}${item.line ? `:${item.line}` : ""} ${item.detail}`);
    if (found.total > found.items.length) out.push(`  ... and ${found.total - found.items.length} more (use --limit)`);
  }
  return out.join("\n");
}
