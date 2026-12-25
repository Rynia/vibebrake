// Everything that touches .vibebrake/: config, per-session state, locking and the event log.
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { emptyState } from "./engine.js";
import { DEFAULT_CONFIG, type Config, type SessionState } from "./types.js";

const LOCK_TIMEOUT_MS = 3_000;
const LOCK_STALE_MS = 5_000;
/** What Windows reports while another process, or a virus scanner, holds a file. */
const BUSY = new Set(["EPERM", "EACCES", "EBUSY"]);

const errorCode = (error: unknown): string => (error as NodeJS.ErrnoException)?.code ?? "";

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export const dataDir = (root: string): string => join(root, ".vibebrake");
export const configPath = (root: string): string => join(dataDir(root), "config.json");

/** Resolves links, short names and `..`, even if the last segments do not exist yet. */
export function canonicalPath(path: string): string {
  const missing: string[] = [];
  let head = resolve(path);
  for (;;) {
    try {
      return join(realpathSync.native(head), ...missing);
    } catch {
      const parent = dirname(head);
      if (parent === head) return resolve(path);
      missing.unshift(basename(head));
      head = parent;
    }
  }
}

/** The session's project. `cwd` follows Claude's `cd`, so CLAUDE_PROJECT_DIR wins. */
export function projectRoot(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  if (env.CLAUDE_PROJECT_DIR) return canonicalPath(env.CLAUDE_PROJECT_DIR);
  const start = canonicalPath(cwd);
  const home = canonicalPath(homedir());
  for (let dir = start; dir !== home; dir = dirname(dir)) {
    if (existsSync(dataDir(dir))) return dir;
    if (dirname(dir) === dir) break;
  }
  return start;
}

export function ensureDataDir(root: string): string {
  const dir = dataDir(root);
  mkdirSync(join(dir, "sessions"), { recursive: true });
  // Keeps the folder out of git in projects that only see a --global install.
  const ignore = join(dir, ".gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, "*\n");
  return dir;
}

export function writeAtomic(path: string, text: string): void {
  const temp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  const mode = existsSync(path) ? statSync(path).mode : 0o666;
  try {
    writeFileSync(temp, text, { mode });
    for (let attempt = 1; ; attempt++) {
      try {
        renameSync(temp, path);
        return;
      } catch (error) {
        if (!BUSY.has(errorCode(error)) || attempt === 10) throw error;
        sleep(attempt * 5);
      }
    }
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

// --- Config ------------------------------------------------------------------

function readConfigFile(path: string): { values: Partial<Config>; problems: string[] } {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    return { values: {}, problems: errorCode(error) === "ENOENT" ? [] : [`${path}: not readable as JSON`] };
  }
  if (typeof raw !== "object" || raw === null) return { values: {}, problems: [`${path}: not a JSON object`] };

  const isLimit = (value: unknown): boolean => Number.isInteger(value) && (value as number) > 0;
  const valid: Record<keyof Config, (value: unknown) => boolean> = {
    mode: (value) => value === "ask" || value === "observe",
    thrashWindowMinutes: (value) => typeof value === "number" && value > 0,
    maxFullRewrites: isLimit,
    maxRepeatedFailures: isLimit,
    maxUniqueFiles: isLimit,
    exclude: (value) => Array.isArray(value) && value.every((item) => typeof item === "string"),
  };
  const values: Record<string, unknown> = {};
  const problems: string[] = [];
  for (const [name, value] of Object.entries(raw)) {
    if (!Object.hasOwn(valid, name)) problems.push(`${path}: unknown setting "${name}"`);
    else if (!valid[name as keyof Config](value)) problems.push(`${path}: invalid value for "${name}"`);
    else values[name] = value;
  }
  return { values: values as Partial<Config>, problems };
}

/** Defaults, then ~/.vibebrake/config.json, then the project's. Invalid entries fall back and are reported. */
export function loadConfig(root: string): { config: Config; problems: string[] } {
  const layers = [...new Set([configPath(homedir()), configPath(root)])].map(readConfigFile);
  return {
    config: Object.assign({}, DEFAULT_CONFIG, ...layers.map((layer) => layer.values)) as Config,
    problems: layers.flatMap((layer) => layer.problems),
  };
}

// --- Events ------------------------------------------------------------------

export function sessionHash(sessionId: string): string {
  return createHash("sha256").update(sessionId).digest("hex").slice(0, 12);
}

export function logEvent(root: string, event: Record<string, unknown>): void {
  const line = JSON.stringify({ time: new Date().toISOString(), ...event });
  appendFileSync(join(ensureDataDir(root), "events.ndjson"), `${line}\n`);
}

// --- Sessions ----------------------------------------------------------------

function isState(value: unknown): value is SessionState {
  const state = value as SessionState | null;
  const isObject = (part: unknown): boolean => typeof part === "object" && part !== null;
  return (
    isObject(state) &&
    state!.version === 1 &&
    [state!.files, state!.budget, state!.failures, state!.calls, state!.stats].every(isObject)
  );
}

function readState(root: string, path: string): SessionState {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return emptyState(Date.now());
    throw error;
  }
  try {
    const state: unknown = JSON.parse(text);
    if (isState(state)) return state;
  } catch {
    // Handled below, together with valid JSON of the wrong shape.
  }
  const quarantine = `${path}.corrupt.${Date.now()}`;
  renameSync(path, quarantine);
  logEvent(root, { event: "corrupt-state", movedTo: basename(quarantine) });
  return emptyState(Date.now());
}

function withLock<T>(path: string, run: () => T): T {
  const token = randomUUID();
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      writeFileSync(path, token, { flag: "wx" });
      break;
    } catch (error) {
      // Windows reports a lock that is being deleted as EPERM instead of EEXIST.
      if (errorCode(error) !== "EEXIST" && !BUSY.has(errorCode(error))) throw error;
    }
    try {
      if (Date.now() - statSync(path).mtimeMs > LOCK_STALE_MS) rmSync(path, { force: true });
    } catch {
      // The owner released it in the meantime.
    }
    if (Date.now() > deadline) throw new Error(`lock timeout: ${path}`);
    sleep(3 + Math.random() * 10);
  }
  try {
    return run();
  } finally {
    try {
      if (readFileSync(path, "utf8") === token) rmSync(path, { force: true, maxRetries: 5, retryDelay: 10 });
    } catch {
      // Left behind at worst; it turns stale and the next caller removes it.
    }
  }
}

/** Runs one read-modify-write on a session under its lock. */
export function updateSession<T extends { state: SessionState }>(
  root: string,
  sessionId: string,
  update: (state: SessionState) => T,
): T {
  const path = join(ensureDataDir(root), "sessions", `${sessionHash(sessionId)}.json`);
  return withLock(`${path}.lock`, () => {
    const before = readState(root, path);
    const result = update(before);
    if (result.state !== before) writeAtomic(path, JSON.stringify(result.state));
    return result;
  });
}

/** Most recently updated session, for `status`. */
export function latestSession(root: string): { id: string; state: SessionState } | null {
  const dir = join(dataDir(root), "sessions");
  if (!existsSync(dir)) return null;
  let latest: { id: string; state: SessionState } | null = null;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    try {
      const state: unknown = JSON.parse(readFileSync(join(dir, name), "utf8"));
      if (isState(state) && state.updatedAt > (latest?.state.updatedAt ?? 0)) {
        latest = { id: basename(name, ".json"), state };
      }
    } catch {
      // Damaged files are quarantined by the next hook call, not by a read-only command.
    }
  }
  return latest;
}
