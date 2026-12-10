/**
 * The ENDF parser: reads ENDF-6 formatted data into nested objects and
 * writes them back, driven by ENDF recipes (port of `EndfParserPy`).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import {
  EndfParserpyError,
  MissingSectionError,
  ParserException,
  UnexpectedControlRecordError,
  VariableNotFoundError,
} from "./errors.js";
import { Engine, type Dict, type ParseOpts, type ToleratedEntry } from "./interpreter/engine.js";
import type { ReadOpts, WriteOpts } from "./interpreter/fortran.js";
import { LevelLogger, LogLevel, type Logger } from "./interpreter/logging.js";
import * as rec from "./interpreter/records.js";
import type { Recipe } from "./recipe/ast.js";
import { parseRecipe } from "./recipe/parser.js";
import { fillEmptyElements, getRecipeAnnotation } from "./interpreter/arrayAnnotation.js";
import { getRecipeDict, getTapeStructure } from "./recipes/catalogue.js";
import { EndfPath } from "./utils/accessories.js";
import { checkInput, checkVerbatimLine, ENDF_ENCODING, longLineHint } from "./utils/textEncoding.js";
import {
  checkMaterial,
  checkRecipes,
  checkVerbatimLabels,
  dictFormKeys,
  isListForm,
  isPlainObject,
  TapeStructure,
  toDictForm,
  toListForm,
  type Material,
  type MaterialDict,
  type MaterialList,
  type RecipeDict,
  type TapeStructureSpec,
} from "./utils/tapeStructure.js";
import {
  defaultWarningHandler,
  warnToleratedMismatches,
  type ToleratedMismatch,
  type WarningHandler,
} from "./utils/tolerated.js";
import { extend, maxOf, minOf } from "./utils/arrays.js";

export type ArrayType = "dict" | "list" | "list_slow";

/** A parsing function for a section: receives the lines of the section (joined) and returns its data. */
export type ParsingFunction = (text: string) => Dict;
export type ParsingFuns = Record<number, ParsingFunction | Record<number, ParsingFunction>>;

/** Options of {@link EndfParser} (the arguments of `EndfParserPy` in camelCase). */
export interface EndfParserOptions {
  /** Tolerate a value different from a desired number `x?` in the recipe (default false). */
  ignoreNumberMismatch?: boolean;
  /** Tolerate a non-zero value in a field given as 0 in the recipe (default true). */
  ignoreZeroMismatch?: boolean;
  /** Tolerate an inconsistent value of a variable marked `VAR?` (default true). */
  ignoreVarspecMismatch?: boolean;
  /** Compare values with tolerances (rtol 1e-5, atol 1e-7) (default false). */
  fuzzyMatching?: boolean;
  /** Use the sign position of positive numbers for a digit when writing (default false). */
  abuseSignpos?: boolean;
  /** Omit the zero before the decimal point when writing, e.g. `.123` (default false). */
  skipIntzero?: boolean;
  /** Prefer a representation without exponent when writing (default false). */
  preferNoexp?: boolean;
  /** Accept spaces inside number fields (default true). */
  acceptSpaces?: boolean;
  /** Skip blank lines (default false). */
  ignoreBlankLines?: boolean;
  /** Do not check SEND/FEND/MEND/TEND records (default false). */
  ignoreSendRecords?: boolean;
  /** Accept data without tape head (TPID) (default false). */
  ignoreMissingTpid?: boolean;
  /** Accept NaN and Inf in number fields (default true). */
  acceptNanInf?: boolean;
  /** Accept `D` as exponent character (default true). */
  acceptDExponent?: boolean;
  /** Accept characters outside printable ASCII (default true). */
  acceptNonAscii?: boolean;
  /** Write numbers with `E`, e.g. `1.234E+5` (default false). */
  keepE?: boolean;
  /** Keep the original strings of float numbers as {@link EndfFloat} (default false). */
  preserveValueStrings?: boolean;
  /** Write line numbers in columns 76-80 (default true). */
  includeLinenum?: boolean;
  /** Width of a field (default 11). */
  width?: number;
  /** Check that all array elements were written (default true). */
  checkArrays?: boolean;
  /** Reject non-integer values in integer fields... and integral floats are accepted (default false). */
  strictDatatypes?: boolean;
  /** Form of arrays: "dict" (objects with integer keys), "list" or "list_slow" (default "dict"). */
  arrayType?: ArrayType;
  /** Append an explanation of a missing variable to the error message (default true). */
  explainMissingVariable?: boolean;
  /** The ENDF flavor (default "endf6-ext"). */
  endfFormat?: string;
  /** Recipes to use instead of those of the flavor. */
  recipes?: RecipeDict | null;
  /** Functions for parsing sections, as an alternative to recipes. */
  parsingFuns?: ParsingFuns | null;
  /** Log level as in Python's logging (10 DEBUG, 20 INFO, 30 WARNING (default), 40 ERROR). */
  loglevel?: number;
  /** The logger receiving the log messages (default: the console). */
  logger?: Logger | null;
  /** On a tie of the deviations, prefer the standard form (default false). */
  standardFormOnTie?: boolean;
  /** The tape structure (default: that of the flavor). */
  tapeStructure?: TapeStructureSpec | TapeStructure | null;
  /** Public form of a material: "dict" ({MF: {MT: section}}) or "list" (default: of the tape structure). */
  materialForm?: "dict" | "list" | null;
  /**
   * Handler of the warning about tolerated mismatches; default: process.emitWarning.
   * Pass null to suppress the warning.
   */
  onWarning?: WarningHandler | null;
}

