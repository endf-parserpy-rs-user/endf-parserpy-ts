/** Parsing and writing of tapes with several materials (port of endf_parserpy.tape.operations). */
import * as fs from "node:fs";
import { EndfParser, type SectionSelection } from "../parser.js";
import type { Material } from "../utils/tapeStructure.js";
import { warnToleratedMismatches, type ToleratedMismatch } from "../utils/tolerated.js";
import { controlNumbers, DEFAULT_TPID_LINE, splitlines, stripLeadingTpid, stripTrailingTend, TEND_LINE } from "./records.js";
import { splitMaterialsWithLines } from "./splitter.js";

export type OnError = "raise" | "mark";
const VALID_ON_ERROR: readonly OnError[] = ["raise", "mark"];

/** A unit (material or section) that failed to parse, with its raw lines. */
export class FailedUnit {
  readonly rawLines: string[];
  constructor(
    readonly exception: unknown,
    rawLines: readonly string[],
  ) {
    this.rawLines = [...rawLines];
  }
  toString(): string {
    return `${this.constructor.name}(exception=${String(this.exception)})`;
  }
}

/** A material of a tape that failed to parse (with `onError: "mark"`). */
export class FailedMaterial extends FailedUnit {
  /** The MAT number of the first section record, null if none. */
  get mat(): number | null {
    for (const line of this.rawLines) {
      const [mat, mf, mt] = controlNumbers(line);
      if (mat > 0 && mf > 0 && mt > 0) return mat;
    }
    return null;
  }
  override toString(): string {
    return `FailedMaterial(mat=${this.mat}, exception=${String(this.exception)})`;
  }
}

export interface TapeParseOptions {
  /** the parser (default: a new EndfParser with default options) */
  parser?: EndfParser | null;
  exclude?: SectionSelection;
  include?: SectionSelection;
  /** "mark" (default): return a FailedMaterial for a material that fails to parse; "raise": throw */
  onError?: OnError;
}

export interface TapeWriteOptions {
  parser?: EndfParser | null;
  exclude?: SectionSelection;
  include?: SectionSelection;
}

export function ensureParser(parser: EndfParser | null | undefined): EndfParser {
  return parser ?? new EndfParser();
}

export function checkOnError(onError: string): void {
  if (!VALID_ON_ERROR.includes(onError as OnError)) {
    throw new RangeError(`onError must be one of raise, mark, got ${JSON.stringify(onError)}`);
  }
}

function mismatchesInTapeLines(mismatches: ToleratedMismatch[], numbers: number[]): ToleratedMismatch[] {
  return mismatches.map((m) => (2 <= m.line && m.line <= numbers.length + 1 ? { ...m, line: numbers[m.line - 2]! } : m));
}

function* iterMaterials(
  lines: Iterable<string>,
  parser: EndfParser,
  opts: TapeParseOptions,
  source: string | null = null,
): Generator<Material | FailedMaterial> {
  const keepBlankLines = parser.readOpts.ignoreBlankLines === false;
  const onError = opts.onError ?? "mark";
  for (const [chunk, numbers] of splitMaterialsWithLines(lines, keepBlankLines)) {
    let result: Material;
    let mismatches: ToleratedMismatch[];
    try {
      [result, mismatches] = parser.parseAndCollect(chunk, { exclude: opts.exclude, include: opts.include });
    } catch (exc) {
      if (onError === "raise") throw exc;
      yield new FailedMaterial(exc, chunk);
      continue;
    }
    if (mismatches.length > 0) warnToleratedMismatches(mismatchesInTapeLines(mismatches, numbers), source, parser.onWarning);
    yield result;
  }
}

/** Parse the materials of a tape given as text, one at a time. */
export function iterParseTape(text: string, opts: TapeParseOptions = {}): Generator<Material | FailedMaterial> {
  checkOnError(opts.onError ?? "mark");
  const parser = ensureParser(opts.parser);
  return iterMaterials(splitlines(text), parser, opts);
}

