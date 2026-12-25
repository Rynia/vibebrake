// init / uninstall / status. Edits only its own entries in Claude Code settings files.
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  canonicalPath,
  configPath,
  dataDir,
  ensureDataDir,
  latestSession,
  loadConfig,
  writeAtomic,
} from "./state.js";
import { DEFAULT_CONFIG, VERSION, WATCHED_TOOLS } from "./types.js";

export type Scope = "local" | "project" | "global";
const SCOPES: Scope[] = ["local", "project", "global"];

const EVENTS = { PreToolUse: "pre-tool", PostToolUse: "post-tool", PostToolUseFailure: "post-failure" } as const;
const MATCHER = WATCHED_TOOLS.join("|");
const OWN_COMMAND = /[\\/]\.vibebrake[\\/]bin[\\/]cli\.js" hook (pre-tool|post-tool|post-failure)$/;
const EXCLUDE_BLOCK = "# added by vibebrake\n.vibebrake/\n";

interface HookHandler {
  type?: string;
  command?: unknown;
  [key: string]: unknown;
}
interface HookGroup {
  matcher?: string;
  hooks?: HookHandler[];
  [key: string]: unknown;
}
interface Settings {
  hooks?: Record<string, HookGroup[]>;
  disableAllHooks?: boolean;
  [key: string]: unknown;
}

export function settingsPath(scope: Scope, root: string): string {
  if (scope === "global") return join(homedir(), ".claude", "settings.json");
  return join(root, ".claude", scope === "project" ? "settings.json" : "settings.local.json");
}

const scopeBase = (scope: Scope, root: string): string => (scope === "global" ? homedir() : root);
const runnerDir = (scope: Scope, root: string): string => join(dataDir(scopeBase(scope, root)), "bin");

// --- Settings file -----------------------------------------------------------

function readSettings(path: string): { settings: Settings; indent: string; newline: string } {
  if (!existsSync(path)) return { settings: {}, indent: "  ", newline: "\n" };
  const text = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
  let settings: unknown;
  try {
    settings = text.trim() === "" ? {} : JSON.parse(text);
  } catch {
    throw new Error(`${path} is not valid JSON. Fix it first; nothing was changed.`);
  }
  const hooks = (settings as Settings | null)?.hooks ?? {};
  const isPlainObject = (value: unknown): boolean =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  if (!isPlainObject(settings) || !isPlainObject(hooks) || !Object.values(hooks).every(Array.isArray)) {
    throw new Error(`${path} does not have the expected structure. Nothing was changed.`);
  }
  return {
    settings: settings as Settings,
    indent: /^[ \t]+/m.exec(text)?.[0] ?? "  ",
    newline: /\n$/.test(text) || text === "" ? "\n" : "",
  };
}

function writeSettings(path: string, settings: Settings, indent: string, newline: string): void {
  mkdirSync(dirname(path), { recursive: true });
  // Write through a symlink (dotfile managers) instead of replacing it.
  const target = existsSync(path) ? realpathSync(path) : path;
  writeAtomic(target, JSON.stringify(settings, null, indent) + newline);
}

const isOwn = (handler: HookHandler): boolean =>
  typeof handler?.command === "string" && OWN_COMMAND.test(handler.command);

const ownHandlers = (settings: Settings, event: string): HookHandler[] =>
  (settings.hooks?.[event] ?? []).flatMap((group) => group?.hooks ?? []).filter(isOwn);

/** Removes our handlers, then only those containers that this left empty. */
function removeOwnHooks(settings: Settings): number {
  let removed = 0;
  const { hooks } = settings;
  if (!hooks) return 0;
  for (const [event, groups] of Object.entries(hooks)) {
    const count = ownHandlers(settings, event).length;
    if (count === 0) continue;
    removed += count;
    const kept = groups.flatMap((group) => {
      if (!group?.hooks?.some(isOwn)) return [group];
      const others = group.hooks.filter((handler) => !isOwn(handler));
      return others.length > 0 ? [{ ...group, hooks: others }] : [];
    });
    if (kept.length > 0) hooks[event] = kept;
    else delete hooks[event];
  }
  if (removed > 0 && Object.keys(hooks).length === 0) delete settings.hooks;
  return removed;
}

