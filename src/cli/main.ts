#!/usr/bin/env node
/**
 * endf-cli: command-line interface to ENDF files (port of the endf-cli of
 * endf-parserpy). Run `endf-cli --help` for the commands.
 */
import * as fs from "node:fs";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { formatToleratedMismatches, type EndfToleratedMismatchWarning, type ToleratedMismatch } from "../utils/tolerated.js";
import { CliExit, CommandParser, formatUsage, type CliIo } from "./argparse.js";
import { COMMANDS } from "./commands.js";
import type { CliContext } from "./utils.js";

const PROG = "endf-cli";

function topUsage(): string {
  return formatUsage(PROG, ["[-h]"], [`{${COMMANDS.map((c) => c.name).join(",")}} ...`]);
}

function topHelp(): string {
  return [
    topUsage(),
    "",
    "Command-line interface to ENDF files",
    "",
    "positional arguments:",
    `  {${COMMANDS.map((c) => c.name).join(",")}}`,
    "",
    "options:",
    "  -h, --help            show this help message and exit",
  ].join("\n");
}

const defaultIo: CliIo = {
  stdout: (t) => process.stdout.write(t),
  stderr: (t) => process.stderr.write(t),
  readStdin: () => fs.readFileSync(0, "utf8"),
};

/**
 * Run endf-cli with the given arguments (without the program name) and
 * return the exit status. Output goes to `io` (default: the process streams).
 */
export function runCli(argv: readonly string[], io: CliIo = defaultIo): number {
  // tolerated mismatches are reported once per source at the end
  const collected: EndfToleratedMismatchWarning[] = [];
  const ctx: CliContext = { io, onWarning: (w) => collected.push(w) };
  const report = (): void => {
    const bySource = new Map<string | null, ToleratedMismatch[]>();
    for (const w of collected) {
      if (!bySource.has(w.source)) bySource.set(w.source, []);
      bySource.get(w.source)!.push(...w.mismatches);
    }
    for (const [source, mismatches] of bySource) {
      if (mismatches.length > 0) io.stderr(`${PROG}: warning: ${formatToleratedMismatches(mismatches, source)}\n`);
    }
  };
  try {
    const [sub, ...rest] = argv;
    if (sub === undefined) {
      io.stderr(topUsage() + "\n");
      io.stderr(`${PROG}: error: the following arguments are required: subcommand\n`);
      return 2;
    }
    if (sub === "-h" || sub === "--help") {
      io.stdout(topHelp() + "\n");
      return 0;
    }
    const command = COMMANDS.find((c) => c.name === sub);
    if (command === undefined) {
      io.stderr(topUsage() + "\n");
      io.stderr(`${PROG}: error: argument subcommand: invalid choice: '${sub}' (choose from ${COMMANDS.map((c) => `'${c.name}'`).join(", ")})\n`);
      return 2;
    }
    const parser = new CommandParser(`${PROG} ${command.name}`, command.epilog ?? null);
    command.setup(parser);
    const args = { ...parser.parse(rest, io), subcommand: command.name };
    try {
      command.run(ctx, args);
    } finally {
      report();
    }
    return 1;
  } catch (exc) {
    if (exc instanceof CliExit) return exc.status;
    throw exc;
  }
}

function isMain(): boolean {
  if (process.argv[1] === undefined) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  let status: number;
  try {
    status = runCli(process.argv.slice(2));
  } catch (exc) {
    process.stderr.write(`${PROG}: ${exc instanceof Error ? (exc.stack ?? exc.message) : String(exc)}\n`);
    status = 1;
  }
  process.exitCode = status;
}
