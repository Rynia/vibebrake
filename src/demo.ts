// Offline demo: a scripted edit sequence on a simulated clock, judged by the real engine.
import { applyEdits, complete, emptyState, evaluate, hashContent, operationSignature } from "./engine.js";
import { DEFAULT_CONFIG, type Decision, type FileChange } from "./types.js";

const FILE = "src/auth.ts";
const A = "export const verify = (token: string) => jwt.verify(token, KEY);\n";
const B = "export const verify = async (token: string) => jwtVerify(token, KEY);\n";
const STEPS = [
  { at: 0, label: "Write", next: A, note: "use jsonwebtoken" },
  { at: 48, label: "Edit", next: B, note: "switch to jose" },
  { at: 131, label: "Edit", next: A, note: "tests fail, switch back" },
  { at: 197, label: "Edit", next: B, note: "types fail, switch again" },
] as const;

export function runDemo(color: boolean): string {
  const paint = (code: number) => (text: string) => (color ? `\u001b[${code}m${text}\u001b[0m` : text);
  const [bold, dim, green, yellow] = [paint(1), paint(2), paint(32), paint(33)];
  const lines = [bold("vibebrake demo"), dim(`real engine, simulated clock, no files touched`), ""];

  let state = emptyState(0);
  let content: string | null = null;
  let decision: Decision | undefined;
  STEPS.forEach(({ at, label, next, note }, index) => {
    const now = at * 1000;
    const input = label === "Write" ? { content: next } : { old_string: content, new_string: next };
    const result = label === "Write" ? next : applyEdits(content, [input]);
    const change: FileChange = {
      toolUseId: `demo-${index + 1}`,
      toolName: label,
      key: FILE,
      path: FILE,
      signature: operationSignature(label, FILE, input),
      currentHash: content === null ? null : hashContent(content),
      proposedHash: result === null ? null : hashContent(result),
      countsTowardsBudget: true,
    };
    const outcome = evaluate(state, change, DEFAULT_CONFIG, now);
    ({ state, decision } = outcome);
    const verdict = decision.action === "allow" ? green("pass") : yellow(bold("ask "));
    const clock = `${Math.floor(at / 60)}:${String(at % 60).padStart(2, "0")}`;
    lines.push(
      `  ${dim(clock)}  ${label.padEnd(5)} ${FILE}  ${change.proposedHash?.slice(0, 6)}  ${verdict}  ${dim(note)}`,
    );
    if (decision.action === "allow") {
      state = complete(state, change.toolUseId, DEFAULT_CONFIG, now).state;
      content = result;
    }
  });

  const evidence = (decision?.reason ?? "").split("\n");
  const body = [`permissionDecision: "${decision?.action}"`, ...evidence];
  const width = Math.max(...body.map((line) => line.length));
  lines.push(
    "",
    yellow(`┌${"─".repeat(width + 2)}┐`),
    ...body.map((line) => `${yellow("│")} ${line.padEnd(width)} ${yellow("│")}`),
    yellow(`└${"─".repeat(width + 2)}┘`),
    "",
    "Claude Code shows this as a normal permission prompt. You decide.",
    "Claude is also asked to explain in plain words: what changed, why, what could break.",
  );
  return lines.join("\n");
}