/** An MF number or an [MF, MT] pair. */
export type SectionSelector = number | readonly [number, number];
export type SectionSelection = SectionSelector | readonly SectionSelector[] | null | undefined;

export interface ParseOptions {
  /** MF numbers and [MF, MT] pairs of sections to leave unparsed. */
  exclude?: SectionSelection;
  /** MF numbers and [MF, MT] pairs of the only sections to parse. */
  include?: SectionSelection;
  /** Leave sections that fail to parse as lists of lines instead of throwing. */
  nofail?: boolean;
}

export interface WriteOptions {
  exclude?: SectionSelection;
  include?: SectionSelection;
  /** Write blanks instead of zeros in the end records (default: of the tape structure). */
  zeroAsBlank?: boolean | null;
}

export interface WriteFileOptions extends WriteOptions {
  overwrite?: boolean;
}

type NormalizedSelection = { mfs: Set<number>; pairs: Set<string> } | null;

function isInt(x: unknown): x is number {
  return typeof x === "number" && Number.isInteger(x);
}

/** Normalize an include/exclude argument. */
export function normalizeSectionSelection(selection: SectionSelection, name: string): NormalizedSelection {
  if (selection === null || selection === undefined) return null;
  const out = { mfs: new Set<number>(), pairs: new Set<string>() };
  if (isInt(selection)) {
    out.mfs.add(selection);
    return out;
  }
  if (!Array.isArray(selection)) {
    throw new TypeError(`\`${name}\` must be a sequence of MF numbers and [MF, MT] pairs, e.g. [3, [1, 451]], not ${String(selection)}`);
  }
  for (const entry of selection as unknown[]) {
    if (isInt(entry)) {
      out.mfs.add(entry);
      continue;
    }
    if (!Array.isArray(entry)) {
      throw new TypeError(
        `invalid entry ${JSON.stringify(entry)} in \`${name}\`: an entry must be an MF number (int) or an [MF, MT] pair of two ints, e.g. 3 or [3, 1]`,
      );
    }
    if (entry.length !== 2) {
      throw new RangeError(`invalid entry ${JSON.stringify(entry)} in \`${name}\`: an [MF, MT] pair must have two numbers, not ${entry.length}`);
    }
    if (!isInt(entry[0]) || !isInt(entry[1])) {
      throw new TypeError(`invalid entry ${JSON.stringify(entry)} in \`${name}\`: the MF and MT numbers of a pair must be ints`);
    }
    out.pairs.add(`${entry[0]},${entry[1]}`);
  }
  return out;
}