/** Lines of a file read in chunks (as Python iterates over a file in text mode, latin-1). */
function* fileLines(path: string): Generator<string> {
  const fd = fs.openSync(path, "r");
  try {
    const buf = Buffer.alloc(1 << 20);
    let rest = "";
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      let text = rest + buf.toString("latin1", 0, n);
      // universal newlines: keep a trailing \r until the next chunk
      let keep = "";
      if (text.endsWith("\r")) {
        keep = "\r";
        text = text.slice(0, -1);
      }
      text = text.replace(/\r\n?/g, "\n");
      const parts = text.split("\n");
      rest = parts.pop()! + keep;
      for (const p of parts) yield p + "\n";
    }
    rest = rest.replace(/\r\n?/g, "\n");
    if (rest !== "") {
      const parts = rest.split("\n");
      const last = parts.pop()!;
      for (const p of parts) yield p + "\n";
      if (last !== "") yield last;
    }
  } finally {
    fs.closeSync(fd);
  }
}

/** Parse the materials of a tape file, one at a time. */
export function iterParseTapeFile(path: string, opts: TapeParseOptions = {}): Generator<Material | FailedMaterial> {
  checkOnError(opts.onError ?? "mark");
  const parser = ensureParser(opts.parser);
  return iterMaterials(fileLines(String(path)), parser, opts, String(path));
}

/** Parse all materials of a tape given as text. */
export function parseTape(text: string, opts: TapeParseOptions = {}): (Material | FailedMaterial)[] {
  return [...iterParseTape(text, opts)];
}

/** Parse all materials of a tape file. */
export function parseTapeFile(path: string, opts: TapeParseOptions = {}): (Material | FailedMaterial)[] {
  return [...iterParseTapeFile(path, opts)];
}

type TapeMaterial = Material | FailedMaterial | string[];

function materialLines(material: TapeMaterial, parser: EndfParser, opts: TapeWriteOptions): string[] {
  if (material instanceof FailedMaterial) return [...material.rawLines];
  if (Array.isArray(material) && (material.length === 0 || typeof material[0] === "string")) return [...(material as string[])];
  return parser.write(material as Material, { exclude: opts.exclude, include: opts.include });
}

function* iterTapeChunks(materials: Iterable<TapeMaterial>, opts: TapeWriteOptions): Generator<string> {
  const parser = ensureParser(opts.parser);
  let tpidEmitted = false;
  let finalTend: string | null = null;
  for (const material of materials) {
    let lines = materialLines(material, parser, opts);
    let tend: string | null;
    [lines, tend] = stripTrailingTend(lines);
    if (tend !== null) finalTend = tend;
    let tpid: string | null;
    [lines, tpid] = stripLeadingTpid(lines);
    if (!tpidEmitted) {
      yield (tpid ?? DEFAULT_TPID_LINE) + "\n";
      tpidEmitted = true;
    }
    if (lines.length > 0) yield lines.join("\n") + "\n";
  }
  if (!tpidEmitted) yield DEFAULT_TPID_LINE + "\n";
  yield (finalTend ?? TEND_LINE) + "\n";
}

/**
 * Write materials (parsed, failed or lists of lines) to the text of one tape
 * with a single TPID and TEND record.
 */
export function writeTape(materials: Iterable<TapeMaterial>, opts: TapeWriteOptions = {}): string {
  let out = "";
  for (const chunk of iterTapeChunks(materials, opts)) out += chunk;
  return out;
}

/** Write materials to a tape file. */
export function writeTapeFile(materials: Iterable<TapeMaterial>, path: string, opts: TapeWriteOptions & { overwrite?: boolean } = {}): void {
  if (fs.existsSync(path) && !opts.overwrite) {
    const e = new Error(`file ${path} already exists; pass overwrite: true to replace it`);
    e.name = "FileExistsError";
    throw e;
  }
  const fd = fs.openSync(path, "w");
  try {
    for (const chunk of iterTapeChunks(materials, opts)) fs.writeSync(fd, Buffer.from(chunk, "latin1"));
  } finally {
    fs.closeSync(fd);
  }
}
