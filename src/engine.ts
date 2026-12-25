// Pure decision engine: no disk, no clock, no environment. Every function returns new state.
import { createHash } from "node:crypto";
import type {
  Config,
  Decision,
  FileChange,
  FileRecord,
  PendingCall,
  RuleId,
  SessionState,
} from "./types.js";

const ALLOW: Decision = { action: "allow", rules: [], reason: "" };
/** Sent to Claude with every `ask`. Kept out of the reason: the permission prompt is only a few lines tall. */
export const EXPLAIN =
  "Before continuing, explain to the user in plain language (no jargon, 3 short bullets): (1) what changed, (2) why, (3) what could break.";
/** Unanswered calls are dropped after a day. A rejected prompt sends no event, so nothing else clears them. */
const PENDING_TTL_MS = 24 * 60 * 60_000;

interface Finding {
  rule: RuleId;
  evidence: string;
}

export function emptyState(now: number): SessionState {
  return {
    version: 1,
    startedAt: now,
    updatedAt: now,
    files: {},
    budget: {},
    failures: {},
    calls: {},
    stats: { repeats: 0, reviews: 0, approved: 0 },
  };
}

// --- Content -----------------------------------------------------------------

/** Claude Code edits files as LF text without a BOM, so compare them the same way. */
export function normalizeText(text: string): string {
  return text.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
}

export function hashContent(text: string): string {
  return createHash("sha256").update(normalizeText(text)).digest("hex").slice(0, 8);
}

/** Applies Edit/MultiEdit operations in memory. Returns null if any of them would not apply. */
export function applyEdits(content: string | null, edits: unknown): string | null {
  if (!Array.isArray(edits) || edits.length === 0) return null;
  let text = content === null ? null : normalizeText(content);
  for (const edit of edits as Array<Record<string, unknown> | null>) {
    const { old_string: before, new_string: after, replace_all: all } = edit ?? {};
    if (typeof before !== "string" || typeof after !== "string") return null;
    const from = normalizeText(before);
    const to = normalizeText(after);
    if (from === "") {
      // An empty old_string creates a file; it cannot target existing content.
      if (text) return null;
      text = to;
      continue;
    }
    if (text === null) return null;
    const parts = text.split(from);
    if (parts.length === 1 || (parts.length > 2 && all !== true)) return null;
    text = parts.join(to);
  }
  return text;
}

/** Hash of the file content a tool call would produce, or null if it cannot be known. */
export function proposedHash(
  toolName: string,
  input: Record<string, unknown>,
  current: string | null,
): string | null {
  if (toolName === "Write") return typeof input.content === "string" ? hashContent(input.content) : null;
  if (toolName !== "Edit" && toolName !== "MultiEdit") return null;
  const result = applyEdits(current, toolName === "Edit" ? [input] : input.edits);
  return result === null ? null : hashContent(result);
}

/** Identity of an operation: same tool, same file, same arguments. */
export function operationSignature(toolName: string, key: string, input: Record<string, unknown>): string {
  const args = Object.entries(input)
    .filter(([name]) => name !== "file_path" && name !== "notebook_path")
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return createHash("sha256").update(JSON.stringify([toolName, key, args])).digest("hex").slice(0, 16);
}

// --- Paths -------------------------------------------------------------------

/** Forward slashes everywhere; case-folded where the default filesystem ignores case. */
export function normalizePath(path: string, platform: NodeJS.Platform = process.platform): string {
  const slashed = platform === "win32" ? path.replaceAll("\\", "/") : path;
  return platform === "win32" || platform === "darwin" ? slashed.toLowerCase() : slashed;
}

/** True if `path` is one of `protectedPaths` or lies inside one of them. */
export function isProtected(path: string, protectedPaths: string[], platform?: NodeJS.Platform): boolean {
  const target = normalizePath(path, platform);
  return protectedPaths.some((entry) => {
    const guarded = normalizePath(entry, platform);
    return target === guarded || target.startsWith(`${guarded}/`);
  });
}

/** Small glob: `*` stays inside a segment, `**` crosses segments. Patterns match at any depth. */
export function isExcluded(key: string, patterns: string[], platform?: NodeJS.Platform): boolean {
  return patterns.some((pattern) => {
    const source = normalizePath(pattern, platform)
      .replace(/[.+^${}()|[\]\\?]/g, "\\$&")
      .replace(/\*+/g, (stars) => (stars.length > 1 ? ".*" : "[^/]*"));
    return new RegExp(`(^|/)${source}$`).test(key);
  });
}

