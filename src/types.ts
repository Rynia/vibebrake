export const VERSION = "0.1.0";

export const WATCHED_TOOLS = ["Write", "Edit", "MultiEdit", "NotebookEdit"] as const;
export type WatchedTool = (typeof WATCHED_TOOLS)[number];

export type RuleId =
  | "protected-config"
  | "repeated-file-state"
  | "full-rewrite-thrash"
  | "failed-tool-loop"
  | "file-budget-exceeded";

/** The subset of Claude Code's hook stdin that vibebrake reads. */
export interface HookInput {
  session_id: string;
  cwd: string;
  hook_event_name: string;
  tool_name: string;
  tool_input: Record<string, unknown>;
  tool_use_id: string;
  /** PostToolUseFailure only. */
  error?: string;
  /** PostToolUseFailure only: the user aborted, so the call did not fail on its own. */
  is_interrupt?: boolean;
}

export interface HookOutput {
  hookSpecificOutput: {
    hookEventName: "PreToolUse";
    permissionDecision: "ask" | "deny";
    permissionDecisionReason: string;
    /** `ask` only. The reason is shown to the user; this is what reaches Claude. */
    additionalContext?: string;
  };
}

export interface Config {
  mode: "ask" | "observe";
  /** Sliding window shared by the state, rewrite and failure rules. */
  thrashWindowMinutes: number;
  maxFullRewrites: number;
  maxRepeatedFailures: number;
  maxUniqueFiles: number;
  /** Files that never count towards maxUniqueFiles. */
  exclude: string[];
}

export const DEFAULT_CONFIG: Readonly<Config> = {
  mode: "ask",
  thrashWindowMinutes: 10,
  maxFullRewrites: 3,
  maxRepeatedFailures: 3,
  maxUniqueFiles: 8,
  exclude: [
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lockb",
    "Cargo.lock",
    "poetry.lock",
    "dist/**",
    "build/**",
    ".next/**",
  ],
};

export interface FileRevision {
  hash: string;
  timestamp: number;
  toolUseId: string;
  /** "baseline" is the content found on disk before the first watched edit. */
  toolName: WatchedTool | "baseline";
}

export interface Mark {
  timestamp: number;
  toolUseId: string;
}

export interface FileRecord {
  path: string;
  revisions: FileRevision[];
  fullWrites: Mark[];
}

/** One proposed edit, reduced to what the engine needs. Never holds file content. */
export interface FileChange {
  toolUseId: string;
  toolName: WatchedTool;
  /** Normalized identity of the file. */
  key: string;
  /** Path as shown to the user. */
  path: string;
  /** Identity of the exact operation, used to recognise a repeated failure. */
  signature: string;
  /** Hash of the content on disk, or null if unreadable. */
  currentHash: string | null;
  /** Hash of the content the call would produce, or null if unknown. */
  proposedHash: string | null;
  /** False for files matched by Config.exclude. */
  countsTowardsBudget: boolean;
}

/** A PreToolUse call that has not reported back yet. It is a pending review if `rules` is not empty. */
export interface PendingCall {
  change: FileChange;
  timestamp: number;
  rules: RuleId[];
  reason: string;
}

export interface SessionState {
  version: 1;
  startedAt: number;
  updatedAt: number;
  files: Record<string, FileRecord>;
  /** File key → tool_use_id that first touched it since the last checkpoint. */
  budget: Record<string, string>;
  /** Operation signature → recent failures. */
  failures: Record<string, Mark[]>;
  calls: Record<string, PendingCall>;
  stats: { repeats: number; reviews: number; approved: number };
}

export interface Decision {
  action: "allow" | "ask" | "deny";
  rules: RuleId[];
  reason: string;
}
