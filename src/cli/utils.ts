/** Helpers shared by the endf-cli commands (port of endf_parserpy/cli/cmd_utils.py). */
import * as fs from "node:fs";
import * as path from "node:path";
import { EndfParserpyError, ParserException, SectionParseError } from "../errors.js";
import { EndfParser, type EndfParserOptions } from "../parser.js";
import { EndfMaterialPath } from "../tape/address.js";
import { EndfFile, type EndfFileOptions, type MaterialView } from "../tape/endfFile.js";
import type { EndfToleratedMismatchWarning } from "../utils/tolerated.js";
import { CliExit, type CliIo, type CommandParser } from "./argparse.js";

export type Args = Record<string, any>;

/** The context of a command: its output streams and the collected warnings. */
export interface CliContext {
  io: CliIo;
  /** receives the tolerated-mismatch warnings of the parsers */
  onWarning: (w: EndfToleratedMismatchWarning) => void;
}

export function print(ctx: CliContext, text = ""): void {
  ctx.io.stdout(text + "\n");
}

export function printErr(ctx: CliContext, text: string): void {
  ctx.io.stderr(text + "\n");
}

export function exit(status: number): never {
  throw new CliExit(status);
}

/** [name, type, const, default, exposed] of the parser options of the commands. */
const ENDF_PARSER_ARGS: [string, "bool" | "str" | "int", unknown, unknown, boolean][] = [
  ["ignore_number_mismatch", "bool", true, null, true],
  ["ignore_zero_mismatch", "bool", true, null, true],
  ["fuzzy_matching", "bool", true, null, true],
  ["ignore_varspec_mismatch", "bool", true, null, true],
  ["accept_spaces", "bool", true, null, true],
  ["ignore_blank_lines", "bool", true, null, true],
  ["ignore_send_records", "bool", true, null, true],
  ["ignore_missing_tpid", "bool", true, null, true],
  ["accept_nan_inf", "bool", true, null, true],
  ["accept_d_exponent", "bool", true, null, true],
  ["accept_non_ascii", "bool", true, null, true],
  ["print_cache_info", "bool", true, null, true],
  ["endf_format", "str", null, null, true],
  ["loglevel", "int", null, null, true],
  ["preserve_value_strings", "bool", true, false, true],
  ["include_linenum", "bool", true, false, true],
  ["prefer_noexp", "bool", true, false, true],
  ["skip_intzero", "bool", true, false, true],
  ["abuse_signpos", "bool", true, false, true],
  ["standard_form_on_tie", "bool", true, false, true],
  ["keep_E", "bool", true, false, true],
  ["array_type", "str", null, null, true],
];

/** Options the TypeScript parser does not have; accepted and ignored. */
const IGNORED_ARGS = new Set(["print_cache_info"]);

const CLI_HINTS: [string, string][] = [
  ["create the parser with ignore_blank_lines=True", "use the option --ignore_blank_lines"],
  ["create the parser with ignoreBlankLines: true", "use the option --ignore_blank_lines"],
  ["Set `accept_nan_inf=True` to allow", "Use the option --accept_nan_inf to allow"],
  ["Set `accept_nan_inf=true` to allow", "Use the option --accept_nan_inf to allow"],
  ["Set `acceptNanInf: true` to allow", "Use the option --accept_nan_inf to allow"],
  ["use the option accept_non_ascii=True to accept it", "use the option --accept_non_ascii to accept it"],
  ["use the option acceptNonAscii: true to accept it", "use the option --accept_non_ascii to accept it"],
];

/** Replace hints of an error message that name parser options by the matching command-line options. */
export function cliMessage(text: string): string {
  for (const [parserHint, cliHint] of CLI_HINTS) text = text.split(parserHint).join(cliHint);
  return text;
}

export function isParseError(exc: unknown): boolean {
  return exc instanceof SectionParseError || exc instanceof ParserException;
}

const BUILTIN_ERRORS = new Set(["Error", "TypeError", "RangeError", "KeyError", "IndexError", "ValueError", "SyntaxError", "ReferenceError"]);