// --- Rules -------------------------------------------------------------------

function duration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

const chain = (hashes: string[]): string => hashes.map((hash) => hash.slice(0, 6)).join(" → ");

function checkRepeatedState(file: FileRecord, change: FileChange, now: number): Finding | null {
  const hash = change.proposedHash;
  if (hash === null) return null;
  const rule = "repeated-file-state";
  const past = file.revisions;
  const last = past.at(-1);
  if (!last) return null;

  if (last.hash === hash) {
    // A → A → A. The baseline was not written by the agent, so it is not an attempt.
    let start = past.length;
    while (start > 0 && past[start - 1]!.hash === hash && past[start - 1]!.toolName !== "baseline") start--;
    const attempts = past.length - start + 1;
    if (attempts < 3) return null;
    const elapsed = duration(now - past[start]!.timestamp);
    return {
      rule,
      evidence: `${change.path}: same content written ${attempts} times in ${elapsed}\n${chain(Array<string>(attempts).fill(hash))}`,
    };
  }

  const steps = [...past, { hash, timestamp: now }].filter((step, i, all) => step.hash !== all[i - 1]?.hash);
  const states = steps.map((step) => step.hash);
  const end = states.length - 1;
  const first = states.indexOf(hash);
  if (first === end) return null; // never seen before: productive iteration

  // One return is a revert. A loop is a third visit, or two returns in a row (A → B → A → B).
  const previousFirst = states.indexOf(states[end - 1]!);
  const visits = states.filter((state) => state === hash).length;
  if (visits < 3 && previousFirst === end - 1) return null;

  const start = Math.min(first, previousFirst);
  return {
    rule,
    evidence: `${change.path}: cycling between earlier versions for ${duration(now - steps[start]!.timestamp)}\n${chain(states.slice(start))}`,
  };
}

function checkRewrites(file: FileRecord, change: FileChange, config: Config, now: number): Finding | null {
  const count = file.fullWrites.length + 1;
  if (change.toolName !== "Write" || count < config.maxFullRewrites) return null;
  const elapsed = duration(now - (file.fullWrites[0]?.timestamp ?? now));
  return {
    rule: "full-rewrite-thrash",
    evidence: `${change.path}: full rewrite number ${count} in ${elapsed} (limit ${config.maxFullRewrites} per ${config.thrashWindowMinutes}m)`,
  };
}

function checkFailures(state: SessionState, change: FileChange, config: Config, now: number): Finding | null {
  const failures = state.failures[change.signature] ?? [];
  if (failures.length + 1 < config.maxRepeatedFailures) return null;
  const elapsed = duration(now - (failures[0]?.timestamp ?? now));
  return {
    rule: "failed-tool-loop",
    evidence: `${change.path}: identical ${change.toolName} already failed ${failures.length} times in ${elapsed}`,
  };
}

function checkBudget(state: SessionState, change: FileChange, config: Config): Finding | null {
  const touched = Object.keys(state.budget);
  if (!change.countsTowardsBudget || change.key in state.budget || touched.length < config.maxUniqueFiles) return null;
  return {
    rule: "file-budget-exceeded",
    evidence: `${change.path}: unique file number ${touched.length + 1} since the last checkpoint (limit ${config.maxUniqueFiles})`,
  };
}

// --- Transitions -------------------------------------------------------------

function record(state: SessionState, change: FileChange, now: number): void {
  const file = (state.files[change.key] ??= { path: change.path, revisions: [], fullWrites: [] });
  const mark = { timestamp: now, toolUseId: change.toolUseId };
  if (change.proposedHash !== null) {
    file.revisions.push({ hash: change.proposedHash, toolName: change.toolName, ...mark });
  }
  if (change.toolName === "Write") file.fullWrites.push(mark);
  if (change.countsTowardsBudget) state.budget[change.key] ??= change.toolUseId;
}

