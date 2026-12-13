// Vault-level settings for memory architecture: join mode, review thresholds, team memory backend, access guard.
// Stored at <vault>/.agent-vault/settings.json. Only the user edits it (vault-cli config ...); MCP tools can read a redacted summary, never write it.
// Secrets are never stored: the team HTTP backend reads its bearer token from an environment variable named here.
import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { findSecretLabel } from "./secret-detector.mjs";

export const HARNESSES = Object.freeze(["omp", "claude", "codex", "generic"]);
export const JOIN_MODES = Object.freeze(["manual", "auto"]);
export const GUARD_MODES = Object.freeze(["block", "off"]);
export const TEAM_BACKENDS = Object.freeze(["file", "http", "sql"]);
export const EMBEDDING_PROVIDERS = Object.freeze(["auto", "off", "http"]);
const DATABASE_DRIVERS = ["sqlite", "postgres", "mysql", "mariadb"];
const DEFAULT_DATABASE = Object.freeze({ driver: "sqlite", urlEnv: null, urlFile: null });

export const DEFAULT_SETTINGS = Object.freeze({
  version: 1,
  join: Object.freeze({ default: "manual", harnesses: Object.freeze({}) }),
  review: Object.freeze({ thresholds: Object.freeze([5, 10, 20]), repeatEvery: 20, staleShortTermDays: 14, hotReadCount: 10 }),
  team: Object.freeze({ enabled: false, backend: "file", path: null, url: null, tokenEnv: null, teamId: "default", allowWrite: true, database: DEFAULT_DATABASE }),
  guard: Object.freeze({ mode: "block" }),
  weekly: Object.freeze({ retentionMonths: 3, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, workdayStart: "09:00" }),
  persona: Object.freeze({ enabled: true, minObservations: 3, maxContextChars: 2000 }),
  recall: Object.freeze({ auto: false, limit: 5, maxChars: 2000 }),
  embedding: Object.freeze({ provider: "auto", endpoint: null, model: null, timeoutMs: 3000, backfillPerCall: 64 }),
  wiki: Object.freeze({ staleDays: 180, largeBytes: 20_000, roots: Object.freeze([]) }),
  database: DEFAULT_DATABASE,
});

// Extra wiki-lint roots: a folder inside projects/<id>/ (projects/*/ for every project) or shared/knowledge itself or below it.
// Whole projects are refused: they hold session notes and templates that are not curated knowledge.
const WIKI_SEGMENT = "[A-Za-z0-9][A-Za-z0-9_-]{0,63}";
export const WIKI_ROOT = new RegExp(`^(?:projects/(?:\\*|${WIKI_SEGMENT})(?:/${WIKI_SEGMENT})+|shared/knowledge(?:/${WIKI_SEGMENT})*)$`);

export class SettingsError extends Error {
  constructor(message) {
    super(message);
    this.name = "SettingsError";
  }
}

const settingsFile = (vault) => path.join(vault, ".agent-vault", "settings.json");

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));

function keys(value, allowed, name) {
  if (!object(value)) throw new SettingsError(`${name} must be an object.`);
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new SettingsError(`Unknown ${name} key '${key}'.`);
  }
}