/** The detail of a parse failure: where the section starts and what failed. */
export function parseFailureDetail(exc: unknown): string {
  const cause = exc instanceof SectionParseError ? (exc as any).cause : undefined;
  if (!(exc instanceof SectionParseError) || cause === undefined || cause === null) return errorText(exc);
  const parts: string[] = [];
  if (exc.line !== null) parts.push(`The section starts at line ${exc.line} of the file.`);
  let message = exc.detail !== null ? exc.detail : errorText(cause);
  message = message.replace(/^\n+|\n+$/g, "");
  if (cause instanceof Error && !(cause instanceof EndfParserpyError) && BUILTIN_ERRORS.has(cause.name)) {
    message = `${cause.name}: ${message}`;
  }
  parts.push(message);
  return parts.join("\n");
}

/** str() of an exception as in Python (a KeyError shows the repr of its message). */
export function errorText(exc: unknown): string {
  if (exc instanceof Error && exc.name === "KeyError") return pyStrRepr(exc.message);
  return exc instanceof Error ? exc.message : String(exc);
}

/** The message of a parse error for the command line. */
export function parseErrorMessage(exc: unknown): string {
  let text: string;
  if (exc instanceof SectionParseError && (exc as any).cause != null) text = `${exc.message}\n${parseFailureDetail(exc)}`;
  else text = errorText(exc).replace(/^\n+|\n+$/g, "");
  return cliMessage(text);
}

export function failOnParseError(ctx: CliContext, command: string, what: string, exc: unknown, status = 1): never {
  printErr(ctx, `${command}: cannot parse ${what}: ${parseErrorMessage(exc)}`);
  exit(status);
}

/** The SectionParseError that locates a failure of parsing an assembled material, if one can be found. */
export function locatedParseError(exc: unknown, endfFile: EndfFile, positions: number[] | null = null): unknown {
  if (exc instanceof SectionParseError) return exc;
  const where = positions ?? [...Array(endfFile.length).keys()];
  try {
    for (const position of where) {
      const material = endfFile.get(position) as MaterialView;
      for (let k = 0; k < material.sections().length; k++) {
        try {
          material.get(`#${k}`);
        } catch (found) {
          if (found instanceof SectionParseError) return found;
          throw found;
        }
      }
    }
  } catch {
    /* fall back to the original error */
  }
  return exc;
}

export function addCommonArgs(parser: CommandParser, defaults: Record<string, unknown> = {}): void {
  parser.addOption({
    flags: ["--no-cpp"],
    dest: "no_cpp",
    action: "store_true",
    help: "accepted for compatibility with endf-parserpy; there is no C++ parser in endf-parserpy-ts",
  });
  for (const [name, type, constant, def, exposed] of ENDF_PARSER_ARGS) {
    if (!exposed) continue;
    let dflt = def;
    let help: string;
    if (name in defaults) {
      dflt = defaults[name];
      help = `Default for this command: ${pyRepr(dflt)}. Consult the help of the equally named EndfParser option`;
    } else if (name === "print_cache_info") help = "Deprecated and ignored: it has no effect";
    else help = "Consult the help of the equally named EndfParser option";
    if (type === "bool") parser.addOption({ flags: [`--${name}`], dest: name, action: "store_const", const: constant, default: dflt, help });
    else parser.addOption({ flags: [`--${name}`], dest: name, type, nargs: "?", const: constant, default: dflt, help });
  }
}

function camel(name: string): string {
  if (name === "keep_E") return "keepE";
  return name.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
}

function pyRepr(v: unknown): string {
  if (v === true) return "True";
  if (v === false) return "False";
  if (v === null || v === undefined) return "None";
  return String(v);
}

/** The EndfParser of a command from its arguments (and overrides). */
export function getEndfParser(ctx: CliContext, args: Args, override: Args = {}): EndfParser {
  const all = { ...args, ...override };
  const opts: Record<string, unknown> = {};
  for (const [name] of ENDF_PARSER_ARGS) {
    if (IGNORED_ARGS.has(name)) continue;
    const v = all[name];
    if (v === undefined || v === null) continue;
    opts[camel(name)] = v;
  }
  if (opts.arrayType === "numpy") opts.arrayType = "list";
  return new EndfParser({ ...(opts as EndfParserOptions), onWarning: ctx.onWarning });
}

function linkRename(src: string, dst: string): void {
  if (process.platform === "win32") {
    fs.renameSync(src, dst);
  } else {
    fs.linkSync(src, dst);
    fs.unlinkSync(src);
  }
}

