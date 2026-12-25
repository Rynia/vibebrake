import assert from "node:assert/strict";
import { test } from "node:test";
import * as engine from "../src/engine.js";
import { DEFAULT_CONFIG, type Config, type Decision, type FileChange, type SessionState } from "../src/types.js";

const MINUTE = 60_000;

/** Drives the engine like Claude Code does: evaluate, then complete, fail, or silence after a rejection. */
class Session {
  state: SessionState = engine.emptyState(0);
  now = 0;
  private id = 0;
  constructor(private config: Config = { ...DEFAULT_CONFIG }) {}

  propose(change: Partial<FileChange>): { decision: Decision; change: FileChange } {
    this.now += 1000;
    const path = change.path ?? "src/a.ts";
    const full: FileChange = {
      toolUseId: `t${++this.id}`,
      toolName: "Edit",
      key: path,
      path,
      signature: `${path}:${change.proposedHash}`,
      currentHash: null,
      proposedHash: null,
      countsTowardsBudget: true,
      ...change,
    };
    const { state, decision } = engine.evaluate(this.state, full, this.config, this.now);
    this.state = state;
    return { decision, change: full };
  }
  complete(id: string): void {
    this.state = engine.complete(this.state, id, this.config, this.now).state;
  }
  fail(change: FileChange, interrupted = false): void {
    this.state = engine.fail(this.state, change.toolUseId, change.signature, interrupted, this.config, this.now);
  }
  /** Runs a sequence of file states, approving every prompt. Returns the rules that fired per step. */
  run(states: string, change: Partial<FileChange> = {}): string[] {
    return [...states].map((hash) => {
      const { decision, change: made } = this.propose({ proposedHash: hash, ...change });
      this.complete(made.toolUseId);
      return decision.rules.join("+") || "-";
    });
  }
}

const LOOP = "repeated-file-state";

test("state loop: productive iteration and a single revert pass", () => {
  assert.deepEqual(new Session().run("ABCD"), ["-", "-", "-", "-"]);
  assert.deepEqual(new Session().run("ABA"), ["-", "-", "-"]);
  assert.deepEqual(new Session().run("ABACDC"), ["-", "-", "-", "-", "-", "-"], "two unrelated reverts");
});

test("state loop: oscillation, longer cycles and third visits ask", () => {
  assert.deepEqual(new Session().run("ABAB"), ["-", "-", "-", LOOP]);
  assert.deepEqual(new Session().run("ABCAB"), ["-", "-", "-", "-", LOOP]);
  assert.deepEqual(new Session().run("ABACA"), ["-", "-", "-", "-", LOOP]);
  assert.deepEqual(new Session().run("AAA"), ["-", "-", LOOP]);
});

test("state loop: content on disk before the first edit is the first state", () => {
  const session = new Session();
  assert.deepEqual(session.run("BAB", { currentHash: "A" }), ["-", "-", LOOP]);
  // ...but it is not an attempt by the agent.
  assert.deepEqual(new Session().run("AAA", { currentHash: "A" }), ["-", "-", LOOP]);
});

test("state loop: evidence names file, chain and duration", () => {
  const session = new Session();
  session.run("ABA");
  const { decision } = session.propose({ proposedHash: "B" });
  assert.equal(decision.action, "ask");
  assert.match(decision.reason, /src\/a\.ts/);
  assert.match(decision.reason, /A → B → A → B/);
  assert.match(decision.reason, /for 3s/);
  assert.doesNotMatch(decision.reason, /Before continuing/);
});

test("state loop: window slides, files are independent, unknown hashes are ignored", () => {
  const session = new Session();
  session.run("ABA");
  session.now += 11 * MINUTE;
  assert.deepEqual(session.run("B"), ["-"]);

  const two = new Session();
  two.run("ABA");
  assert.deepEqual(two.run("B", { path: "src/b.ts" }), ["-"]);

  const unknown = new Session();
  for (let i = 0; i < 5; i++) assert.equal(unknown.propose({ signature: `s${i}` }).decision.action, "allow");
});

test("state loop: approval restarts the count, rejection does not", () => {
  const approved = new Session();
  assert.deepEqual(approved.run("ABABA"), ["-", "-", "-", LOOP, "-"]);

  const rejected = new Session();
  rejected.run("ABA");
  assert.equal(rejected.propose({ proposedHash: "B" }).decision.action, "ask");
  assert.equal(rejected.propose({ proposedHash: "B" }).decision.action, "ask");
});

test("rewrites: third full Write asks, edits do not count, approval resets", () => {
  const rule = "full-rewrite-thrash";
  assert.deepEqual(new Session().run("ABCDE", { toolName: "Write" }), ["-", "-", rule, "-", "-"]);
  const mixed = new Session();
  mixed.run("AB", { toolName: "Write" });
  assert.deepEqual(mixed.run("CDEF"), ["-", "-", "-", "-"]);
  assert.deepEqual(mixed.run("G", { toolName: "Write" }), [rule]);

  const slow = new Session();
  slow.run("AB", { toolName: "Write" });
  slow.now += 11 * MINUTE;
  assert.deepEqual(slow.run("C", { toolName: "Write" }), ["-"]);
});

