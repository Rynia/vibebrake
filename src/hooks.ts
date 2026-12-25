// Translates Claude Code hook events into engine calls. Any internal problem fails open.
import { readFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import * as engine from "./engine.js";
import { canonicalPath, dataDir, loadConfig, logEvent, projectRoot, sessionHash, updateSession } from "./state.js";
import {
  WATCHED_TOOLS,
  type Config,
  type Decision,
  type FileChange,
  type HookInput,
  type HookOutput,
  type WatchedTool,
} from "./types.js";

export type HookKind = "pre-tool" | "post-tool" | "post-failure";

function parseInput(raw: string): HookInput | null {
  let input: Partial<HookInput> | null;
  try {
    input = JSON.parse(raw.replace(/^\uFEFF/, "")) as Partial<HookInput> | null;
  } catch {
    return null;
  }
  if (typeof input?.tool_input !== "object" || input.tool_input === null) return null;
  if (typeof input.session_id !== "string" || !WATCHED_TOOLS.includes(input.tool_name as WatchedTool)) return null;
  return { cwd: process.cwd(), tool_use_id: "", ...input } as HookInput;
}

function targetPath(input: HookInput): string | null {
  const path = input.tool_input.file_path ?? input.tool_input.notebook_path;
  if (typeof path !== "string" || path === "") return null;
  return canonicalPath(/^~[\\/]/.test(path) ? join(homedir(), path.slice(2)) : resolve(input.cwd, path));
}

function protectedPaths(root: string): string[] {
  return [root, homedir()].flatMap((base) =>
    [dataDir(base), join(base, ".claude", "settings.json"), join(base, ".claude", "settings.local.json")].map(
      canonicalPath,
    ),
  );
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function displayPath(root: string, target: string): string {
  const inside = relative(root, target);
  const path = inside.startsWith("..") || isAbsolute(inside) ? target : inside;
  return process.platform === "win32" ? path.replaceAll("\\", "/") : path;
}

function respond(decision: Decision, config: Config): string {
  if (decision.action === "allow" || config.mode === "observe") return "";
  const output: HookOutput = {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: decision.action,
      permissionDecisionReason: decision.reason,
      ...(decision.action === "ask" && { additionalContext: engine.EXPLAIN }),
    },
  };
  return JSON.stringify(output);
}

/** Handles one hook event and returns what belongs on stdout. */
export function handleHook(kind: HookKind, raw: string): string {
  const input = parseInput(raw);
  const target = input && targetPath(input);
  if (!input || !target) return "";

  const root = projectRoot(input.cwd);
  const { config, problems } = loadConfig(root);
  const path = displayPath(root, target);
  const key = engine.normalizePath(path);
  const toolName = input.tool_name as WatchedTool;
  const toolUseId = input.tool_use_id;
  const now = Date.now();
  const log = (event: Record<string, unknown>): void =>
    logEvent(root, { session: sessionHash(input.session_id), mode: config.mode, tool: toolName, file: path, ...event });

  try {
    if (kind === "pre-tool" && engine.isProtected(target, protectedPaths(root))) {
      const decision: Decision = {
        action: "deny",
        rules: ["protected-config"],
        reason: `[vibebrake] protected-config\n${path}: agents may not edit vibebrake data or Claude Code settings. Ask the user to change it.`,
      };
      log({ event: "deny", rules: decision.rules });
      return respond(decision, config);
    }

    const signature = engine.operationSignature(toolName, key, input.tool_input);

    if (kind === "post-tool") {
      const { approved } = updateSession(root, input.session_id, (state) =>
        engine.complete(state, toolUseId, config, now),
      );
      // In observe mode nobody was asked, so completion proves nothing worth logging.
      if (approved.length > 0 && config.mode === "ask") log({ event: "approved", rules: approved });
      return "";
    }

    if (kind === "post-failure") {
      updateSession(root, input.session_id, (state) => ({
        state: engine.fail(state, toolUseId, signature, input.is_interrupt === true, config, now),
      }));
      return "";
    }

    const current = readText(target);
    const change: FileChange = {
      toolUseId,
      toolName,
      key,
      path,
      signature,
      currentHash: current === null ? null : engine.hashContent(current),
      proposedHash: engine.proposedHash(toolName, input.tool_input, current),
      countsTowardsBudget: !engine.isExcluded(key, config.exclude),
    };
    const { decision, replayed } = updateSession(root, input.session_id, (state) =>
      engine.evaluate(state, change, config, now),
    );
    if (decision.action === "ask" && !replayed) {
      log({ event: "ask", rules: decision.rules, reason: decision.reason, ...(problems.length > 0 && { problems }) });
    }
    return respond(decision, config);
  } catch (error) {
    log({ event: "internal-error", message: error instanceof Error ? error.message : String(error) });
    return "";
  }
}

/** Entry point for `vibebrake hook <kind>`. Always exits 0. */
export function runHook(kind: HookKind): void {
  try {
    const output = handleHook(kind, readFileSync(0, "utf8"));
    // Creating process.stdout costs several milliseconds; most calls print nothing.
    if (output) writeSync(1, output);
  } catch {
    // Fail open: a broken brake must not stop the user's session.
  }
}