function merge(base, patch) {
  keys(patch, Object.keys(base), "settings");
  const out = clone(base);
  for (const [key, value] of Object.entries(patch)) {
    if (object(base[key]) && object(value)) {
      // Harness names are validated separately because the default override map is empty.
      out[key] = key === "harnesses" ? { ...base[key], ...value } : merge(base[key], value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

export function embeddingOrigin(endpoint) {
  const invalid = () => new SettingsError("embedding.endpoint must be a loopback HTTP(S) origin (localhost, 127.0.0.1 or [::1]), without credentials, a path, query or fragment.");
  if (typeof endpoint !== "string" || !/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?\/?$/i.test(endpoint) || /\s/.test(endpoint)) throw invalid();
  try { return new URL(endpoint).origin; } catch { throw invalid(); }
}

function validateDatabaseSettings(settings, name) {
  keys(settings, ["driver", "urlEnv", "urlFile"], name);
  const { driver, urlEnv, urlFile } = settings;
  if (!DATABASE_DRIVERS.includes(driver)) throw new SettingsError(`${name}.driver must be sqlite, postgres, mysql or mariadb.`);
  if (urlEnv !== null && (typeof urlEnv !== "string" || !/^[A-Z_][A-Z0-9_]*$/i.test(urlEnv))) throw new SettingsError(`${name}.urlEnv must be an environment variable name or null.`);
  if (urlFile !== null && (typeof urlFile !== "string" || !path.isAbsolute(urlFile) || urlFile.includes("\0") || urlFile.includes("://"))) throw new SettingsError(`${name}.urlFile must be an absolute local credential file path or null.`);
  if (urlEnv !== null && urlFile !== null) throw new SettingsError(`Choose one of ${name}.urlEnv or ${name}.urlFile.`);
}

export function validateSettings(settings) {
  keys(settings, ["version", "join", "review", "team", "guard", "weekly", "persona", "recall", "embedding", "wiki", "database"], "settings");
  if (settings.version !== 1) throw new SettingsError("settings.version must be 1.");
  keys(settings.join, ["default", "harnesses"], "join");
  keys(settings.join.harnesses, HARNESSES, "join.harnesses");
  if (!JOIN_MODES.includes(settings.join.default)) throw new SettingsError(`join.default must be one of ${JOIN_MODES.join(", ")}.`);
  for (const [harness, mode] of Object.entries(settings.join.harnesses)) {
    if (!JOIN_MODES.includes(mode)) throw new SettingsError(`join.harnesses.${harness} must be one of ${JOIN_MODES.join(", ")}.`);
  }
  keys(settings.review, ["thresholds", "repeatEvery", "staleShortTermDays", "hotReadCount"], "review");
  const { thresholds, repeatEvery, staleShortTermDays, hotReadCount } = settings.review;
  if (!Array.isArray(thresholds) || thresholds.length === 0 || thresholds.some((n) => !Number.isSafeInteger(n) || n < 1) || thresholds.some((n, i) => i > 0 && n <= thresholds[i - 1])) {
    throw new SettingsError("review.thresholds must be a strictly increasing list of positive safe integers.");
  }
  for (const [name, value] of Object.entries({ repeatEvery, staleShortTermDays, hotReadCount })) {
    if (!Number.isSafeInteger(value) || value < 1) throw new SettingsError(`review.${name} must be a positive safe integer.`);
  }
  keys(settings.guard, ["mode"], "guard");
  if (!GUARD_MODES.includes(settings.guard.mode)) throw new SettingsError(`guard.mode must be one of ${GUARD_MODES.join(", ")}.`);
  keys(settings.weekly, ["retentionMonths", "timeZone", "workdayStart"], "weekly");
  if (!Number.isInteger(settings.weekly.retentionMonths) || settings.weekly.retentionMonths < 1 || settings.weekly.retentionMonths > 6) throw new SettingsError("weekly.retentionMonths must be an integer from 1 to 6.");
  if (typeof settings.weekly.timeZone !== "string" || !settings.weekly.timeZone.trim()) throw new SettingsError("weekly.timeZone must be an IANA time zone.");
  try { new Intl.DateTimeFormat("en", { timeZone: settings.weekly.timeZone }); }
  catch { throw new SettingsError("weekly.timeZone must be an IANA time zone."); }
  if (typeof settings.weekly.workdayStart !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(settings.weekly.workdayStart)) throw new SettingsError("weekly.workdayStart must be HH:mm.");
  keys(settings.persona, ["enabled", "minObservations", "maxContextChars"], "persona");
  if (typeof settings.persona.enabled !== "boolean") throw new SettingsError("persona.enabled must be boolean.");
  if (!Number.isInteger(settings.persona.minObservations) || settings.persona.minObservations < 2 || settings.persona.minObservations > 100) throw new SettingsError("persona.minObservations must be an integer from 2 to 100.");
  if (!Number.isInteger(settings.persona.maxContextChars) || settings.persona.maxContextChars < 200 || settings.persona.maxContextChars > 4000) throw new SettingsError("persona.maxContextChars must be an integer from 200 to 4000.");
  keys(settings.recall, ["auto", "limit", "maxChars"], "recall");
  if (typeof settings.recall.auto !== "boolean") throw new SettingsError("recall.auto must be boolean.");
  if (!Number.isInteger(settings.recall.limit) || settings.recall.limit < 1 || settings.recall.limit > 20) throw new SettingsError("recall.limit must be an integer from 1 to 20.");
  if (!Number.isInteger(settings.recall.maxChars) || settings.recall.maxChars < 200 || settings.recall.maxChars > 8000) throw new SettingsError("recall.maxChars must be an integer from 200 to 8000.");
  keys(settings.embedding, ["provider", "endpoint", "model", "timeoutMs", "backfillPerCall"], "embedding");
  const { provider, endpoint, model, timeoutMs, backfillPerCall } = settings.embedding;
  if (!EMBEDDING_PROVIDERS.includes(provider)) throw new SettingsError(`embedding.provider must be one of ${EMBEDDING_PROVIDERS.join(", ")}.`);
  if (endpoint !== null) embeddingOrigin(endpoint);
  if (model !== null && (typeof model !== "string" || !model.trim())) throw new SettingsError("embedding.model must be a nonempty string or null.");
  if (model !== null && findSecretLabel(model)) throw new SettingsError("embedding.model must be a local model name, not a credential.");
  if (provider === "http" && (endpoint === null || model === null)) throw new SettingsError("embedding.endpoint and embedding.model are required for the http provider.");
  if (!Number.isInteger(timeoutMs) || timeoutMs < 200 || timeoutMs > 30_000) throw new SettingsError("embedding.timeoutMs must be an integer from 200 to 30000.");
  if (!Number.isInteger(backfillPerCall) || backfillPerCall < 1 || backfillPerCall > 500) throw new SettingsError("embedding.backfillPerCall must be an integer from 1 to 500.");
  keys(settings.wiki, ["staleDays", "largeBytes", "roots"], "wiki");
  if (!Number.isInteger(settings.wiki.staleDays) || settings.wiki.staleDays < 1 || settings.wiki.staleDays > 3650) throw new SettingsError("wiki.staleDays must be an integer from 1 to 3650.");
  if (!Number.isInteger(settings.wiki.largeBytes) || settings.wiki.largeBytes < 1000 || settings.wiki.largeBytes > 1_000_000) throw new SettingsError("wiki.largeBytes must be an integer from 1000 to 1000000.");
  if (!Array.isArray(settings.wiki.roots) || settings.wiki.roots.length > 20 || settings.wiki.roots.some((root) => typeof root !== "string" || !WIKI_ROOT.test(root))) {
    throw new SettingsError("wiki.roots must be at most 20 vault-relative folders under projects/ or shared/knowledge/, such as projects/*/specs; '*' stands for one project id.");
  }
  validateDatabaseSettings(settings.database, "database");
  keys(settings.team, ["enabled", "backend", "path", "url", "tokenEnv", "teamId", "allowWrite", "database"], "team");
  const team = settings.team;
  validateDatabaseSettings(team.database, "team.database");
  if (typeof team.enabled !== "boolean" || typeof team.allowWrite !== "boolean") throw new SettingsError("team.enabled and team.allowWrite must be booleans.");
  if (!TEAM_BACKENDS.includes(team.backend)) throw new SettingsError(`team.backend must be one of ${TEAM_BACKENDS.join(", ")}.`);
  if (team.path !== null && (typeof team.path !== "string" || !path.isAbsolute(team.path) || team.path.includes("\0"))) throw new SettingsError("team.path must be an absolute local SQLite file path or null.");
  if (team.tokenEnv !== null && (typeof team.tokenEnv !== "string" || !/^[A-Z_][A-Z0-9_]*$/i.test(team.tokenEnv))) throw new SettingsError("team.tokenEnv must be an environment variable name or null.");
  if (typeof team.teamId !== "string" || !/^[a-z0-9][a-z0-9-]{0,60}$/.test(team.teamId)) throw new SettingsError("team.teamId must be kebab-case.");
  if (team.url !== null) {
    if (typeof team.url !== "string") throw new SettingsError("team.url must be an HTTP(S) URL or null.");
    let url;
    try { url = new URL(team.url); } catch { throw new SettingsError("team.url must be an HTTP(S) URL or null."); }
    if (!["http:", "https:"].includes(url.protocol)) throw new SettingsError("team.url must use HTTP(S).");
    if (url.username || url.password || url.search || url.hash) throw new SettingsError("team.url must not contain credentials, query parameters, or fragments; use team.tokenEnv.");
    if (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) throw new SettingsError("team.url must use HTTPS except on localhost.");
  }
  if (team.enabled && team.backend === "file" && team.path === null) throw new SettingsError("team.path is required for the file backend (same-host local filesystem only).");
  if (team.enabled && team.backend === "http" && team.url === null) throw new SettingsError("team.url is required for the HTTP backend.");
  if (team.enabled && team.backend === "sql" && team.database.driver === "sqlite") throw new SettingsError("Team SQL requires a server driver, not sqlite.");
  return settings;
}

// SQLite and settings share this path policy. No user-controlled symlink component,
// hard-linked leaf, or writable-by-others directory may redirect private storage.
export function storageFilePath(file, { createParent = false, tightenParent = true } = {}) {
  if (typeof file !== "string" || !path.isAbsolute(file) || file.includes("\0")) throw new SettingsError("Storage requires an absolute local file path.");
  const absolute = path.resolve(file);
  const parts = path.dirname(absolute).split(path.sep).filter(Boolean);
  let current = path.parse(absolute).root;
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    let stat;
    try { stat = fs.lstatSync(current); } catch (error) {
      if (error.code !== "ENOENT" || !createParent) throw error;
      try { fs.mkdirSync(current, { mode: 0o700 }); } catch (mkdirError) { if (mkdirError.code !== "EEXIST") throw mkdirError; }
      stat = fs.lstatSync(current);
    }
    // macOS exposes these OS-owned aliases even in its native temporary directory.
    if (process.platform === "darwin" && ["/var", "/tmp"].includes(current) && stat.isSymbolicLink() && stat.uid === 0) {
      current = fs.realpathSync(current);
      stat = fs.lstatSync(current);
    }
    // Older access logging created this tool-owned directory using the caller's umask.
    // Tighten only the owned, real storage leaf; never change permissions on vault/user ancestors.
    if (tightenParent && index === parts.length - 1 && part === ".agent-vault" && stat.isDirectory() && !stat.isSymbolicLink()
      && process.getuid && stat.uid === process.getuid() && (stat.mode & 0o077)) {
      fs.chmodSync(current, 0o700);
      stat = fs.lstatSync(current);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink() || ((stat.mode & 0o022) && !(stat.mode & 0o1000)) || (process.getuid && stat.uid !== 0 && stat.uid !== process.getuid())) throw new SettingsError("Storage parent must be an owner-controlled real directory not writable by other users.");
  }
  const target = path.join(current, path.basename(absolute));
  try {
    const stat = fs.lstatSync(target);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid())) throw new SettingsError("Storage file must be a user-owned regular file without links.");
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  return target;
}

export function loadSettings(vault) {
  let stored = {};
  try {
    const target = storageFilePath(settingsFile(path.resolve(vault)));
    const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65_536 || (process.getuid && stat.uid !== process.getuid())) throw new SettingsError("Settings must be a user-owned regular JSON file smaller than 64 KiB.");
      stored = JSON.parse(fs.readFileSync(fd, "utf8"));
    } finally { fs.closeSync(fd); }
  } catch (error) {
    if (error.code !== "ENOENT") {
      if (error instanceof SettingsError) throw error;
      throw new SettingsError("Settings could not be read as valid JSON.");
    }
  }
  return validateSettings(merge(DEFAULT_SETTINGS, stored));
}

