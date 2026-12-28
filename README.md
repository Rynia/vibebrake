# vibebrake

[![npm version](https://img.shields.io/npm/v/vibebrake)](https://www.npmjs.com/package/vibebrake)
[![CI](https://github.com/Rynia/vibebrake/actions/workflows/ci.yml/badge.svg)](https://github.com/Rynia/vibebrake/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](./LICENSE)

**Keep the agent as a tool, not the driver.**
Claude Code hooks that catch `A → B → A → B` file-state loops and put a checkpoint on unattended edits.
Deterministic rules, native permission prompts. 0 dependencies, 0 AI, 0 API keys, 0 telemetry.

```text
$ npx vibebrake demo

vibebrake demo
real engine, simulated clock, no files touched

  0:00  Write src/auth.ts  cfc196  pass  use jsonwebtoken
  0:48  Edit  src/auth.ts  586865  pass  switch to jose
  2:11  Edit  src/auth.ts  cfc196  pass  tests fail, switch back
  3:17  Edit  src/auth.ts  586865  ask   types fail, switch again

┌──────────────────────────────────────────────────────────┐
│ permissionDecision: "ask"                                │
│ [vibebrake] repeated-file-state                          │
│ src/auth.ts: cycling between earlier versions for 3m 17s │
│ cfc196 → 586865 → cfc196 → 586865                        │
└──────────────────────────────────────────────────────────┘

Claude Code shows this as a normal permission prompt. You decide.
Claude is also asked to explain in plain words: what changed, why, what could break.
```

The prompt shows only the evidence. The request for an explanation goes to Claude separately, as the hook's `additionalContext`, and Claude answers in the chat. It is a request, not something vibebrake can enforce.

## Why this exists

In December 2026 OpenAI [halted an experimental internal model](https://www.rttnews.com/3724619/openai-halts-experimental-ai-model-after-agents-begin-pursuing-own-creative-work.aspx?type=corp) after its agents drifted into work nobody had assigned, with internet access they had not been cleared for. The lesson is an old one: the check has to sit outside the thing being checked. An agent in your terminal is a much smaller case, but it can still rewrite the same file back and forth for ten minutes while you are getting coffee. vibebrake is a small check outside the agent: *Catch the loop. Show the evidence. Let you decide.*

There is a quieter, sadder shift happening right now—especially among younger builders and everyone learning alongside these tools. Without noticing, we stop being the ones using the tool and start becoming the tool's approval button: clicking *yes* to code we never read, shipping changes we could not explain, slowly trading away the habit of thinking for speed.

Full disclosure: this tool itself was built with AI assistance. That is the point, not a contradiction. The goal is not to stop using AI—it is to stay awake while using it, keep it as a tool rather than letting it turn us into one, and catch small unattended loops before they become real damage.

## Quick start

Requires Node.js 20 or later.

```sh
npx vibebrake init        # install for you, in this project
npx vibebrake status      # hooks, limits, latest session
npx vibebrake demo        # offline simulation, touches nothing
npx vibebrake uninstall   # remove hooks and data
```

Run `init` in the folder where you start Claude Code.

Or paste directly into Claude Code:

```text
Run `npx vibebrake init` in this repository, verify the hooks with `npx vibebrake status`, and run `npx vibebrake demo` to show how rewrite loops are caught.
```

| Option | Command | Effect |
| --- | --- | --- |
| *(none)* | `init`, `uninstall` | `.claude/settings.local.json` |
| `--project` | `init`, `uninstall` | `.claude/settings.json`, shared through git. Each teammate runs `init --project` once to create the local runner. |
| `--global` | `init`, `uninstall` | `~/.claude/settings.json` |
| `--observe` | `init` | Log only, never ask |
| `--keep-data` | `uninstall` | Keep config, sessions and events |

`init` merges three hooks into your settings and leaves everything else alone. It copies its compiled files to `.vibebrake/bin/`, so hooks run `node` directly: no `npx` per call, and nothing breaks when the npx cache is cleared. After upgrading, run `init` again to refresh that copy. In a git repository, `.vibebrake/` is ignored through `.git/info/exclude`; your `.gitignore` is not touched.

## Rules

vibebrake watches `Write`, `Edit`, `MultiEdit` and `NotebookEdit`.

| Rule | Fires when | Decision |
| --- | --- | --- |
| `repeated-file-state` | A file keeps returning to earlier content (`A → B → A → B`), or the same content is written three times in a row | `ask` |
| `full-rewrite-thrash` | Third full `Write` of the same file within 10 minutes | `ask` |
| `failed-tool-loop` | Third attempt at an identical call that already failed twice within 10 minutes | `ask` |
| `file-budget-exceeded` | Ninth unique file since the last checkpoint | `ask` |
| `protected-config` | An edit to `.vibebrake/` or to Claude Code's `settings.json` / `settings.local.json` | `deny` |

- **States are compared by content.** `Edit` is applied in memory and the resulting file is hashed (SHA-256), so different edits that lead to the same file count as the same state. The content on disk before the first edit is the first state.
- **One revert is fine.** `A → B → A` and `A → B → C → D` never trigger `repeated-file-state`. The rules are independent, though: three full `Write` calls trigger `full-rewrite-thrash` whatever they contain.
- **Approval is a checkpoint.** If you approve a prompt and the call succeeds, that rule's counter and the file budget start over. A rejected or failed call resets nothing.
- **Lockfiles and build output** (`dist/**`, `build/**`, `.next/**`) do not count towards the budget.

### Configuration

`.vibebrake/config.json` holds the limits. Invalid values fall back to the defaults and are listed by `vibebrake status`.

```json
{
  "mode": "ask",
  "thrashWindowMinutes": 10,
  "maxFullRewrites": 3,
  "maxRepeatedFailures": 3,
  "maxUniqueFiles": 8,
  "exclude": ["package-lock.json", "dist/**"]
}
```

`thrashWindowMinutes` is the sliding window for the state, rewrite and failure rules.

### Calibrate first with observe mode

`npx vibebrake init --observe` never interrupts, not even for protected files. It writes what it would have done to `.vibebrake/events.ndjson`. Work normally for a few days, read the log, adjust the limits, then set `"mode": "ask"`.

The log and session files contain paths, hashes, rule names and timestamps. They never contain file content, and nothing leaves your machine.

## Honest scope & limitations

- **Not a security boundary.** This is a brake for honest mistakes. It does not sandbox anything, and an agent with a shell can work around it.
- **Only the four edit tools.** Files written through Bash, PowerShell or MCP tools are not seen in v0.1.
- **It fails open.** If vibebrake hits an internal error, the edit goes ahead and the error is logged.
- **Prompts need a person.** In non-interactive runs (`claude -p`), Claude Code turns an unanswered `ask` into a denial.
- **Attempts count.** An edit that you reject in Claude Code's own prompt still counts as an attempt, because Claude Code does not report rejections to hooks.
- **Some failures are invisible.** Claude Code does not run hooks for calls it rejects during input validation, so those cannot count towards `failed-tool-loop`.
- **Notebooks** count towards the file budget and the failure rule. Their content is not compared.
- **Every watched edit starts one Node.js process** before and one after the call. Most of that time is Node's own startup.

## Contributing

Bug reports, hook edge cases across Windows/macOS/Linux, and small zero-dependency PRs are welcome. Open an [issue](https://github.com/Rynia/vibebrake/issues), read [CONTRIBUTING.md](./CONTRIBUTING.md), or drop by `#vibebrake` on [Discord](https://ryniastudios.com.tr/discord/github).

## Development

```sh
npm install
npm run lint
npm test
```

MIT licensed.

---

*Craft over bloat. — [Rynia Studios](https://ryniastudios.com.tr) · [Discord](https://ryniastudios.com.tr/discord/github)*