export function createBackupFile(file: string): void {
  let backup = file;
  for (let i = 0; i < 10; i++) {
    backup += ".bak";
    try {
      linkRename(file, backup);
      return;
    } catch {
      /* try the next name */
    }
  }
  throw new Error(`Unable to create backup file for ${file}`);
}

/** Write an EndfFile back to its file, optionally keeping the old file as a backup. */
export function exportEndfFile(endfFile: EndfFile, file: string, createBackup: boolean): void {
  if (createBackup) {
    const tmp = file + ".endf-cli-tmp";
    endfFile.export(tmp, { overwrite: true });
    createBackupFile(file);
    linkRename(tmp, file);
  } else {
    endfFile.export(file, { overwrite: true });
  }
}

export function openEndfFile(file: string, parser: EndfParser, opts: EndfFileOptions = {}): EndfFile {
  const o = { ...opts };
  if (o.ignoreMissingTpid === undefined) o.ignoreMissingTpid = Boolean(parser.readOpts.ignoreMissingTpid);
  return new EndfFile(file, { ...o, parser });
}

export function openEndfFileOrExit(ctx: CliContext, command: string, file: string, parser: EndfParser, status = 1, opts: EndfFileOptions = {}): EndfFile {
  try {
    return openEndfFile(file, parser, opts);
  } catch (exc) {
    printErr(ctx, `${command}: cannot read ${file}: ${pyErrorStr(exc)}`);
    exit(status);
  }
}

/** str() of an exception as Python shows it (file errors in the form of OSError). */
export function pyErrorStr(exc: unknown): string {
  const e = exc as NodeJS.ErrnoException;
  if (e && typeof e === "object" && typeof e.code === "string" && typeof e.errno === "number" && e.path !== undefined) {
    const reasons: Record<string, string> = {
      ENOENT: "No such file or directory",
      EACCES: "Permission denied",
      EISDIR: "Is a directory",
      ENOTDIR: "Not a directory",
    };
    return `[Errno ${Math.abs(e.errno)}] ${reasons[e.code] ?? e.code}: '${e.path}'`;
  }
  return errorText(exc);
}

/** The parsed sections of a material as a dictionary of detached sections. */
export function parsedMaterialDict(material: MaterialView): Record<number, Record<number, any>> {
  const out: Record<number, Record<number, any>> = {};
  for (const [mf, mt] of material.sections()) {
    (out[mf] ??= {})[mt] = (material.get([mf, mt]) as any).detach();
  }
  return out;
}

export function formatMaterialTable(endfFile: EndfFile): string {
  const lines: string[] = [];
  for (const mv of endfFile) lines.push(materialLine(mv));
  return lines.join("\n");
}

/** The line of a material in tables: the ZA of the index is an integer, the AWR a float. */
export function materialLine(mv: MaterialView): string {
  return `  #${mv.position}  MAT=${mv.mat}  ZA=${mv.za === null ? "None" : String(mv.za)}  AWR=${pyNum(mv.awr)}`;
}

/** Python's repr() of a string. */
export function pyStrRepr(s: string): string {
  const quote = s.includes("'") && !s.includes('"') ? '"' : "'";
  let out = "";
  for (const c of s) {
    const code = c.codePointAt(0)!;
    if (c === "\\") out += "\\\\";
    else if (c === quote) out += "\\" + c;
    else if (c === "\n") out += "\\n";
    else if (c === "\r") out += "\\r";
    else if (c === "\t") out += "\\t";
    else if (code < 0x20 || code === 0x7f) out += "\\x" + code.toString(16).padStart(2, "0");
    else out += c;
  }
  return quote + out + quote;
}

/** A number as Python prints a float. */
export function pyNum(v: unknown): string {
  if (typeof v !== "number") return pyRepr(v);
  if (Number.isNaN(v)) return "nan";
  if (!Number.isFinite(v)) return v > 0 ? "inf" : "-inf";
  if (Number.isInteger(v) && Math.abs(v) < 1e16) return v.toFixed(1);
  const a = Math.abs(v);
  if (a < 1e-4 || a >= 1e16) {
    const [m, e] = v.toExponential().split("e");
    const exp = parseInt(e!, 10);
    return `${m}e${exp < 0 ? "-" : "+"}${String(Math.abs(exp)).padStart(2, "0")}`;
  }
  return String(v);
}

const MAT_OCCURRENCE = /^[0-9]+#[0-9]+$/;