function shouldSkipSection(mf: number, mt: number, exclude: NormalizedSelection, include: NormalizedSelection): boolean {
  if (exclude === null) {
    if (include !== null && !include.mfs.has(mf) && !include.pairs.has(`${mf},${mt}`)) return true;
    return false;
  }
  return exclude.mfs.has(mf) || exclude.pairs.has(`${mf},${mt}`);
}

const RECIPE_CACHE = new Map<string, Recipe>();
function cachedParseRecipe(text: string): Recipe {
  let r = RECIPE_CACHE.get(text);
  if (r === undefined) {
    r = parseRecipe(text);
    RECIPE_CACHE.set(text, r);
  }
  return r;
}

type RecipeTreeDict = Map<number, Recipe | Map<number, Recipe>>;

function responsibleRecipe(treeDic: RecipeTreeDict, mf: number, mt: number): Recipe | null {
  const e = treeDic.get(mf);
  if (e === undefined) return null;
  if (!(e instanceof Map)) return e;
  return e.get(mt) ?? e.get(-1) ?? null;
}

function responsibleParsefun(funs: ParsingFuns, mf: number, mt: number): ParsingFunction | null {
  const e = (funs as any)[mf];
  if (e === undefined) return null;
  if (typeof e === "function") return e;
  if (typeof e[mt] === "function") return e[mt];
  if (typeof e[-1] === "function") return e[-1];
  return null;
}

/** Convert arrays (objects with integer keys only) to JS arrays. */
export function arrayDictToList(dic: Dict): void {
  for (const key of Object.keys(dic)) {
    const obj = dic[key];
    if (!isPlainObject(obj)) continue;
    arrayDictToList(obj);
    const keys = Object.keys(obj);
    if (keys.length === 0 || !keys.every((k) => /^-?\d+$/.test(k))) continue;
    const nums = keys.map(Number);
    const min = minOf(nums);
    const max = maxOf(nums);
    const out: any[] = [];
    for (let k = min; k <= max; k++) out.push(k in obj ? obj[k] : null);
    dic[key] = out;
  }
}

function errorWithMessage(exc: unknown, message: string): Error {
  if (exc instanceof Error) {
    const ctor = exc.constructor as new (msg: string) => Error;
    let e: Error;
    try {
      e = new ctor(message);
    } catch {
      e = new Error(message);
    }
    if (e.message !== message) e.message = message;
    e.name = exc.name;
    return e;
  }
  return new Error(message);
}

/** Split text into lines like Python's `readlines()` on a file opened in text mode. */
export function readLines(content: string): string[] {
  const text = content.includes("\r") ? content.replace(/\r\n?/g, "\n") : content;
  const parts = text.split("\n");
  const lines: string[] = new Array(parts.length);
  for (let i = 0; i < parts.length - 1; i++) lines[i] = parts[i] + "\n";
  const last = parts[parts.length - 1]!;
  if (last === "") lines.length = parts.length - 1;
  else lines[parts.length - 1] = last;
  return lines;
}