// A DSN is transient process input. Never include it, or a parser/driver error, in diagnostics.
function databaseConfig(defaults, prefix, env) {
  const driver = env[`${prefix}_DRIVER`] ?? defaults.driver;
  if (!DATABASE_DRIVERS.includes(driver)) throw new SettingsError(`${prefix}_DRIVER must be sqlite, postgres, mysql or mariadb.`);
  if (driver === "sqlite") return { driver };
  const direct = env[`${prefix}_URL`];
  const fileOverride = env[`${prefix}_URL_FILE`];
  if (direct !== undefined && fileOverride !== undefined) throw new SettingsError(`Choose either ${prefix}_URL or ${prefix}_URL_FILE.`);
  const file = fileOverride ?? (direct === undefined ? defaults.urlFile : null);
  let value = direct ?? (file === null ? env[defaults.urlEnv ?? `${prefix}_URL`] : undefined);
  if (file !== null) {
    let fd;
    try {
      const target = storageFilePath(file, { tightenParent: false });
      fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) || stat.size > 16384
        || (process.getuid && stat.uid !== process.getuid())) throw new Error();
      value = fs.readFileSync(fd, "utf8").trim();
    } catch {
      throw new SettingsError("Database DSN file must be an owner-only, regular file no larger than 16 KiB.");
    } finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  let url;
  try { if (value && value === value.trim() && value.length <= 16384) url = new URL(value); } catch { /* Report the fixed error below. */ }
  const allowed = driver === "postgres" ? ["postgres:", "postgresql:"] : ["mysql:", "mariadb:"];
  if (!url || !allowed.includes(url.protocol) || !url.hostname || !url.username || !/^\/[^/]+$/.test(url.pathname) || url.hash) {
    throw new SettingsError("Configure a database URL for the selected driver with a host, user, and dedicated database name.");
  }
  return { driver: driver === "mariadb" ? "mysql" : driver, url: url.href };
}