export function isMaterialQualified(rawPath: string): boolean {
  const parts = String(rawPath)
    .trim()
    .replace(/^\/+|\/+$/g, "")
    .split("/")
    .map((p) => p.trim());
  const first = parts[0]!;
  if (MAT_OCCURRENCE.test(first)) return true;
  if (!first.startsWith("#")) return false;
  if (parts.length === 1) return true;
  const second = parts[1]!;
  return /^[0-9]+$/.test(second) || second.startsWith("#");
}

/** A path with a material selector; single-material files need none. */
export function resolveMaterialPath(ctx: CliContext, endfFile: EndfFile, rawPath: string): string {
  const raw = String(rawPath).trim().replace(/^\/+|\/+$/g, "");
  if (isMaterialQualified(raw)) return raw;
  if (endfFile.length === 1) return raw ? `#0/${raw}` : "#0";
  printErr(
    ctx,
    `the file holds ${endfFile.length} materials; prefix the path with a material selector ` +
      "(#k for the material at tape position k, or MAT#k for the k-th material with that MAT number):\n" +
      formatMaterialTable(endfFile),
  );
  exit(1);
}

export function selectorOf(materialPath: string): string {
  return String(materialPath).replace(/^\/+|\/+$/g, "").split("/")[0]!;
}

export function sectionLabelOf(endfFile: EndfFile, materialPath: string): [number, number] {
  const mp = new EndfMaterialPath(materialPath);
  if (mp.sectionPosition === null) return [mp.mf!, mp.mt!];
  const material = endfFile.get(selectorOf(materialPath)) as MaterialView;
  const keys = material.sections();
  if (mp.sectionPosition >= keys.length) {
    throw new RangeError(`section position ${mp.sectionPosition} out of range; the material has ${keys.length} sections`);
  }
  return keys[mp.sectionPosition]!;
}

/** Names of sections: MF/MT, or MF/MT#k for sections that occur several times. */
export function sectionNames(keys: readonly [number, number][]): string[] {
  const counts = new Map<string, number>();
  for (const [mf, mt] of keys) counts.set(`${mf}/${mt}`, (counts.get(`${mf}/${mt}`) ?? 0) + 1);
  const seen = new Map<string, number>();
  return keys.map(([mf, mt]) => {
    const name = `${mf}/${mt}`;
    if (counts.get(name)! > 1) {
      const k = seen.get(name) ?? 0;
      seen.set(name, k + 1);
      return `${name}#${k}`;
    }
    return name;
  });
}

function globToRegExp(pattern: string): RegExp {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else if (c === "[") {
      const end = pattern.indexOf("]", i + 2);
      if (end < 0) re += "\\[";
      else {
        let cls = pattern.slice(i + 1, end);
        if (cls.startsWith("!")) cls = "^" + cls.slice(1);
        re += `[${cls.replace(/\\/g, "\\\\")}]`;
        i = end;
      }
    } else re += c.replace(/[.+^${}()|\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

const hasMagic = (s: string): boolean => /[*?[]/.test(s);

/** The files matching a shell pattern, as Python's glob.glob (hidden files only by explicit dots). */
export function glob(pattern: string): string[] {
  if (!hasMagic(pattern)) return fs.existsSync(pattern) ? [pattern] : [];
  const isAbs = path.isAbsolute(pattern);
  const parts = pattern.split(/[\\/]+/).filter((p, i) => p !== "" || i === 0);
  let current: string[] = [isAbs ? (parts.shift() === "" ? "/" : "/") : ""];
  for (const [i, part] of parts.entries()) {
    const last = i === parts.length - 1;
    const next: string[] = [];
    for (const base of current) {
      const dir = base === "" ? "." : base;
      if (!hasMagic(part)) {
        const p = base === "" ? part : path.join(base, part);
        if (fs.existsSync(p) && (last || fs.statSync(p).isDirectory())) next.push(p);
        continue;
      }
      let entries: string[];
      try {
        entries = fs.readdirSync(dir).sort();
      } catch {
        continue;
      }
      const re = globToRegExp(part);
      for (const name of entries) {
        if (name.startsWith(".") && !part.startsWith(".")) continue;
        if (!re.test(name)) continue;
        const p = base === "" ? name : path.join(base, name);
        if (last || fs.statSync(p).isDirectory()) next.push(p);
      }
    }
    current = next;
  }
  return current;
}
