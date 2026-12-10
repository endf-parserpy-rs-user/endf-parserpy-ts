/**
 * A small command-line argument parser with the behaviour of the parts of
 * Python's argparse that endf-cli uses (subcommands, optional arguments with
 * store_true/store_const/typed values, positional arguments with nargs).
 */

export class CliExit extends Error {
  constructor(readonly status: number) {
    super(`exit ${status}`);
    this.name = "CliExit";
  }
}

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  readStdin: () => string;
}

type ArgType = "str" | "int" | "float";

export interface OptionSpec {
  flags: string[];
  dest: string;
  action?: "store" | "store_true" | "store_const";
  type?: ArgType;
  nargs?: "?";
  const?: unknown;
  default?: unknown;
  required?: boolean;
  choices?: string[];
  help?: string;
}

export interface PositionalSpec {
  dest: string;
  nargs?: number | "+";
  type?: ArgType;
  help?: string;
}

/** The width of help texts: $COLUMNS (default 80) minus 2, as in argparse. */
function textWidth(): number {
  const columns = parseInt(process.env.COLUMNS ?? "", 10);
  return (Number.isFinite(columns) && columns > 0 ? columns : 80) - 2;
}

/** The usage line(s) of a program, wrapped like argparse.HelpFormatter does. */
export function formatUsage(prog: string, optParts: string[], posParts: string[]): string {
  const prefix = "usage: ";
  const width = textWidth();
  const oneLine = [prog, ...optParts, ...posParts].join(" ");
  if (prefix.length + oneLine.length <= width) return prefix + oneLine;
  const getLines = (parts: string[], indent: string, pfx: string | null = null): string[] => {
    const lines: string[] = [];
    let line: string[] = [];
    let lineLen = pfx !== null ? pfx.length - 1 : indent.length - 1;
    for (const part of parts) {
      if (lineLen + 1 + part.length > width && line.length > 0) {
        lines.push(indent + line.join(" "));
        line = [];
        lineLen = indent.length - 1;
      }
      line.push(part);
      lineLen += part.length + 1;
    }
    if (line.length > 0) lines.push(indent + line.join(" "));
    if (pfx !== null && lines.length > 0) lines[0] = lines[0]!.slice(indent.length);
    return lines;
  };
  let lines: string[];
  if (prefix.length + prog.length <= 0.75 * width) {
    const indent = " ".repeat(prefix.length + prog.length + 1);
    if (optParts.length > 0) {
      lines = getLines([prog, ...optParts], indent, prefix);
      lines.push(...getLines(posParts, indent));
    } else if (posParts.length > 0) lines = getLines([prog, ...posParts], indent, prefix);
    else lines = [prog];
  } else {
    const indent = " ".repeat(prefix.length);
    const parts = [...optParts, ...posParts];
    lines = getLines(parts, indent);
    if (lines.length > 1) {
      lines = [...getLines(optParts, indent), ...getLines(posParts, indent)];
    }
    lines = [prog, ...lines];
  }
  return prefix + lines.join("\n");
}

export class CommandParser {
  readonly options: OptionSpec[] = [];
  readonly positionals: PositionalSpec[] = [];

  constructor(
    readonly prog: string,
    readonly epilog: string | null = null,
  ) {
    this.addOption({ flags: ["-h", "--help"], dest: "help", action: "store_true", help: "show this help message and exit" });
  }

  addOption(spec: OptionSpec): void {
    this.options.push(spec);
  }

  addPositional(spec: PositionalSpec): void {
    this.positionals.push(spec);
  }

  private optionParts(): string[] {
    return this.options.map((o) => {
      const flag = o.flags[0]!;
      let s = flag;
      if (o.choices) s = `${flag} {${o.choices.join(",")}}`;
      else if (o.action === "store" || o.action === undefined) {
        const metavar = o.dest.toUpperCase();
        s += o.nargs === "?" ? ` [${metavar}]` : ` ${metavar}`;
      }
      return o.required ? s : `[${s}]`;
    });
  }

  private positionalParts(): string[] {
    return this.positionals.map((p) =>
      p.nargs === "+" ? `${p.dest} [${p.dest} ...]` : typeof p.nargs === "number" ? Array(p.nargs).fill(p.dest).join(" ") : p.dest,
    );
  }

  usage(): string {
    return formatUsage(this.prog, this.optionParts(), this.positionalParts());
  }

  help(): string {
    const lines = [this.usage(), ""];
    if (this.positionals.length > 0) {
      lines.push("positional arguments:");
      for (const p of this.positionals) lines.push(`  ${p.dest.padEnd(22)}${p.help ?? ""}`);
      lines.push("");
    }
    lines.push("options:");
    for (const o of this.options) {
      const flags = o.flags.join(", ");
      lines.push(flags.length < 22 ? `  ${flags.padEnd(22)}${o.help ?? ""}` : `  ${flags}\n${" ".repeat(24)}${o.help ?? ""}`);
    }
    if (this.epilog) lines.push("", this.epilog);
    return lines.join("\n");
  }