/** Write a file only on success, via a temporary file. */
export function writeViaTemporaryFile(filename: string, content: string | Buffer): void {
  let target: string;
  try {
    target = fs.realpathSync(filename);
  } catch {
    target = path.resolve(filename);
  }
  const exists = fs.existsSync(target);
  const dir = path.dirname(target);
  const tmp = path.join(dir, `.${path.basename(target)}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(tmp, content, { flag: "wx" });
    if (exists) fs.copyFileSync(tmp, target);
    else fs.renameSync(tmp, target);
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* already renamed */
    }
  }
}

let instanceCounter = 0;

/**
 * Parser for ENDF-6 formatted data.
 *
 * ```ts
 * const parser = new EndfParser();
 * const d = parser.parsefile("n-001_H_001.endf");
 * d[3][1].xstable.xs;   // MF3/MT1 cross sections
 * parser.writefile("out.endf", d);
 * ```
 */
export class EndfParser {
  readonly tapeStructure: TapeStructure;
  readonly materialForm: "dict" | "list" | null;
  readonly parseOpts: ParseOpts & { arrayType: ArrayType };
  readonly readOpts: Required<ReadOpts>;
  readonly writeOpts: Required<WriteOpts> & { checkArrays: boolean; ignoreMissingTpid: boolean };
  readonly explainMissingVariable: boolean;
  readonly parsingFuns: ParsingFuns;
  readonly name: string;
  onWarning: WarningHandler | null;
  /** Descriptions of the variables collected from the recipe comments of the last parse or write. */
  variableDescriptions: Dict = {};
  private readonly treeDic: RecipeTreeDict;
  private readonly logger: LevelLogger;
  private sectionLineNumbers: number[] | null = null;
  private engine: Engine;

  constructor(options: EndfParserOptions = {}) {
    const o = options;
    const arrayType = o.arrayType ?? "dict";
    if (!["dict", "list", "list_slow"].includes(arrayType)) {
      throw new RangeError(`invalid arrayType \`${arrayType}\`, must be one of dict, list, list_slow`);
    }
    const materialForm = o.materialForm ?? null;
    if (materialForm !== null && materialForm !== "dict" && materialForm !== "list") {
      throw new RangeError(`materialForm must be null, "dict" or "list", not ${JSON.stringify(materialForm)}`);
    }
    const endfFormat = o.endfFormat ?? "endf6-ext";
    let ts: TapeStructure;
    if (o.tapeStructure !== undefined && o.tapeStructure !== null) ts = TapeStructure.fromSpec(o.tapeStructure);
    else if (o.recipes === undefined || o.recipes === null) ts = getTapeStructure(endfFormat);
    else ts = TapeStructure.fromSpec(null);
    const recipes = o.recipes ?? getRecipeDict(endfFormat);
    checkRecipes(recipes, ts);
    this.tapeStructure = ts;
    this.materialForm = materialForm;
    this.treeDic = new Map();
    for (const [mfs, entry] of Object.entries(recipes)) {
      const mf = Number(mfs);
      if (typeof entry === "string") this.treeDic.set(mf, cachedParseRecipe(entry));
      else {
        const m = new Map<number, Recipe>();
        for (const [mts, text] of Object.entries(entry)) m.set(Number(mts), cachedParseRecipe(text));
        this.treeDic.set(mf, m);
      }
    }
    this.parsingFuns = o.parsingFuns ?? {};
    const width = o.width ?? 11;
    const acceptNonAscii = o.acceptNonAscii ?? true;
    this.parseOpts = {
      ignoreZeroMismatch: o.ignoreZeroMismatch ?? true,
      ignoreNumberMismatch: o.ignoreNumberMismatch ?? false,
      ignoreVarspecMismatch: o.ignoreVarspecMismatch ?? true,
      fuzzyMatching: o.fuzzyMatching ?? false,
      arrayType,
      width,
      acceptNonAscii,
      internalArrayType: "dict",
    };
    this.writeOpts = {
      width,
      abuseSignpos: o.abuseSignpos ?? false,
      skipIntzero: o.skipIntzero ?? false,
      preferNoexp: o.preferNoexp ?? false,
      standardFormOnTie: o.standardFormOnTie ?? false,
      keepE: o.keepE ?? false,
      includeLinenum: o.includeLinenum ?? true,
      checkArrays: o.checkArrays ?? true,
      strictDatatypes: o.strictDatatypes ?? false,
      acceptNonAscii,
      ignoreMissingTpid: o.ignoreMissingTpid ?? false,
    };
    this.readOpts = {
      width,
      acceptSpaces: o.acceptSpaces ?? true,
      ignoreBlankLines: o.ignoreBlankLines ?? false,
      ignoreSendRecords: o.ignoreSendRecords ?? false,
      ignoreMissingTpid: o.ignoreMissingTpid ?? false,
      acceptNanInf: o.acceptNanInf ?? true,
      acceptDExponent: o.acceptDExponent ?? true,
      acceptNonAscii,
      preserveValueStrings: o.preserveValueStrings ?? false,
    };
    this.explainMissingVariable = o.explainMissingVariable ?? true;
    this.onWarning = o.onWarning === undefined ? defaultWarningHandler : o.onWarning;
    instanceCounter += 1;
    this.name = `EndfParserInstance${instanceCounter}`;
    this.logger = new LevelLogger(this.name, o.loglevel ?? LogLevel.WARNING, o.logger);
    this.engine = this.newEngine();
  }

  private newEngine(): Engine {
    return new Engine({
      parseOpts: this.parseOpts,
      readOpts: this.readOpts,
      writeOpts: this.writeOpts,
      logger: this.logger,
      descriptions: this.variableDescriptions,
    });
  }

  /** The form in which a material is returned: "dict" or "list". */
  publicMaterialForm(): "dict" | "list" {
    return this.materialForm ?? this.tapeStructure.materialForm;
  }

  /**
   * Explanation of a variable from the comments of the recipes, available
   * after a parse or write (e.g. `"3/1/AWR"`). Prints it if `stdout`.
   */
  explain(varpath: string | EndfPath | (string | number)[], stdout = true): string | null {
    const p = new EndfPath(varpath as any);
    const els = p.elements.map(String);
    const search = (d: any, level: number): string | null => {
      const key = els[level]!;
      if (level === els.length - 1) {
        return isPlainObject(d) && Object.prototype.hasOwnProperty.call(d, key) && typeof d[key] === "string" ? d[key] : null;
      }
      for (const ps of [key, "*"]) {
        if (isPlainObject(d) && Object.prototype.hasOwnProperty.call(d, ps)) {
          const r = search(d[ps], level + 1);
          if (r !== null) return r;
        }
      }
      return null;
    };
    const result = els.length > 0 ? search(this.variableDescriptions, 0) : null;
    if (stdout) {
      console.log(result ?? `No description for \`${p.toString()}\` available`);
      return result;
    }
    return result;
  }

  /** Parse ENDF-6 data given as a string or an array of lines. */
  parse(lines: string | readonly string[], options: ParseOptions = {}): Material {
    const [result, mismatches] = this.parseAndCollect(lines, options);
    warnToleratedMismatches(mismatches, null, this.onWarning);
    return result;
  }

  /** Parse an ENDF-6 file (read as Latin-1). */
  parsefile(filename: string, options: ParseOptions = {}): Material {
    const content = fs.readFileSync(filename, ENDF_ENCODING);
    const [result, mismatches] = this.parseAndCollect(readLines(content), options);
    warnToleratedMismatches(mismatches, String(filename), this.onWarning);
    return result;
  }

  /** Alias of {@link parsefile}. */
  parseFile(filename: string, options: ParseOptions = {}): Material {
    return this.parsefile(filename, options);
  }

  /** Parse and return the result together with the tolerated mismatches (no warning is issued). */
  parseAndCollect(lines0: string | readonly string[], options: ParseOptions = {}): [Material, ToleratedMismatch[]] {
    const exclude = normalizeSectionSelection(options.exclude, "exclude");
    const include = normalizeSectionSelection(options.include, "include");
    const nofail = options.nofail ?? false;
    checkInput(lines0);
    const lines: readonly string[] = typeof lines0 === "string" ? lines0.split("\n") : lines0;
    const arrayType = this.parseOpts.arrayType;
    this.parseOpts.internalArrayType = arrayType === "list_slow" ? "list" : "dict";
    this.variableDescriptions = {};
    this.engine = this.newEngine();
    const eng = this.engine;
    eng.tracker = null;
    const ts = this.tapeStructure;
    const sectionLineNumbers: number[][] = [];
    const sections = rec.splitMaterial(lines, this.readOpts, sectionLineNumbers, ts);
    const material: MaterialList = sections.map(([, , l]) => l);
    const tolerated: [number, number, number, ToleratedEntry[], number][] = [];
    try {
      sections.forEach(([mf, mt, curlines0], pos) => {
        let curlines = curlines0;
        this.sectionLineNumbers = sectionLineNumbers[pos]!;
        const curCtrl = rec.readCtrl(curlines[0]!, false, this.readOpts);
        if (this.logger.isEnabledFor(LogLevel.INFO)) this.logger.info(`Parsing subsection MF/MT ${mf}/${mt}`);
        const tree = responsibleRecipe(this.treeDic, mf, mt);
        const parsefun = responsibleParsefun(this.parsingFuns, mf, mt);
        const skip = shouldSkipSection(mf, mt, exclude, include);
        const withSend = mf === 0 || ts.send(mf, mt);
        if (parsefun !== null && !skip) {
          try {
            if (withSend) extend(curlines, rec.writeSend(curCtrl, true, false, this.writeOpts));
            const d = parsefun(curlines.join(""));
            Object.assign(d, curCtrl);
            material[pos] = d;
          } catch (exc) {
            throw errorWithMessage(exc, `parsing function for MF=${mf}/MT=${mt} failed with error message:\n${(exc as Error).message}`);
          }
        } else if (tree !== null && !skip) {
          if (withSend) extend(curlines, rec.writeSend(curCtrl, true, false, this.writeOpts));
          eng.reset("read", curlines, null);
          eng.currentPath = [mf, mt];
          eng.annotation = getRecipeAnnotation(tree);
          const arrayForms = new Map<object, Set<string>>();
          eng.arrayForms = eng.annotation !== null ? arrayForms : null;
          eng.arrayWrite = false;
          const sectionTolerated: ToleratedEntry[] = [];
          eng.tolerated = sectionTolerated;
          try {
            eng.initializeWorkingVars(eng.datadic);
            Object.assign(eng.datadic, curCtrl);
            eng.runBody(tree.body);
            if (!withSend) this.checkSectionConsumed(mf, mt, curCtrl.MAT);
            eng.removeWorkingVars(eng.datadic);
            material[pos] = eng.datadic;
            if (sectionTolerated.length > 0) tolerated.push([curCtrl.MAT, mf, mt, sectionTolerated, pos]);
            if (arrayType === "list") {
              arrayDictToList(eng.datadic);
              fillEmptyElements(arrayForms);
            }
          } catch (exc) {
            if (exc instanceof ParserException) {
              if (!nofail) {
                const logstr = eng.logbuffer.displayRecordLogs((ofs) => this.inputLine(ofs));
                throw errorWithMessage(
                  exc,
                  "\nHere is the parser record log until failure:\n\n" + logstr + "Error message: " + exc.message + this.lastRecordHint(),
                );
              }
            } else {
              throw exc;
            }
          } finally {
            eng.tolerated = null;
          }
        } else {
          curlines = curlines.map((line) => line.replace(/[\r\n]+$/, "") + "\n");
          material[pos] = curlines;
        }
      });
    } finally {
      this.sectionLineNumbers = null;
    }
    const mismatches: ToleratedMismatch[] = [];
    for (const [mat, mf, mt, entries, pos] of tolerated) {
      const sl = sectionLineNumbers[pos]!;
      for (const e of entries) {
        mismatches.push({
          mat,
          mf,
          mt,
          field: e.field,
          variable: e.variable,
          kind: e.kind,
          line: sl[Math.min(e.line, sl.length - 1)]! + 1,
          expected: e.expected,
          found: e.found,
          expectedIsInt: e.expectedIsInt,
          foundIsInt: e.foundIsInt,
        });
      }
    }
    const result: Material = this.publicMaterialForm() === "dict" ? toDictForm(material) : material;
    return [result, mismatches];
  }

  private checkSectionConsumed(mf: number, mt: number, mat: number): void {
    const eng = this.engine;
    let ofs = eng.ofs;
    while (ofs < eng.lines.length && rec.isBlankLine(eng.lines[ofs]!)) ofs += 1;
    if (ofs < eng.lines.length) {
      throw new UnexpectedControlRecordError(
        `Unexpected record after the end of section MF=${mf}/MT=${mt} of MAT=${mat}: the tape structure has no SEND ` +
          "record after this section, which ends with the last record of its recipe, in control record of line " +
          `${this.inputLine(ofs)}.`,
      );
    }
  }

  private inputLine(ofs: number): number {
    const numbers = this.sectionLineNumbers;
    if (!numbers || numbers.length === 0) return ofs + 1;
    if (ofs < numbers.length) return numbers[ofs]! + 1;
    return numbers[numbers.length - 1]! + 2 + ofs - numbers.length;
  }

  private lastRecordHint(): string {
    const q = this.engine.logbuffer.getQueue();
    if (q.length === 0) return "";
    const ofs = q[q.length - 1]!.ofs;
    if (!(ofs >= 0 && ofs < this.engine.lines.length)) return "";
    return longLineHint(this.engine.lines[ofs]!, this.inputLine(ofs));
  }

  /** Write a material (nested or list form) to an array of ENDF-6 lines (without line endings). */
  write(endfDict: Material | { unwrap(): any }, options: WriteOptions = {}): string[] {
    const exclude = normalizeSectionSelection(options.exclude, "exclude");
    const include = normalizeSectionSelection(options.include, "include");
    const ts = this.tapeStructure;
    const zeroAsBlank = options.zeroAsBlank ?? ts.endRecordFill === "blank";
    let data: any = endfDict;
    if (data !== null && typeof data === "object" && typeof data.unwrap === "function") data = data.unwrap();
    const givenAsList = isListForm(data);
    if (givenAsList) data = (data as any[]).map((s) => (s && typeof s.unwrap === "function" ? s.unwrap() : s));
    const arrayType = this.parseOpts.arrayType;
    const inListMode = arrayType === "list" || arrayType === "list_slow";
    const keys = givenAsList ? null : dictFormKeys(data as MaterialDict);
    const sections = toListForm(data);
    const labels = checkMaterial(sections, ts, givenAsList, keys);
    this.parseOpts.internalArrayType = inListMode ? "list" : "dict";
    this.variableDescriptions = {};
    this.engine = this.newEngine();
    const eng = this.engine;
    eng.zeroAsBlank = zeroAsBlank;
    eng.reset("write", null, {});
    const lines: string[] = [];
    let lastMf: number | null = null;
    let foundTpid = false;
    let lastCtrlDic: Dict = {};
    for (let i = 0; i < sections.length; i++) {
      const section = sections[i]!;
      const [, mf, mt] = labels[i]!;
      if (mf === 0 && mt === 0) foundTpid = true;
      if (shouldSkipSection(mf, mt, exclude, include)) continue;
      if (lastMf !== null && mf !== lastMf && lastMf !== 0 && ts.fend(lastMf)) {
        extend(lines, rec.writeFend(lastCtrlDic, true, zeroAsBlank, this.writeOpts));
      }
      const withSend = mf !== 0 && ts.send(mf, mt);
      const tree = responsibleRecipe(this.treeDic, mf, mt);
      if (tree !== null && isPlainObject(section)) {
        eng.reset("write", [], section);
        eng.tracker = null;
        if (this.writeOpts.checkArrays) eng.enableTracking(section);
        eng.currentPath = [mf, mt];
        eng.annotation = inListMode ? getRecipeAnnotation(tree) : null;
        eng.arrayForms = inListMode && eng.annotation !== null ? new Map() : null;
        eng.arrayWrite = true;
        try {
          eng.initializeWorkingVars(eng.datadic);
          eng.runBody(tree.body);
          eng.removeWorkingVars(eng.datadic);
        } catch (exc) {
          this.cleanupWorkingVars(section);
          const logstr = eng.logbuffer.displayReducedRecordLogs();
          let errmsg =
            "\nHere is the parser record log until failure:\n" +
            "--------------------------------------------\n" +
            logstr +
            "\nError message: " +
            (exc instanceof Error ? exc.message : String(exc));
          if ((exc instanceof VariableNotFoundError || exc instanceof MissingSectionError) && this.explainMissingVariable) {
            let varpath: EndfPath;
            let eltype: string;
            if (exc instanceof VariableNotFoundError) {
              varpath = new EndfPath(eng.currentPath).concat(exc.varname);
              eltype = "variable";
            } else {
              varpath = new EndfPath(eng.currentPath).concat(exc.sectionName);
              eltype = exc.sectionType;
            }
            const explanation = this.explain(varpath, false) ?? "No explanation available";
            const header = `Explanation of missing ${eltype} \`${varpath.toString()}\``;
            errmsg += "\n\n" + header + "\n" + "-".repeat(header.length) + "\n" + explanation;
          }
          throw errorWithMessage(exc, errmsg);
        }
        eng.finishTracking(section);
        let curlines = withSend ? eng.lines.slice(0, -1) : eng.lines;
        curlines = rec.addLinenumbersToSection(curlines, this.writeOpts);
        if (withSend) curlines.push(eng.lines[eng.lines.length - 1]!);
        extend(lines, curlines);
        lastCtrlDic = rec.getCtrl(section, true);
      } else {
        if (!Array.isArray(section)) {
          throw new EndfParserpyError(`no recipe for the parsed section MF=${mf}/MT=${mt}`);
        }
        const curlines0 = section.map((l) => (typeof l === "string" ? l : Buffer.from(l as any).toString("latin1")));
        const acceptNonAscii = this.writeOpts.acceptNonAscii;
        curlines0.forEach((l, k) => {
          if (!acceptNonAscii || !/^[\x00-\x7f]*$/.test(l)) checkVerbatimLine(l, k + 1, mf, mt, acceptNonAscii);
        });
        checkVerbatimLabels(curlines0, mf, mt);
        const curlines = rec.addLinenumbersToSection(curlines0, this.writeOpts);
        extend(lines, curlines);
        lastCtrlDic = rec.readCtrl(lines[lines.length - 1]!, false, this.readOpts);
        if (withSend) extend(lines, rec.writeSend(lastCtrlDic, true, zeroAsBlank, this.writeOpts));
      }
      lastMf = mf;
    }
    if (lastMf !== null && lastMf !== 0 && ts.fend(lastMf)) {
      extend(lines, rec.writeFend(lastCtrlDic, true, zeroAsBlank, this.writeOpts));
    }
    if (exclude === null && include === null && !this.writeOpts.ignoreMissingTpid && !foundTpid) {
      throw new EndfParserpyError(
        "no tape identification (TPID) record written: the dictionary does not contain an MF=0/MT=0 section. " +
          "Add this section or set the option ignoreMissingTpid: true to write data without a tape head",
      );
    }
    extend(lines, rec.writeMend(true, zeroAsBlank, this.writeOpts));
    extend(lines, rec.writeTend(true, zeroAsBlank, this.writeOpts));
    this.parseOpts.internalArrayType = "dict";
    return lines;
  }

  /** Remove working variables left in the data after a failed write. */
  private cleanupWorkingVars(section: Dict): void {
    const seen = new Set<object>();
    const walk = (d: any): void => {
      if (d === null || typeof d !== "object" || seen.has(d)) return;
      seen.add(d);
      if (!Array.isArray(d)) {
        if (d.__abbrevs instanceof Set) for (const a of d.__abbrevs) delete d[a];
        delete d.__abbrevs;
        delete d.__startidcs;
        delete d.__up;
      }
      for (const v of Object.values(d)) walk(v);
    };
    walk(section);
  }

  /** Write a material to a file; refuses to overwrite an existing file unless `overwrite`. */
  writefile(filename: string, endfDict: Material, options: WriteFileOptions = {}): void {
    if (fs.existsSync(filename) && !options.overwrite) {
      const e = new Error(
        `file ${filename} already exists. Change overwrite option to true if you really want to overwrite this file.`,
      );
      e.name = "FileExistsError";
      throw e;
    }
    const lines = this.write(endfDict, options);
    writeViaTemporaryFile(filename, Buffer.from(lines.join("\n"), ENDF_ENCODING));
  }

  /** Alias of {@link writefile}. */
  writeFile(filename: string, endfDict: Material, options: WriteFileOptions = {}): void {
    this.writefile(filename, endfDict, options);
  }
}

/** Alias of {@link EndfParser}, the name of the class in endf-parserpy. */
export { EndfParser as EndfParserPy };