test("failures: third identical attempt asks; success, interrupts and other input do not", () => {
  const session = new Session();
  const attempt = (signature = "same") => session.propose({ signature });
  session.fail(attempt().change);
  session.fail(attempt().change);
  assert.equal(attempt("different").decision.action, "allow");
  const third = attempt();
  assert.deepEqual(third.decision.rules, ["failed-tool-loop"]);
  session.fail(third.change); // approved, but failed again: still no reset
  const fourth = attempt();
  assert.equal(fourth.decision.action, "ask");
  session.complete(fourth.change.toolUseId);
  assert.equal(attempt().decision.action, "allow");

  const aborted = new Session();
  for (let i = 0; i < 4; i++) {
    const { decision, change } = aborted.propose({ signature: "x" });
    assert.equal(decision.action, "allow");
    aborted.fail(change, true);
  }
});

test("failures: a failed call leaves no trace in history, rewrites or budget", () => {
  const session = new Session();
  session.fail(session.propose({ proposedHash: "A", toolName: "Write" }).change);
  assert.deepEqual(session.state.files["src/a.ts"], { path: "src/a.ts", revisions: [], fullWrites: [] });
  assert.deepEqual(session.state.budget, {});
});

test("budget: ninth unique file asks; only an approved and completed call resets", () => {
  const session = new Session();
  const touch = (n: number | string) => session.propose({ path: `f${n}.ts`, proposedHash: `h${n}` });
  for (let n = 1; n <= 8; n++) {
    const { decision, change } = touch(n);
    assert.equal(decision.action, "allow");
    session.complete(change.toolUseId);
  }
  assert.equal(touch(8).decision.action, "allow", "a known file is free");
  assert.deepEqual(touch(9).decision.rules, ["file-budget-exceeded"]); // rejected: no further event
  const again = touch(9);
  assert.equal(again.decision.action, "ask");
  session.fail(again.change); // approved, but failed
  const last = touch(9);
  assert.equal(last.decision.action, "ask");
  session.complete(last.change.toolUseId); // approved and done
  for (let n = 10; n <= 17; n++) assert.equal(touch(n).decision.action, "allow");
  assert.equal(touch(18).decision.action, "ask");
});

test("budget: excluded files are free", () => {
  const session = new Session({ ...DEFAULT_CONFIG, maxUniqueFiles: 1 });
  session.run("A");
  assert.deepEqual(session.run("A", { path: "package-lock.json", countsTowardsBudget: false }), ["-"]);
});

test("the same tool_use_id is judged once", () => {
  const session = new Session();
  session.run("ABA");
  const { change, decision } = session.propose({ proposedHash: "B" });
  const second = engine.evaluate(session.state, change, DEFAULT_CONFIG, session.now);
  assert.equal(second.replayed, true);
  assert.deepEqual(second.decision, decision);
  assert.equal(second.state, session.state);
});

test("evaluate does not mutate its input", () => {
  const session = new Session();
  session.run("AB");
  const before = structuredClone(session.state);
  const previous = session.state;
  session.propose({ proposedHash: "C" });
  assert.deepEqual(previous, before);
});

test("applyEdits mirrors Edit semantics", () => {
  const edit = (old_string: string, new_string: string, replace_all?: boolean) => ({ old_string, new_string, replace_all });
  assert.equal(engine.applyEdits("a b", [edit("a", "$&$1")]), "$&$1 b");
  assert.equal(engine.applyEdits("a a", [edit("a", "b")]), null, "ambiguous");
  assert.equal(engine.applyEdits("a a", [edit("a", "b", true)]), "b b");
  assert.equal(engine.applyEdits("a", [edit("a", "b"), edit("b", "c")]), "c", "sequential");
  assert.equal(engine.applyEdits("a", [edit("x", "b")]), null, "not found");
  assert.equal(engine.applyEdits(null, [edit("x", "b")]), null, "unreadable");
  assert.equal(engine.applyEdits(null, [edit("", "new")]), "new", "create");
  assert.equal(engine.applyEdits("x\r\ny\r\n", [edit("x\ny", "z")]), "z\n", "CRLF");
  assert.equal(engine.applyEdits("a", [null]), null);
  assert.equal(engine.hashContent("a\r\nb"), engine.hashContent("a\nb"));
});

test("paths: exclusions, case folding and protected locations", () => {
  const excluded = (key: string) => engine.isExcluded(key, DEFAULT_CONFIG.exclude);
  for (const key of ["package-lock.json", "packages/x/yarn.lock", "dist/a/b.js", "packages/x/build/c.js", ".next/z"]) {
    assert.ok(excluded(key), key);
  }
  for (const key of ["src/dist.ts", "mydist/a.js", "my-package-lock.json", "xnext/z", "src/builder/a.ts"]) {
    assert.ok(!excluded(key), key);
  }
  assert.equal(engine.normalizePath("SRC\\Auth.ts", "win32"), "src/auth.ts");
  assert.equal(engine.normalizePath("SRC/Auth.ts", "linux"), "SRC/Auth.ts");
  assert.ok(engine.isProtected("C:\\P\\.VibeBrake\\config.json", ["C:\\p\\.vibebrake"], "win32"));
  assert.ok(!engine.isProtected("/p/.vibebrake-notes.md", ["/p/.vibebrake"], "linux"));
});
