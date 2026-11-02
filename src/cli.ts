#!/usr/bin/env node
import { Command } from "commander";
import { NAME } from "./name.js";

interface CommandSpec {
  name: string;
  description: string;
  args?: string;
  options?: [string, string][];
  subcommands?: CommandSpec[];
}

const COMMANDS: CommandSpec[] = [
  { name: "give", args: "<item> [targets...]", description: "Give an item to agents in a scope" },
  { name: "only", args: "<item> [targets...]", description: "Give an item to only the named targets" },
  { name: "deny", args: "<item> [targets...]", description: "Deny an item for the named targets" },
  { name: "revoke", args: "<item> [targets...]", description: "Remove a rule for an item" },
  { name: "use-plugin", args: "<item> <plugin> [targets...]", description: "Prefer a plugin's copy of an item" },
  { name: "new", args: "<skill>", description: "Create a skill in the library" },
  { name: "adopt", args: "[path]", description: "Adopt a skill folder into the library" },
  { name: "retire", args: "<skill>", description: "Retire a skill and remove its managed links" },
  { name: "install", args: "<source>", description: "Install a skill from a source" },
  {
    name: "target",
    description: "Manage targets",
    subcommands: [
      { name: "add", args: "<name> [args...]", description: "Add a target" },
      { name: "edit", args: "<name> [args...]", description: "Edit a target" },
    ],
  },
  { name: "sync", description: "Pull, adopt, capture, render and push", options: [["--here", "Sync only the current repo"]] },
  { name: "status", description: "Check rendered config against the policy" },
  { name: "explain", args: "<item> [targets...]", description: "Explain why an item resolves the way it does" },
  { name: "matrix", description: "Show every item by agent and scope" },
  { name: "log", description: "Show recent events" },
  { name: "install-device", description: "Set up this device" },
];

function declare(parent: Command, spec: CommandSpec): void {
  const cmd = parent.command(spec.name).description(spec.description);
  if (spec.subcommands) {
    for (const sub of spec.subcommands) declare(cmd, sub);
    return;
  }
  if (spec.args) cmd.arguments(spec.args);
  cmd.option("--json", "Print the result as JSON").option("--yes", "Confirm a plan");
  for (const [flags, desc] of spec.options ?? []) cmd.option(flags, desc);
  cmd.allowExcessArguments().action(() => {
    process.stderr.write(`${NAME} ${spec.name}: not implemented yet\n`);
    process.exitCode = 2;
  });
}

const program = new Command(NAME).description("Declarative skills and MCP configuration for coding agents");
for (const spec of COMMANDS) declare(program, spec);
program.parse();