function hookCommand(scope: Scope, root: string, kind: string): string {
  // settings.json is shared through git, so it must not contain one person's absolute path.
  const base = scope === "project" ? "${CLAUDE_PROJECT_DIR}" : scopeBase(scope, root).replaceAll("\\", "/");
  if (scope !== "project" && /["$`]/.test(base)) {
    throw new Error(`Cannot quote this path safely in a hook command: ${base}`);
  }
  return `node "${base}/.vibebrake/bin/cli.js" hook ${kind}`;
}

type Integrity = "absent" | "ok" | "damaged";

function integrity(scope: Scope, root: string, settings: Settings): Integrity {
  const events = Object.entries(EVENTS);
  if (events.every(([event]) => ownHandlers(settings, event).length === 0)) return "absent";
  const intact = events.every(([event, kind]) => {
    const groups = (settings.hooks?.[event] ?? []).filter((group) => group?.hooks?.some(isOwn));
    const [handler, ...extra] = ownHandlers(settings, event);
    return (
      extra.length === 0 && groups[0]?.matcher === MATCHER && handler?.command === hookCommand(scope, root, kind)
    );
  });
  return intact && existsSync(join(runnerDir(scope, root), "cli.js")) ? "ok" : "damaged";
}

// --- Runner and git ----------------------------------------------------------

/** Copies this build next to the data, so hooks survive an npx cache purge and never start npx. */
function installRunner(target: string): void {
  const source = dirname(fileURLToPath(import.meta.url));
  mkdirSync(target, { recursive: true });
  if (canonicalPath(source) === canonicalPath(target)) return;
  for (const name of readdirSync(source)) {
    if (name.endsWith(".js")) copyFileSync(join(source, name), join(target, name));
  }
  writeFileSync(join(target, "package.json"), `${JSON.stringify({ type: "module", version: VERSION })}\n`);
}

/** Path of .git/info/exclude, or null outside a repository. Handles worktrees and submodules. */
function gitExcludePath(root: string): string | null {
  try {
    const output = execFileSync("git", ["rev-parse", "--git-path", "info/exclude"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return resolve(root, output.trim());
  } catch {
    return null;
  }
}

function addGitExclude(root: string): boolean {
  const path = gitExcludePath(root);
  if (!path) return false;
  const text = existsSync(path) ? readFileSync(path, "utf8") : "";
  if (/^\/?\.vibebrake\/?\r?$/m.test(text)) return true;
  mkdirSync(dirname(path), { recursive: true });
  writeAtomic(path, text + (text === "" || text.endsWith("\n") ? "" : "\n") + EXCLUDE_BLOCK);
  return true;
}

function removeGitExclude(root: string): void {
  const path = gitExcludePath(root);
  if (!path || !existsSync(path)) return;
  const text = readFileSync(path, "utf8");
  if (text.includes(EXCLUDE_BLOCK)) writeAtomic(path, text.replace(EXCLUDE_BLOCK, ""));
}

// --- Commands ----------------------------------------------------------------

export function init(root: string, scope: Scope, observe: boolean): string {
  const path = settingsPath(scope, root);
  // Validate everything that can be refused before the first write.
  const { settings, indent, newline } = readSettings(path);
  const commands = Object.entries(EVENTS).map(([event, kind]) => [event, hookCommand(scope, root, kind)] as const);
  const base = scopeBase(scope, root);
  const config = configPath(base);
  const stored = existsSync(config) ? readConfigObject(config) : null;

  ensureDataDir(base);
  installRunner(runnerDir(scope, root));
  if (!stored || (observe && stored.mode !== "observe")) {
    const mode = observe ? "observe" : "ask";
    writeAtomic(config, `${JSON.stringify(stored ? { ...stored, mode } : { ...DEFAULT_CONFIG, mode }, null, 2)}\n`);
  }

  const already = integrity(scope, root, settings) === "ok";
  if (!already) {
    removeOwnHooks(settings);
    const hooks = (settings.hooks ??= {});
    for (const [event, command] of commands) {
      (hooks[event] ??= []).push({ matcher: MATCHER, hooks: [{ type: "command", command, timeout: 10 }] });
    }
    writeSettings(path, settings, indent, newline);
  }
  const excluded = scope !== "global" && addGitExclude(root);

  return [
    already ? `vibebrake is already installed in ${path}` : `vibebrake installed in ${path}`,
    `  mode     ${loadConfig(root).config.mode}  (change it in ${config})`,
    ...(excluded ? ["  git      .vibebrake/ is ignored through .git/info/exclude"] : []),
    "Restart running Claude Code sessions if they do not pick up the hooks.",
  ].join("\n");
}

function readConfigObject(path: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
    if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // Reported below.
  }
  throw new Error(`${path} is not a valid JSON object. Fix or delete it first; nothing was changed.`);
}

export function uninstall(root: string, scope: Scope, keepData: boolean): string {
  const path = settingsPath(scope, root);
  const { settings, indent, newline } = readSettings(path);
  const removed = removeOwnHooks(settings);
  if (removed > 0) {
    if (Object.keys(settings).length > 0) {
      writeSettings(path, settings, indent, newline);
    } else {
      rmSync(path);
      if (readdirSync(dirname(path)).length === 0) rmdirSync(dirname(path));
    }
  }
  const lines = [removed > 0 ? `Removed ${removed} hooks from ${path}` : `No vibebrake hooks in ${path}`];

  // Another install may still run from these folders.
  const remaining = SCOPES.filter((other) => {
    try {
      return integrity(other, root, readSettings(settingsPath(other, root)).settings) !== "absent";
    } catch {
      return true; // unreadable settings: assume it is in use
    }
  });
  for (const other of remaining) lines.push(`Still installed: ${settingsPath(other, root)} (--${other})`);

  const inUse = new Set(remaining.map((other) => scopeBase(other, root)));
  if (!inUse.has(root)) removeGitExclude(root);
  for (const base of new Set([root, scopeBase(scope, root)])) {
    if (inUse.has(base) || !existsSync(dataDir(base))) continue;
    const target = keepData ? join(dataDir(base), "bin") : dataDir(base);
    rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    lines.push(keepData ? `Kept data in ${dataDir(base)}` : `Deleted ${dataDir(base)}`);
  }
  return lines.join("\n");
}

export function status(root: string): string {
  const lines = [`vibebrake ${VERSION}`, "", "Hooks"];
  for (const scope of SCOPES) {
    const path = settingsPath(scope, root);
    let label: string;
    try {
      const { settings } = readSettings(path);
      const found = integrity(scope, root, settings);
      const count = Object.keys(EVENTS).filter((event) => ownHandlers(settings, event).length > 0).length;
      label = { absent: "not installed", ok: "ok, 3/3 hooks", damaged: `DAMAGED, ${count}/3 hooks; run init again` }[found];
      if (settings.disableAllHooks === true) label += " (disableAllHooks is on: nothing runs)";
    } catch (error) {
      label = error instanceof Error ? error.message : String(error);
    }
    lines.push(`  ${scope.padEnd(8)} ${label}`, `           ${path}`);
  }

  const { config, problems } = loadConfig(root);
  lines.push(
    "",
    `Mode       ${config.mode}${config.mode === "observe" ? " (logs only, never asks)" : ""}`,
    `Window     ${config.thrashWindowMinutes} min`,
    `Limits     ask at full rewrite ${config.maxFullRewrites}, attempt ${config.maxRepeatedFailures} of a failing call, unique file ${config.maxUniqueFiles + 1}`,
    ...problems.map((problem) => `Config     ${problem} (default used)`),
    "",
  );

  const latest = latestSession(root);
  if (!latest) return [...lines, "Session    none recorded yet"].join("\n");
  const { id, state } = latest;
  const { repeats, reviews, approved } = state.stats;
  return [
    ...lines,
    `Session    ${id}, last active ${new Date(state.updatedAt).toLocaleString()}`,
    `  files    ${Object.keys(state.files).length} touched, ${Object.keys(state.budget).length}/${config.maxUniqueFiles} since the last checkpoint`,
    `  repeats  ${repeats} returns to earlier content`,
    `  reviews  ${reviews} ${config.mode === "observe" ? "would have been requested" : `requested, ${approved} approved`}`,
  ].join("\n");
}
