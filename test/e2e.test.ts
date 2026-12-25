import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { VERSION, type SessionState } from "../src/types.js";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CLI = join(REPO, "dist", "cli.js");
const sandboxes: string[] = [];
after(() => sandboxes.forEach((dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 5 })));

type Input = Record<string, unknown>;

/** A throwaway project and home directory, driven only through the built CLI. */
class Project {
  readonly root: string;
  readonly home: string;
  private id = 0;
  constructor() {
    const base = mkdtempSync(join(tmpdir(), "vibebrake test-"));
    sandboxes.push(base);
    this.root = join(base, "project");
    this.home = join(base, "home");
    mkdirSync(this.root);
    mkdirSync(this.home);
  }
  get env(): NodeJS.ProcessEnv {
    const { NO_COLOR: _, FORCE_COLOR: __, ...env } = process.env;
    return { ...env, HOME: this.home, USERPROFILE: this.home, CLAUDE_PROJECT_DIR: this.root };
  }
  path = (name: string): string => join(this.root, name);
  read = (name: string): string => readFileSync(this.path(name), "utf8");
  write(name: string, text: string): void {
    mkdirSync(dirname(this.path(name)), { recursive: true });
    writeFileSync(this.path(name), text);
  }
  cli(...args: string[]): string {
    const result = spawnSync(process.execPath, [CLI, ...args], { cwd: this.root, env: this.env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  payload(tool: string, input: Input, id: string): string {
    return JSON.stringify({ session_id: "s1", cwd: this.root, tool_name: tool, tool_input: input, tool_use_id: id });
  }
  hook(kind: string, stdin: string): string {
    const options = { cwd: this.root, env: this.env, input: stdin, encoding: "utf8" } as const;
    const result = spawnSync(process.execPath, [CLI, "hook", kind], options);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    return result.stdout;
  }
  /** Sends PreToolUse. Returns the decision and a way to finish the call. */
  pre(tool: string, input: Input): { decision: string; reason: string; done: () => void; failed: () => void } {
    const stdin = this.payload(tool, input, `toolu_${++this.id}`);
    const stdout = this.hook("pre-tool", stdin);
    const output = stdout === "" ? null : JSON.parse(stdout).hookSpecificOutput;
    if (output) assert.equal(output.hookEventName, "PreToolUse");
    return {
      decision: output?.permissionDecision ?? "",
      reason: output?.permissionDecisionReason ?? "",
      done: () => assert.equal(this.hook("post-tool", stdin), ""),
      failed: () => assert.equal(this.hook("post-failure", stdin), ""),
    };
  }
  /** A full Write: asks, touches the disk, reports back. */
  writes(name: string, content: string): { decision: string; reason: string } {
    const call = this.pre("Write", { file_path: this.path(name), content });
    this.write(name, content);
    call.done();
    return call;
  }
  edits(name: string, from: string, to: string): { decision: string; reason: string } {
    const call = this.pre("Edit", { file_path: this.path(name), old_string: from, new_string: to });
    this.write(name, this.read(name).replace(from, to));
    call.done();
    return call;
  }
  get state(): SessionState {
    const dir = this.path(".vibebrake/sessions");
    const files = readdirSync(dir).filter((name) => name.endsWith(".json"));
    assert.equal(files.length, 1);
    return JSON.parse(readFileSync(join(dir, files[0]!), "utf8"));
  }
  get events(): Array<Record<string, unknown>> {
    return this.read(".vibebrake/events.ndjson").trim().split("\n").map((line) => JSON.parse(line));
  }
}

test("Edit: A → B → C → D passes with empty stdout", () => {
  const p = new Project();
  p.write("a.ts", "v = 0;\n");
  for (const [from, to] of [["0", "1"], ["1", "2"], ["2", "3"], ["3", "4"]]) {
    assert.equal(p.edits("a.ts", `v = ${from}`, `v = ${to}`).decision, "");
  }
});

test("Edit: one revert passes, A → B → A → B asks with hash evidence", () => {
  const p = new Project();
  assert.equal(p.writes("src/a.ts", "v = A;\r\n").decision, "");
  assert.equal(p.edits("src/a.ts", "A", "B").decision, "");
  assert.equal(p.edits("src/a.ts", "B", "A").decision, "", "single revert");
  const fourth = p.edits("src/a.ts", "A", "B");
  assert.equal(fourth.decision, "ask");
  assert.match(fourth.reason, /repeated-file-state\nsrc\/a\.ts: .* \d+s\n([0-9a-f]{6}) → ([0-9a-f]{6}) → \1 → \2$/);
});

test("MultiEdit: simulated in order and compared by resulting content", () => {
  const p = new Project();
  p.write("a.ts", "A A x");
  const multi = (from: string, to: string) => {
    const edits = [
      { old_string: from, new_string: to, replace_all: true },
      { old_string: `${to} ${to}`, new_string: `${to} ${to}` },
    ];
    const call = p.pre("MultiEdit", { file_path: p.path("a.ts"), edits });
    p.write("a.ts", `${to} ${to} x`);
    call.done();
    return call.decision;
  };
  assert.deepEqual([multi("A", "B"), multi("B", "A"), multi("A", "B")], ["", "", "ask"]);
});

test("Write: third rewrite asks, and A → B → A → B asks with hash evidence", () => {
  const p = new Project();
  assert.equal(p.writes("a.ts", "A").decision, "");
  assert.equal(p.writes("a.ts", "B").decision, "");
  const third = p.writes("a.ts", "A"); // approved
  assert.equal(third.decision, "ask");
  assert.match(third.reason, /full-rewrite-thrash/);
  assert.doesNotMatch(third.reason, /repeated-file-state/);
  const fourth = p.writes("a.ts", "B");
  assert.equal(fourth.decision, "ask");
  assert.match(fourth.reason, /repeated-file-state\n.*\n([0-9a-f]{6}) → ([0-9a-f]{6}) → \1 → \2$/);
});

test("ask output carries the instruction as additionalContext; deny does not", () => {
  const p = new Project();
  p.writes("a.ts", "A");
  p.writes("a.ts", "A");
  const output = (name: string) => {
    const stdin = p.payload("Write", { file_path: p.path(name), content: "A" }, name);
    return JSON.parse(p.hook("pre-tool", stdin)).hookSpecificOutput;
  };
  const ask = output("a.ts");
  assert.equal(ask.permissionDecision, "ask");
  assert.doesNotMatch(ask.permissionDecisionReason, /Before continuing/);
  assert.match(ask.additionalContext, /^Before continuing, .*\(3\) what could break\.$/);
  const deny = output(".vibebrake/config.json");
  assert.equal(deny.permissionDecision, "deny");
  assert.ok(!("additionalContext" in deny));
});

test("Write: A → A → A asks", () => {
  const p = new Project();
  assert.equal(p.writes("a.ts", "A").decision, "");
  assert.equal(p.writes("a.ts", "A").decision, "");
  const third = p.writes("a.ts", "A");
  assert.equal(third.decision, "ask");
  assert.match(third.reason, /repeated-file-state\n.*written 3 times/);
});

test("two failures, then the third identical attempt asks", () => {
  const p = new Project();
  p.write("a.ts", "x");
  const attempt = () => p.pre("Edit", { file_path: p.path("a.ts"), old_string: "missing", new_string: "y" });
  for (let i = 0; i < 2; i++) {
    const call = attempt();
    assert.equal(call.decision, "");
    call.failed();
  }
  const third = attempt();
  assert.equal(third.decision, "ask");
  assert.match(third.reason, /failed-tool-loop/);
});

test("ninth unique file asks; rejection keeps the limit, approval resets it", () => {
  const p = new Project();
  p.writes("package-lock.json", "{}");
  for (let n = 1; n <= 8; n++) assert.equal(p.writes(`f${n}.ts`, "x").decision, "");
  const ninth = () => p.pre("Write", { file_path: p.path("f9.ts"), content: "x" });
  assert.match(ninth().reason, /file-budget-exceeded/); // rejected: Claude Code sends nothing
  const retry = ninth();
  assert.equal(retry.decision, "ask");
  retry.done();
  assert.equal(p.writes("f10.ts", "x").decision, "");
  assert.deepEqual(p.events.map((event) => event.event), ["ask", "ask", "approved"]);
});

test("protected files are denied for every watched tool, whatever the spelling", () => {
  const p = new Project();
  mkdirSync(p.path("src"));
  const home = join(p.home, ".claude", "settings.json");
  const paths = [
    p.path(".claude/settings.local.json"),
    p.path(".claude/settings.json"),
    p.path(".vibebrake/config.json"),
    `${p.root}/src/../.vibebrake/sessions/x.json`,
    ".vibebrake/config.json",
    "~/.claude/settings.json",
    home,
  ];
  if (process.platform === "win32") paths.push(p.path(".CLAUDE\\Settings.Local.json").toUpperCase());
  for (const file_path of paths) assert.equal(p.pre("Write", { file_path, content: "{}" }).decision, "deny", file_path);
  assert.equal(p.pre("Edit", { file_path: home, old_string: "a", new_string: "b" }).decision, "deny");
  assert.equal(p.pre("MultiEdit", { file_path: home, edits: [] }).decision, "deny");
  assert.equal(p.pre("NotebookEdit", { notebook_path: home, new_source: "" }).decision, "deny");
  assert.equal(p.pre("Write", { file_path: p.path(".claude/notes.md"), content: "" }).decision, "");
});

test("observe mode never interrupts and logs what it would have done", () => {
  const p = new Project();
  p.cli("init", "--observe");
  for (let i = 0; i < 3; i++) assert.equal(p.writes("a.ts", "A").decision, "");
  assert.equal(p.pre("Write", { file_path: p.path(".vibebrake/config.json"), content: "" }).decision, "");
  assert.deepEqual(
    p.events.map(({ event, mode, rules }) => [event, mode, rules]),
    [
      ["ask", "observe", ["repeated-file-state", "full-rewrite-thrash"]],
      ["deny", "observe", ["protected-config"]],
    ],
  );
});

test("bad input fails open", () => {
  const p = new Project();
  const junk = ["", "not json", "null", "[]", "{}", '{"session_id":1}', p.payload("Bash", { command: "ls" }, "x")];
  junk.push(p.payload("Write", {}, "x"), p.payload("Edit", { file_path: p.path("none.ts") }, "x"));
  for (const stdin of junk) for (const kind of ["pre-tool", "post-tool", "post-failure"]) assert.equal(p.hook(kind, stdin), "");
});

test("corrupt state is set aside and noted", () => {
  const p = new Project();
  p.writes("a.ts", "A");
  const dir = p.path(".vibebrake/sessions");
  const [name] = readdirSync(dir);
  for (const damage of ['{"version":1,"fil', '{"version":1}']) {
    writeFileSync(join(dir, name!), damage);
    assert.equal(p.writes("a.ts", "B").decision, "");
    assert.equal(p.state.version, 1);
  }
  assert.equal(readdirSync(dir).filter((file) => file.includes(".corrupt.")).length, 2);
  assert.deepEqual(p.events.map((event) => event.event), ["corrupt-state", "corrupt-state"]);
});

test("invalid config values fall back to defaults and show in status", () => {
  const p = new Project();
  p.write(".vibebrake/config.json", '{"mode":"loud","maxUniqueFiles":1}');
  p.writes("a.ts", "x");
  assert.equal(p.writes("b.ts", "x").decision, "ask");
  assert.match(p.cli("status"), /invalid value for "mode"/);
});

test("parallel hook processes do not lose updates", async () => {
  const p = new Project();
  for (let round = 0; round < 3; round++) {
    const runs = Array.from({ length: 5 }, (_, i) => {
      const child = spawn(process.execPath, [CLI, "hook", "pre-tool"], { cwd: p.root, env: p.env });
      const id = `r${round}-${i}`;
      child.stdin.end(p.payload("Write", { file_path: p.path("shared.ts"), content: id }, id));
      return new Promise<number | null>((done) => child.on("close", done));
    });
    assert.deepEqual(await Promise.all(runs), [0, 0, 0, 0, 0]);
  }
  assert.equal(Object.keys(p.state.calls).length, 15);
  assert.deepEqual(readdirSync(p.path(".vibebrake/sessions")).filter((name) => !name.endsWith(".json")), []);
  assert.ok(p.events.every((event) => event.event === "ask"), "no internal errors");
});

const USER_SETTINGS = {
  permissions: { allow: ["Bash(ls)"] },
  hooks: {
    PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo vibebrake hook pre-tool" }] }],
    Stop: [{ hooks: [{ type: "command", command: "echo done" }] }],
  },
  model: "opus",
};

test("init is idempotent, keeps user hooks, and uninstall restores the exact file", () => {
  const p = new Project();
  spawnSync("git", ["init", "-q"], { cwd: p.root });
  const exclude = existsSync(p.path(".git/info/exclude")) ? p.read(".git/info/exclude") : "";
  const original = `${JSON.stringify(USER_SETTINGS, null, 4)}\n`;
  p.write(".claude/settings.local.json", original);

  p.cli("init");
  const first = p.read(".claude/settings.local.json");
  assert.match(p.cli("init"), /already installed/);
  assert.equal(p.read(".claude/settings.local.json"), first);
  assert.equal(first.match(/bin\/cli\.js/g)?.length, 3);
  assert.deepEqual(JSON.parse(first).hooks.PreToolUse[0], USER_SETTINGS.hooks.PreToolUse[0]);
  assert.equal(p.read(".git/info/exclude").match(/\.vibebrake\//g)?.length, 1);
  assert.match(p.cli("status"), /local {4}ok, 3\/3 hooks/);

  p.cli("uninstall");
  assert.equal(p.read(".claude/settings.local.json"), original);
  assert.equal(p.read(".git/info/exclude"), exclude);
  assert.deepEqual(readdirSync(p.root).sort(), [".claude", ".git"]);
});

test("installed commands run through a shell, without npx", () => {
  for (const flag of [[], ["--project"], ["--global"]]) {
    const p = new Project();
    p.cli("init", ...flag);
    const file = { "": p.path(".claude/settings.local.json"), "--project": p.path(".claude/settings.json") }[flag[0] ?? ""];
    const settings = JSON.parse(readFileSync(file ?? join(p.home, ".claude", "settings.json"), "utf8"));
    const command: string = settings.hooks.PreToolUse[0].hooks[0].command;
    assert.match(command, /^node "/);
    const input = p.payload("Write", { file_path: p.path(".vibebrake/config.json"), content: "" }, "x");
    const expanded = command.replace("${CLAUDE_PROJECT_DIR}", p.root); // done by Claude Code
    const result = spawnSync(expanded, { shell: true, cwd: p.root, env: p.env, input, encoding: "utf8" });
    assert.match(result.stdout, /"permissionDecision":"deny"/, result.stderr);

    p.cli("uninstall", ...flag);
    assert.deepEqual([readdirSync(p.root), readdirSync(p.home)], [[], []], `leftovers after ${flag}`);
  }
});

test("uninstall keeps later user changes, other installs and requested data", () => {
  const p = new Project();
  p.cli("init");
  p.cli("init", "--project");
  const settings = JSON.parse(p.read(".claude/settings.local.json"));
  settings.hooks.PreToolUse[0].hooks.push({ type: "command", command: "echo mine" });
  settings.env = { A: "1" };
  p.write(".claude/settings.local.json", JSON.stringify(settings));

  assert.match(p.cli("uninstall"), /Still installed: .*--project/);
  assert.deepEqual(JSON.parse(p.read(".claude/settings.local.json")), {
    hooks: { PreToolUse: [{ matcher: "Write|Edit|MultiEdit|NotebookEdit", hooks: [{ type: "command", command: "echo mine" }] }] },
    env: { A: "1" },
  });
  assert.match(p.cli("status"), /project {2}ok, 3\/3 hooks/);

  p.cli("uninstall", "--project", "--keep-data");
  assert.ok(existsSync(p.path(".vibebrake/config.json")));
  assert.ok(!existsSync(p.path(".vibebrake/bin")));
});

test("status reports a damaged install and init repairs it", () => {
  const p = new Project();
  p.cli("init");
  const settings = JSON.parse(p.read(".claude/settings.local.json"));
  delete settings.hooks.PostToolUse;
  p.write(".claude/settings.local.json", JSON.stringify(settings));
  assert.match(p.cli("status"), /DAMAGED, 2\/3 hooks/);
  p.cli("init");
  assert.match(p.cli("status"), /ok, 3\/3 hooks/);
});

test("init refuses settings it cannot parse and changes nothing", () => {
  const p = new Project();
  p.write(".claude/settings.local.json", "{ // comment\n}");
  const result = spawnSync(process.execPath, [CLI, "init"], { cwd: p.root, env: p.env, encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not valid JSON/);
  assert.equal(p.read(".claude/settings.local.json"), "{ // comment\n}");
  assert.deepEqual(readdirSync(p.root), [".claude"]);
});

test("demo ends in an ask and leaves no files; version matches package.json", () => {
  const p = new Project();
  const demo = p.cli("demo");
  assert.match(demo, /permissionDecision: "ask"/);
  assert.match(demo, /explain in plain words: what changed, why, what could break/);
  assert.match(demo, /([0-9a-f]{6}) → ([0-9a-f]{6}) → \1 → \2/);
  assert.ok(!demo.includes("\u001b"));
  assert.deepEqual(readdirSync(p.root), []);
  assert.equal(p.cli("--version").trim(), VERSION);
  assert.equal(JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")).version, VERSION);
});