export function loadDatabaseConfig(vault, env = process.env) {
  return databaseConfig(loadSettings(vault).database, "AGENT_VAULT_DB", env);
}

export function loadTeamDatabaseConfig(team, env = process.env) {
  if (!team.enabled || team.backend !== "sql") throw new SettingsError("Configure an explicit team SQL backend first.");
  const config = databaseConfig(team.database, "AGENT_VAULT_TEAM_DB", env);
  if (config.driver === "sqlite") throw new SettingsError("Team SQL requires a server driver, not sqlite.");
  return config;
}

export async function saveSettings(vault, patch) {
  // Reject invalid input before creating any directory; revalidate under the lock after concurrent updates.
  validateSettings(merge(loadSettings(vault), patch));
  const target = storageFilePath(settingsFile(path.resolve(vault)), { createParent: true });
  const lock = `${target}.lock`;
  let fd;
  const deadline = Date.now() + 5000;
  while (fd === undefined) {
    storageFilePath(lock);
    try { fd = fs.openSync(lock, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600); } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (Date.now() >= deadline) throw new SettingsError("Settings are locked by another writer. Remove a stale settings.json.lock only after confirming no writer is running.");
      await delay(20);
    }
  }
  const temp = `${target}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    const next = validateSettings(merge(loadSettings(vault), patch));
    storageFilePath(target);
    const output = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try { fs.writeFileSync(output, `${JSON.stringify(next, null, 2)}\n`); fs.fsyncSync(output); } finally { fs.closeSync(output); }
    fs.renameSync(temp, target);
    const directory = fs.openSync(path.dirname(target), fs.constants.O_RDONLY);
    try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
    return next;
  } finally {
    try { fs.rmSync(temp, { force: true }); } finally {
      try { fs.closeSync(fd); } finally { fs.unlinkSync(lock); }
    }
  }
}

// Join mode that applies to one harness: a per-harness override beats the vault default.
export function joinModeFor(settings, harness) {
  return (harness && settings.join.harnesses[harness]) || settings.join.default;
}

// Harness named by the caller or by AGENT_VAULT_HARNESS; unknown or missing values fall back to the vault default.
export function resolveHarness(explicit) {
  const value = explicit ?? process.env.AGENT_VAULT_HARNESS;
  return HARNESSES.includes(value) ? value : null;
}

// Settings summary that is safe to hand to an agent: no URL, path or token variable names.
export function publicSettings(settings, harness) {
  return {
    join: { mode: joinModeFor(settings, harness), harness: harness ?? null },
    review: settings.review,
    team: { enabled: settings.team.enabled, backend: settings.team.enabled ? settings.team.backend : null, teamId: settings.team.teamId, allowWrite: settings.team.allowWrite },
    guard: settings.guard,
    weekly: settings.weekly,
    persona: settings.persona,
    recall: settings.recall,
    embedding: { provider: settings.embedding.provider, model: settings.embedding.model, endpointConfigured: settings.embedding.endpoint !== null },
    wiki: settings.wiki,
    database: { driver: DATABASE_DRIVERS.includes(process.env.AGENT_VAULT_DB_DRIVER) ? process.env.AGENT_VAULT_DB_DRIVER : settings.database.driver },
  };
}