/** Copies the state and drops everything that has left the sliding window. */
function advance(previous: SessionState, config: Config, now: number): SessionState {
  const state = structuredClone(previous);
  state.updatedAt = now;
  const since = now - config.thrashWindowMinutes * 60_000;
  const recent = (entry: { timestamp: number }): boolean => entry.timestamp >= since;
  for (const file of Object.values(state.files)) {
    file.revisions = file.revisions.filter(recent);
    file.fullWrites = file.fullWrites.filter(recent);
  }
  for (const [signature, marks] of Object.entries(state.failures)) {
    const kept = marks.filter(recent);
    if (kept.length > 0) state.failures[signature] = kept;
    else delete state.failures[signature];
  }
  for (const [id, call] of Object.entries(state.calls)) {
    if (now - call.timestamp > PENDING_TTL_MS) delete state.calls[id];
  }
  return state;
}

/** PreToolUse. `replayed` means this tool_use_id was already decided, e.g. by a second install. */
export function evaluate(
  previous: SessionState,
  change: FileChange,
  config: Config,
  now: number,
): { state: SessionState; decision: Decision; replayed: boolean } {
  const known = previous.calls[change.toolUseId];
  if (known) return { state: previous, decision: toDecision(known), replayed: true };

  const state = advance(previous, config, now);
  const file = (state.files[change.key] ??= { path: change.path, revisions: [], fullWrites: [] });
  if (file.revisions.length === 0 && change.currentHash !== null) {
    file.revisions.push({ hash: change.currentHash, timestamp: now, toolUseId: "", toolName: "baseline" });
  }
  if (file.revisions.some((revision) => revision.hash === change.proposedHash)) state.stats.repeats++;

  const findings = [
    checkRepeatedState(file, change, now),
    checkRewrites(file, change, config, now),
    checkFailures(state, change, config, now),
    checkBudget(state, change, config),
  ].filter((finding) => finding !== null);

  const call: PendingCall = {
    change,
    timestamp: now,
    rules: findings.map((finding) => finding.rule),
    reason: findings.map((finding) => `[vibebrake] ${finding.rule}\n${finding.evidence}`).join("\n\n"),
  };
  if (change.toolUseId) state.calls[change.toolUseId] = call;
  // A call under review is recorded only once PostToolUse proves that it was approved.
  if (findings.length === 0) record(state, change, now);
  else state.stats.reviews++;
  return { state, decision: toDecision(call), replayed: false };
}

function toDecision(call: PendingCall): Decision {
  return call.rules.length === 0 ? ALLOW : { action: "ask", rules: call.rules, reason: call.reason };
}

/** PostToolUse. A reviewed call that completed was approved, which makes it a checkpoint. */
export function complete(
  previous: SessionState,
  toolUseId: string,
  config: Config,
  now: number,
): { state: SessionState; approved: RuleId[] } {
  const call = previous.calls[toolUseId];
  if (!call) return { state: previous, approved: [] };
  const state = advance(previous, config, now);
  const { change, rules } = call;
  delete state.calls[toolUseId];
  delete state.failures[change.signature];
  if (rules.length > 0) {
    const file = state.files[change.key];
    if (file && rules.includes("repeated-file-state")) file.revisions = [];
    record(state, change, now);
    if (file && rules.includes("full-rewrite-thrash")) file.fullWrites = [];
    state.budget = {};
    state.stats.approved++;
  }
  return { state, approved: rules };
}

/** PostToolUseFailure. Undoes the attempt and counts the failure. Never resets a limit. */
export function fail(
  previous: SessionState,
  toolUseId: string,
  signature: string,
  interrupted: boolean,
  config: Config,
  now: number,
): SessionState {
  const state = advance(previous, config, now);
  const call = state.calls[toolUseId];
  delete state.calls[toolUseId];
  if (call && call.rules.length === 0) {
    const { key } = call.change;
    const other = (entry: { toolUseId: string }): boolean => entry.toolUseId !== toolUseId;
    const file = state.files[key];
    if (file) {
      file.revisions = file.revisions.filter(other);
      file.fullWrites = file.fullWrites.filter(other);
    }
    if (state.budget[key] === toolUseId) delete state.budget[key];
  }
  const marks = state.failures[signature] ?? [];
  const counted = toolUseId !== "" && marks.some((mark) => mark.toolUseId === toolUseId);
  if (!interrupted && !counted) {
    state.failures[signature] = [...marks, { timestamp: now, toolUseId }];
  }
  return state;
}