  private convert(value: string, type: ArgType | undefined, what: string, io: CliIo): unknown {
    if (type === "int") {
      if (!/^\s*[+-]?\d+\s*$/.test(value)) this.error(`argument ${what}: invalid int value: '${value}'`, io);
      return parseInt(value, 10);
    }
    if (type === "float") {
      const v = Number(value.trim());
      if (value.trim() === "" || (Number.isNaN(v) && !/^\s*[+-]?nan\s*$/i.test(value))) this.error(`argument ${what}: invalid float value: '${value}'`, io);
      return v;
    }
    return value;
  }

  error(message: string, io: CliIo): never {
    io.stderr(this.usage() + "\n");
    io.stderr(`${this.prog}: error: ${message}\n`);
    throw new CliExit(2);
  }

  parse(argv: readonly string[], io: CliIo): Record<string, unknown> {
    const args: Record<string, unknown> = {};
    for (const o of this.options) args[o.dest] = o.action === "store_true" ? false : (o.default ?? null);
    const positional: string[] = [];
    const seen = new Set<string>();
    const findOption = (flag: string): OptionSpec | undefined => {
      const exact = this.options.find((o) => o.flags.includes(flag));
      if (exact || !flag.startsWith("--")) return exact;
      // unique prefixes of long options are accepted, as in argparse
      const candidates = this.options.filter((o) => o.flags.some((f) => f.startsWith("--") && f.startsWith(flag)));
      if (candidates.length > 1) {
        const names = candidates.map((o) => o.flags.find((f) => f.startsWith(flag))!).join(", ");
        this.error(`ambiguous option: ${flag} could match ${names}`, io);
      }
      return candidates[0];
    };
    let onlyPositional = false;
    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i]!;
      if (onlyPositional || !arg.startsWith("-") || arg === "-" || /^-\d/.test(arg)) {
        positional.push(arg);
        continue;
      }
      if (arg === "--") {
        onlyPositional = true;
        continue;
      }
      let flag = arg;
      let inline: string | null = null;
      const eq = arg.indexOf("=");
      if (arg.startsWith("--") && eq > 0) {
        flag = arg.slice(0, eq);
        inline = arg.slice(eq + 1);
      } else if (!arg.startsWith("--") && arg.length > 2) {
        flag = arg.slice(0, 2);
        inline = arg.slice(2);
      }
      const opt = findOption(flag);
      if (opt === undefined) this.error(`unrecognized arguments: ${arg}`, io);
      seen.add(opt.dest);
      const shown = opt.flags.join("/");
      if (opt.action === "store_true" || opt.action === "store_const") {
        if (inline !== null) this.error(`argument ${shown}: ignored explicit argument '${inline}'`, io);
        args[opt.dest] = opt.action === "store_true" ? true : opt.const;
        if (opt.dest === "help") {
          io.stdout(this.help() + "\n");
          throw new CliExit(0);
        }
        continue;
      }
      let value: string | null = inline;
      if (value === null) {
        const next = argv[i + 1];
        const nextIsValue = next !== undefined && (!next.startsWith("-") || /^-\d/.test(next) || next === "-");
        if (nextIsValue) {
          value = next;
          i += 1;
        } else if (opt.nargs !== "?") this.error(`argument ${shown}: expected one argument`, io);
      }
      if (value === null) {
        args[opt.dest] = opt.const ?? null;
        continue;
      }
      if (opt.choices && !opt.choices.includes(value)) {
        this.error(`argument ${shown}: invalid choice: '${value}' (choose from ${opt.choices.map((c) => `'${c}'`).join(", ")})`, io);
      }
      args[opt.dest] = this.convert(value, opt.type, shown, io);
    }
    const missingOpts = this.options.filter((o) => o.required && !seen.has(o.dest)).map((o) => o.flags.join("/"));
    // distribute the positional arguments
    const missing: string[] = [];
    let k = 0;
    for (const p of this.positionals) {
      const remainingFixed = this.positionals.slice(this.positionals.indexOf(p) + 1).reduce((n, q) => n + (q.nargs === "+" ? 1 : (q.nargs ?? 1)), 0);
      if (p.nargs === "+") {
        const n = Math.max(0, positional.length - k - remainingFixed);
        if (n === 0) missing.push(p.dest);
        args[p.dest] = positional.slice(k, k + n).map((v) => this.convert(v, p.type, p.dest, io));
        k += n;
      } else {
        const n = p.nargs ?? 1;
        const vals = positional.slice(k, k + n);
        if (vals.length < n) missing.push(p.dest);
        const conv = vals.map((v) => this.convert(v, p.type, p.dest, io));
        args[p.dest] = p.nargs === undefined ? (conv[0] ?? null) : conv;
        k += vals.length;
      }
    }
    const required = [...missingOpts, ...missing];
    if (required.length > 0) this.error(`the following arguments are required: ${required.join(", ")}`, io);
    if (k < positional.length) this.error(`unrecognized arguments: ${positional.slice(k).join(" ")}`, io);
    return args;
  }
}
