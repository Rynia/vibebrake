#!/usr/bin/env node
import type { HookKind } from "./hooks.js";
import { VERSION } from "./types.js";

const HELP = `vibebrake ${VERSION}
Catch the loop. Show the evidence. Let me decide.

Usage
  vibebrake init       [--project | --global] [--observe]
  vibebrake status
  vibebrake demo
  vibebrake uninstall  [--project | --global] [--keep-data]

Options
  --project     use .claude/settings.json instead of .claude/settings.local.json
  --global      use ~/.claude/settings.json
  --observe     log what would be asked, never interrupt
  --keep-data   keep config, sessions and events in .vibebrake/
  -h, --help
  -v, --version`;

const FLAGS: Record<string, string[]> = {
  init: ["project", "global", "observe"],
  uninstall: ["project", "global", "keep-data"],
  status: [],
  demo: [],
};

async function main(args: string[]): Promise<void> {
  // Hot path: runs on every watched tool call, so it loads nothing it does not need.
  if (args[0] === "hook") {
    const { runHook } = await import("./hooks.js");
    if (["pre-tool", "post-tool", "post-failure"].includes(args[1] ?? "")) runHook(args[1] as HookKind);
    return;
  }

  const { parseArgs } = await import("node:util");
  const boolean = { type: "boolean" } as const;
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      project: boolean,
      global: boolean,
      observe: boolean,
      "keep-data": boolean,
      help: { ...boolean, short: "h" },
      version: { ...boolean, short: "v" },
    },
  });
  if (values.version) return console.log(VERSION);
  if (values.help || args.length === 0) return console.log(HELP);

  const command = positionals[0] ?? "";
  const allowed = Object.hasOwn(FLAGS, command) ? FLAGS[command] : undefined;
  if (!allowed || positionals.length > 1) throw new Error(`Unknown command: ${positionals.join(" ")}. See --help.`);
  const wrong = Object.keys(values).find((flag) => !allowed.includes(flag));
  if (wrong) throw new Error(`--${wrong} does not apply to ${command}. See --help.`);
  if (values.project && values.global) throw new Error("Use either --project or --global, not both.");

  if (command === "demo") {
    const { runDemo } = await import("./demo.js");
    return console.log(runDemo(!process.env.NO_COLOR && (process.stdout.isTTY || Boolean(process.env.FORCE_COLOR))));
  }

  const { init, status, uninstall } = await import("./install.js");
  const root = process.cwd();
  const scope = values.global ? "global" : values.project ? "project" : "local";
  if (command === "init") console.log(init(root, scope, values.observe === true));
  else if (command === "uninstall") console.log(uninstall(root, scope, values["keep-data"] === true));
  else console.log(status(root));
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(`vibebrake: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
