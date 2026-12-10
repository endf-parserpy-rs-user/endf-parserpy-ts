/**
 * The recipe interpreter: executes a parsed ENDF recipe in read mode (lines
 * to data) or write mode (data to lines).
 *
 * Port of the interpreter of endf-parserpy (endf_parser.py,
 * endf_mappings.py, endf_mapping_core.py, endf_mapping_utils.py,
 * meta_control_utils.py and lookahead_management.py). Changes made during a
 * lookahead are recorded in an undo journal and rolled back afterwards
 * (instead of the copy-on-write wrappers of the Python version).
 */
import {
  AbbreviationNameCollisionError,
  IndexError,
  KeyError,
  IndexVariableNotFoundError,
  InconsistentSectionBracketsError,
  InvalidIntegerError,
  LoopVariableError,
  MissingSectionError,
  MoreListElementsExpectedError,
  NumberMismatchError,
  SeveralUnboundVariablesError,
  SizeMismatchError,
  StopException,
  UnavailableIndexError,
  UnconsumedListElementsError,
  UnexpectedControlRecordError,
  VariableInDenominatorError,
  VariableNotFoundError,
} from "../errors.js";
import { fixedVectorLength, type IndexSpec, type RecipeAnnotation } from "./arrayAnnotation.js";
import type {
  BoolExpr,
  Expr,
  FieldExpr,
  ForStmt,
  IfStmt,
  ListItem,
  ListRecord,
  RecordNode,
  RepeatStmt,
  SectionStmt,
  Stmt,
  Tab1Record,
  Tab2Record,
  TextRecord,
  VarRef,
} from "../recipe/ast.js";
import { exprVarNames } from "../recipe/ast.js";
import { EndfFloat, mathAllclose, toNumber } from "../utils/endfFloat.js";
import { checkTextValue } from "../utils/textEncoding.js";
import { BODY_FIELD, plainValue, type MismatchKind } from "../utils/tolerated.js";
import type { ReadOpts, WriteOpts } from "./fortran.js";
import { LevelLogger, LogLevel, RingBuffer } from "./logging.js";
import { floatRepr, intStr } from "./pyformat.js";
import {
  compareValues,
  isExact,
  numEquals,
  numOp,
  Rational,
  scalarOp,
  toFloat,
  toPlainNumber,
  type Num,
} from "./rational.js";
import * as rec from "./records.js";
import { extend } from "../utils/arrays.js";

export type Dict = Record<string, any>;

/** An abbreviation `NAME := expr` stored in the data dictionary while it is in scope. */
export class Abbrev {
  constructor(readonly expr: Expr) {}
}

/** Linear form [value, coefficient, unknown variable] of an expression. */
type LF = [any, any, VarRef | null];

export interface ParseOpts {
  ignoreZeroMismatch: boolean;
  ignoreNumberMismatch: boolean;
  ignoreVarspecMismatch: boolean;
  fuzzyMatching: boolean;
  width: number;
  acceptNonAscii: boolean;
  /** "dict": arrays are objects with integer keys; "list": arrays (start index shifted to 0) */
  internalArrayType: "dict" | "list";
}

/** Entry of a tolerated mismatch: kind, field, variable, line (section-local), expected, found. */
export type ToleratedEntry = {
  kind: MismatchKind;
  field: string;
  variable: string | null;
  line: number;
  expected: number | number[];
  found: number | number[];
  expectedIsInt: boolean;
  foundIsInt: boolean;
};

const INT_FIELDS = new Set(["L1", "L2", "N1", "N2", "II", "JJ"]);
const HAS = Object.prototype.hasOwnProperty;
function has(obj: any, key: string | number): boolean {
  return obj !== null && typeof obj === "object" && HAS.call(obj, key);
}
function isContainer(x: unknown): x is object {
  return x !== null && typeof x === "object" && !(x instanceof EndfFloat) && !(x instanceof Abbrev) && !(x instanceof Set) && !(x instanceof Rational);
}
function isIntKey(k: string): boolean {
  return /^-?\d+$/.test(k);
}

/** Python-like str() of a value for messages. */
export function pyStr(v: unknown): string {
  if (typeof v === "number") return Number.isInteger(v) && !Object.is(v, -0) ? intStr(v) : floatRepr(v);
  if (v instanceof Rational) return v.toString();
  if (v instanceof EndfFloat) return floatRepr(v.valueOf());
  if (Array.isArray(v)) return "[" + v.map(pyStr).join(", ") + "]";
  if (typeof v === "string") return v;
  return String(v);
}

function pyFloatStr(v: unknown): string {
  if (typeof v === "number") return floatRepr(v);
  return pyStr(v);
}

function isZero(x: unknown): boolean {
  return typeof x === "number" && x === 0;
}

/** Round half to even (Python's round()). */
function roundHalfEven(x: number): number {
  const r = Math.round(x);
  if (Math.abs(x % 1) === 0.5 && r % 2 !== 0) return r - 1;
  return r;
}

function toIntegerSolution(val: Num, castInt: boolean): number {
  if (typeof val === "number" && Number.isInteger(val)) return val;
  if (val instanceof Rational) {
    if (castInt) {
      throw new InvalidIntegerError(`the solution ${val.toString()} of the equation for an integer variable is not an integer`);
    }
    return val.toNumber();
  }
  const v = val as number;
  const rounded = roundHalfEven(v);
  if (Math.abs(v - rounded) <= Math.max(1e-6, 1e-12 * Math.abs(v))) return rounded;
  if (castInt) {
    throw new InvalidIntegerError(`the solution ${floatRepr(v)} of the equation for an integer variable is not an integer`);
  }
  return v;
}

/** Exact value of a decimal literal operand (through parentheses and negation), or null. */
function decimalLiteralValue(e: Expr): Num | null {
  let sign = 1;
  for (;;) {
    if (e.k === "num") return sign === 1 ? e.exact : scalarOp(e.exact, -1, "*");
    if (e.k === "neg") {
      sign = -sign;
      e = e.e;
      continue;
    }
    if (e.k === "paren") {
      e = e.e;
      continue;
    }
    return null;
  }
}

function arithNumber(a: any): any {
  if (a instanceof EndfFloat) return a.valueOf();
  if (Array.isArray(a)) return a.map((z) => (z instanceof EndfFloat ? z.valueOf() : z));
  return a;
}

function arithOperand(e: Expr, v: LF): LF {
  const lit = decimalLiteralValue(e);
  if (lit !== null) return [lit, 0, null];
  return [arithNumber(v[0]), v[1], v[2]];
}

function createVariableExistsErrorMsg(varname: string, prev: string, cur: string): string {
  return (
    "If the same variable appears in several record specifications " +
    "in the ENDF recipe, the corresponding values " +
    "in the ENDF file must be so that the variable evaluates to the " +
    `same value. This is not the case for ${varname} which previously ` +
    `was determined to be ${prev} but in the present ` +
    `record would be determined to be ${cur}. Either the ENDF recipe ` +
    "is wrong or the ENDF file contains inconsistent data. Note that " +
    `${varname} may be an array, in which case this statement would ` +
    "apply to one of the variables in that array"
  );
}

function wrongValueMsg(realval: string, expval: string, sourcekey: string): string {
  return `Expected ${expval} in the ENDF file but got ${realval}. The value was encountered in a source field named ${sourcekey}`;
}

function fieldInconsistencyMsg(exprstr: string, singleVar: boolean, expval: string, realval: string, sourcekey: string): string {
  const msg = wrongValueMsg(realval, expval, sourcekey) + ". ";
  if (singleVar) return msg + createVariableExistsErrorMsg(exprstr, expval, realval);
  return (
    msg +
    `The expression ${exprstr} in the ENDF recipe evaluates to ${expval} ` +
    "with the values of its variables determined before. Either the " +
    "ENDF recipe is wrong or the ENDF file contains inconsistent data"
  );
}

function sizeMismatchMsg(realval: unknown, expval: unknown, sourcekey: string): string {
  let s = "Attempted to associate ";
  s += Array.isArray(realval) ? `an array (${sourcekey}) of length ${realval.length} ` : `a single value (${sourcekey}) `;
  s += "in an ENDF record with a variable that is already associated with ";
  s += Array.isArray(expval) ? `an array of different length ${expval.length}.` : `with a scalar value (${pyStr(expval)})`;
  return s;
}

/** Tracks which elements of arrays were accessed while writing (option checkArrays). */
class AccessTracker {
  readonly accessed = new WeakMap<object, Set<string>>();
  readonly reached = new WeakSet<object>();
  constructor(root: object) {
    this.reached.add(root);
  }
  reach(parent: object, key: string | number, child: unknown): void {
    if (!isContainer(child) || !this.reached.has(parent)) return;
    const k = String(key);
    if (typeof key === "number" || isIntKey(k) || !k.startsWith("__")) this.reached.add(child);
  }
  access(container: object, key: string | number): void {
    if (!this.reached.has(container)) return;
    let s = this.accessed.get(container);
    if (s === undefined) {
      s = new Set();
      this.accessed.set(container, s);
    }
    s.add(String(key));
  }
  verify(obj: any, path = ""): void {
    const acc = this.accessed.get(obj);
    const keys = Array.isArray(obj) ? obj.map((_, i) => String(i)) : Object.keys(obj);
    if (acc !== undefined && acc.size > 0) {
      for (const k of keys) {
        if ((Array.isArray(obj) || isIntKey(k)) && !acc.has(k) && !isEmptyArray(obj[k])) {
          throw new IndexError(`The content of ${path}/${k} was not accessed`);
        }
      }
    }
    for (const k of keys) {
      const child = obj[k];
      if (isContainer(child) && this.reached.has(child) && !k.startsWith("__")) this.verify(child, `${path}/${k}`);
    }
  }
}

function isEmptyArray(obj: unknown): boolean {
  if (!isContainer(obj)) return false;
  const values = Array.isArray(obj) ? obj : Object.values(obj);
  return values.every(isEmptyArray);
}

type JournalEntry = [obj: any, key: string | number, had: boolean, old: any] | ["setadd", Set<string>, string] | ["setdel", Set<string>, string];

export interface EngineOptions {
  parseOpts: ParseOpts;
  readOpts: ReadOpts;
  writeOpts: WriteOpts;
  logger: LevelLogger;
  /** collector of the variable descriptions of `# var NAME: ...` comments */
  descriptions: Dict;
}

/** State and execution of a recipe on one section. */
export class Engine {
  datadic: Dict = {};
  loopVars = new Map<string, number>();
  lines: string[] = [];
  ofs = 0;
  rwmode: "read" | "write" = "read";
  logbuffer = new RingBuffer(20);
  currentPath: (string | number)[] = [];
  zeroAsBlank = false;
  ignoreAllMismatches = false;
  tolerated: ToleratedEntry[] | null = null;
  tracker: AccessTracker | null = null;
  private journal: JournalEntry[] | null = null;
  /** array annotation of the recipe being processed (null: none) */
  annotation: RecipeAnnotation | null = null;
  /** variables with elements created before loops, per (sub)section dict; null: disabled */
  arrayForms: Map<object, Set<string>> | null = null;
  /** writing: only the start indices of arrays are registered */
  arrayWrite = false;
  readonly parseOpts: ParseOpts;
  readonly readOpts: ReadOpts;
  readonly writeOpts: WriteOpts;
  readonly logger: LevelLogger;
  readonly descriptions: Dict;

  constructor(opts: EngineOptions) {
    this.parseOpts = opts.parseOpts;
    this.readOpts = opts.readOpts;
    this.writeOpts = opts.writeOpts;
    this.logger = opts.logger;
    this.descriptions = opts.descriptions;
  }

  reset(rwmode: "read" | "write", lines: string[] | null, datadic: Dict | null): void {
    this.loopVars = new Map([["__ofs", 0]]);
    this.datadic = datadic ?? {};
    this.lines = lines ?? [];
    this.rwmode = rwmode;
    this.ofs = 0;
    this.logbuffer = new RingBuffer(20);
    this.currentPath = [];
    this.journal = null;
    this.ignoreAllMismatches = false;
  }

  enableTracking(root: Dict): void {
    this.tracker = new AccessTracker(root);
  }

  /** Stop tracking and check that all array elements were accessed. */
  finishTracking(root: Dict): void {
    const t = this.tracker;
    this.tracker = null;
    if (t !== null) t.verify(root);
  }

  // ------------------------------------------------------------ mutations

  private set(obj: any, key: string | number, value: any): void {
    if (this.journal !== null) this.journal.push([obj, key, HAS.call(obj, key), obj[key]]);
    obj[key] = value;
  }

  private del(obj: any, key: string | number): void {
    if (this.journal !== null) this.journal.push([obj, key, HAS.call(obj, key), obj[key]]);
    delete obj[key];
  }

  private setdefault(obj: any, key: string | number, value: any): any {
    if (HAS.call(obj, key)) return obj[key];
    this.set(obj, key, value);
    return value;
  }

  private listSet(lst: any[], idx: number, value: any): void {
    if (idx < 0 || idx > lst.length) throw new IndexError("Index out of range");
    this.set(lst, idx, value);
  }

  private listSetdefault(lst: any[], idx: number, value: any): any {
    if (idx < 0 || idx > lst.length) throw new IndexError("Index out of range");
    if (idx === lst.length) this.set(lst, idx, value);
    return lst[idx];
  }

  private abbrevAdd(s: Set<string>, name: string): void {
    if (s.has(name)) return;
    if (this.journal !== null) this.journal.push(["setadd", s, name]);
    s.add(name);
  }

  private abbrevDiscard(s: Set<string>, name: string): void {
    if (!s.has(name)) return;
    if (this.journal !== null) this.journal.push(["setdel", s, name]);
    s.delete(name);
  }

  private rollback(journal: JournalEntry[]): void {
    for (let i = journal.length - 1; i >= 0; i--) {
      const e = journal[i]!;
      if (e[0] === "setadd") (e[1] as Set<string>).delete(e[2] as string);
      else if (e[0] === "setdel") (e[1] as Set<string>).add(e[2] as string);
      else {
        const [obj, key, had, old] = e as [any, string | number, boolean, any];
        if (Array.isArray(obj) && !had) {
          if (Number(key) === obj.length - 1) obj.length = Number(key);
          else delete obj[key as number];
        } else if (had) obj[key] = old;
        else delete obj[key];
      }
    }
  }

  // ------------------------------------------------------- working vars

  initializeWorkingVars(datadic: Dict): void {
    this.set(datadic, "__abbrevs", new Set<string>());
    this.set(datadic, "__startidcs", {});
  }

  removeWorkingVars(datadic: Dict): void {
    const abbrevs: Set<string> = datadic.__abbrevs;
    for (const a of [...abbrevs]) this.del(datadic, a);
    this.del(datadic, "__abbrevs");
    this.del(datadic, "__startidcs");
  }

  // ------------------------------------------- creation of array elements

  private indexValues(specs: IndexSpec[], datadic: Dict): number[] {
    return specs.map((q) => {
      if (typeof q === "string") {
        const v = this.loopVars.get(q);
        if (v === undefined) throw new KeyError(q);
        return v as number;
      }
      return this.getIndexValue(q, datadic, true);
    });
  }

  private createElement(datadic: Dict, varname: string, idcs0: number[]): boolean {
    if (this.parseOpts.internalArrayType === "list") {
      const idcs = this.shiftIndices(varname, idcs0, datadic);
      let cur: any = this.setdefault(datadic, varname, []);
      for (const idx of idcs) cur = this.listSetdefault(cur, idx, []);
      return true;
    }
    let cur: any = datadic[varname];
    if (cur === undefined || cur === null) {
      cur = {};
      this.set(datadic, varname, cur);
    }
    for (const idx of idcs0) {
      if (!isPlainDict(cur)) return false;
      let nxt = cur[idx];
      if (nxt === undefined || nxt === null) {
        nxt = {};
        this.set(cur, idx, nxt);
      }
      cur = nxt;
    }
    return true;
  }

  private loopLimit(e: Expr, datadic: Dict): number {
    return Math.trunc(toFloat(this.evalWithoutUnknown(e, datadic)));
  }

  /** Create the elements of nested arrays filled by a loop (see arrayAnnotation). */
  private arrayLoopActions(loopNode: object, datadic: Dict): void {
    if (this.inLookahead() || this.annotation === null) return;
    const a = this.annotation.get(loopNode);
    if (a === undefined) return;
    const forms = this.arrayForms!;
    let kinds = forms.get(datadic);
    if (kinds === undefined) forms.set(datadic, (kinds = new Set()));
    for (const prep of a.prepare) {
      const idcs = this.indexValues(prep.specs, datadic);
      if (this.arrayWrite) {
        if (this.parseOpts.internalArrayType === "list") this.shiftIndices(prep.varname, idcs, datadic);
        continue;
      }
      this.createElement(datadic, prep.varname, idcs);
      kinds.add(prep.varname);
    }
    if (this.arrayWrite) return;
    for (const b of a.blocks) {
      if (b.specs.length === 0) continue;
      const limits = b.loops.map((l) => [this.loopLimit(l.start, datadic), this.loopLimit(l.stop, datadic)] as const);
      const shape = limits.map(([s, e]) => Math.max(0, e - s + 1));
      if (b.vectorArg !== null) {
        shape.push(fixedVectorLength(toFloat(this.evalWithoutUnknown(b.vectorArg, datadic))));
      }
      if (shape.every((x) => x !== 0)) continue;
      const idcs = this.indexValues(b.specs, datadic);
      if (!this.createElement(datadic, b.varname, idcs)) continue;
      const dims = shape.slice(0, shape.indexOf(0));
      const firsts = limits.map((l) => l[0]);
      const rec = (prefix: number[]): void => {
        if (prefix.length === dims.length) {
          if (prefix.length > 0) this.createElement(datadic, b.varname, [...idcs, ...prefix.map((p, i) => firsts[i]! + p)]);
          return;
        }
        for (let i = 0; i < dims[prefix.length]!; i++) rec([...prefix, i]);
      };
      rec([]);
    }
  }

  private shiftIndices(varname: string, idcs: number[], datadic: Dict): number[] {
    const startidcs = this.setdefault(datadic, "__startidcs", {});
    let info = this.setdefault(startidcs, varname, {});
    const out: number[] = [];
    for (const idx of idcs) {
      const shift = this.setdefault(info, "start_index", idx) as number;
      info = this.setdefault(info, idx, {});
      out.push(idx - shift);
    }
    return out;
  }

  // ------------------------------------------------------------ lookahead

  private inLookahead(): boolean {
    return this.loopVars.has("__lookahead");
  }

  shouldProceed(actionType: "endf" | "meta" | "unspecified"): boolean {
    const la = this.loopVars.get("__lookahead");
    if (la !== undefined) {
      if (la === 0) return false;
      if (actionType === "endf") this.loopVars.set("__lookahead", la - 1);
    }
    return true;
  }

  // ------------------------------------------------------ variable access

  private getItem(d: Dict, key: string | number): any {
    const v = d[key];
    if (this.tracker !== null) {
      if (typeof key === "number" || isIntKey(String(key))) this.tracker.access(d, key);
      this.tracker.reach(d, key, v);
    }
    return v;
  }

  private loopVarConflict(name: string): never {
    throw new LoopVariableError(
      `the variable ${name} is both a loop variable and a record variable, which is forbidden, check the recipe`,
    );
  }

  getIndexValue(e: Expr, datadic: Dict, lookUp: boolean): number {
    if (e.k === "var" && e.indices === null) {
      const lv = this.loopVars.get(e.name);
      if (lv !== undefined) {
        if (has(datadic, e.name)) this.loopVarConflict(e.name);
        return lv;
      }
    }
    let val: any;
    try {
      val = this.evalWithoutUnknown(e, datadic, lookUp);
    } catch (exc) {
      if (exc instanceof VariableNotFoundError && !(exc instanceof IndexVariableNotFoundError)) {
        throw exc.toIndexError();
      }
      throw exc;
    }
    const f = toFloat(val);
    if (!Number.isFinite(f) || Math.trunc(f) !== f) {
      throw new InvalidIntegerError(`Numbers in index specifications must be integer but here we got ${pyStr(val)}.`);
    }
    return f;
  }

  private getArrayValue(varname: string, indices: Expr[], datadic: Dict, raiseIfMissing: boolean): any {
    const arrayObj = this.getItem(datadic, varname);
    let idcs = indices.map((q) => this.getIndexValue(q, datadic, true));
    if (this.parseOpts.internalArrayType === "list") {
      idcs = this.shiftIndices(varname, idcs, datadic);
      let cur = arrayObj;
      for (const idx of idcs) {
        if (Array.isArray(cur) && idx >= 0 && idx < cur.length) {
          if (this.tracker !== null) this.tracker.access(cur, idx);
          const nxt = cur[idx];
          if (this.tracker !== null) this.tracker.reach(cur, idx, nxt);
          cur = nxt;
        } else if (!raiseIfMissing) return undefined;
        else throw new UnavailableIndexError(`index ${idx} does not exist in array ${varname}`);
      }
      return cur;
    }
    let cur = arrayObj;
    for (const idx of idcs) {
      if (Array.isArray(cur) || ArrayBuffer.isView(cur)) {
        throw new UnavailableIndexError(
          `the array ${varname} is a \`list\`, but writing with arrayType "dict" (the default) expects a dict ` +
            'for each array: data parsed with arrayType "list" must be written with the same arrayType, ' +
            'e.g. with new EndfParser({ arrayType: "list" })',
        );
      }
      if (has(cur, idx)) {
        cur = this.getItem(cur, idx);
      } else {
        if (this.tracker !== null && isContainer(cur)) this.tracker.access(cur, idx);
        if (!raiseIfMissing) return undefined;
        throw new UnavailableIndexError(`index ${idx} does not exist in array ${varname}`);
      }
    }
    return cur;
  }

  private setArrayValue(varname: string, indices: Expr[], value: any, datadic: Dict): void {
    if (this.parseOpts.internalArrayType !== "list") {
      let cur = this.setdefault(datadic, varname, {});
      for (let i = 0; i < indices.length - 1; i++) {
        const idx = this.getIndexValue(indices[i]!, datadic, true);
        cur = this.setdefault(cur, idx, {});
      }
      const idx = this.getIndexValue(indices[indices.length - 1]!, datadic, true);
      this.set(cur, idx, value);
      return;
    }
    let idcs = indices.map((q) => this.getIndexValue(q, datadic, true));
    idcs = this.shiftIndices(varname, idcs, datadic);
    let cur = this.setdefault(datadic, varname, []);
    for (const idx of idcs.slice(0, -1)) cur = this.listSetdefault(cur, idx, []);
    this.listSet(cur, idcs[idcs.length - 1]!, value);
  }

  /**
   * Value of a variable; `undefined` if missing (unless raiseIfMissing).
   * Abbreviations are evaluated if evalAbbrev.
   */
  getVarval(v: VarRef, datadic: Dict, lookUp = true, evalAbbrev = true, raiseIfMissing = false): any {
    const name = v.name;
    let inD = has(datadic, name);
    const lv = this.loopVars.get(name);
    if (lv !== undefined) {
      if (inD) this.loopVarConflict(name);
      return lv;
    }
    const orig = datadic;
    let d = datadic;
    while (!inD && has(d, "__up") && lookUp) {
      d = d.__up;
      inD = has(d, name);
    }
    if (!inD) {
      if (raiseIfMissing) throw new VariableNotFoundError(`variable ${name} not found`, name);
      return undefined;
    }
    let val: any;
    if (v.indices === null) {
      val = this.getItem(d, name);
    } else {
      val = this.getArrayValue(name, v.indices, d, raiseIfMissing);
      if (val === undefined || val === null) return undefined;
    }
    if (evalAbbrev && val instanceof Abbrev) return this.evalWithoutUnknown(val.expr, orig, lookUp);
    return val;
  }

  private setVarval(v: VarRef, datadic: Dict, value: any): void {
    if (v.indices === null) this.set(datadic, v.name, value);
    else this.setArrayValue(v.name, v.indices, value, datadic);
  }

  // ------------------------------------------------------- expressions

  evalWithoutUnknown(e: Expr, datadic: Dict | null, lookUp = true, castInt = true): any {
    return this.evalExpr(e, datadic, lookUp, castInt, false)[0];
  }

  evalExpr(e: Expr, datadic: Dict | null, lookUp = true, castInt = true, acceptMissing = true): LF {
    switch (e.k) {
      case "var": {
        if (datadic === null) return [0, 1, e];
        const val = this.getVarval(e, datadic, lookUp, false, !acceptMissing);
        if (val === undefined) return [0, 1, e];
        if (val instanceof Abbrev) return this.evalExpr(val.expr, datadic, lookUp, castInt, acceptMissing);
        return [val, 0, null];
      }
      case "num":
        return [e.value, 0, null];
      case "paren":
        return this.evalExpr(e.e, datadic, lookUp, castInt, acceptMissing);
      case "inconsistent":
        return this.evalExpr(e.v, datadic, lookUp, castInt, acceptMissing);
      case "neg": {
        let v = this.evalExpr(e.e, datadic, lookUp, castInt, acceptMissing);
        v = arithOperand(e.e, v);
        return [numOp(v[0], -1, "*"), scalarOp(v[1], -1, "*"), v[2]];
      }
      case "bin": {
        let v1 = this.evalExpr(e.l, datadic, lookUp, castInt, acceptMissing);
        let v2 = this.evalExpr(e.r, datadic, lookUp, castInt, acceptMissing);
        v1 = arithOperand(e.l, v1);
        v2 = arithOperand(e.r, v2);
        switch (e.op) {
          case "*":
            if (!isZero(v1[1]) && !isZero(v2[1])) {
              throw new SeveralUnboundVariablesError("More than one unassigned variables must not appear in an expression.");
            }
            if (isZero(v1[1])) return [numOp(v1[0], v2[0], "*"), numOp(v1[0], v2[1], "*"), v2[2]];
            return [numOp(v1[0], v2[0], "*"), numOp(v1[1], v2[0], "*"), v1[2]];
          case "/":
            if (!isZero(v2[1])) {
              throw new VariableInDenominatorError("A variable name must not appear in the denominator of an expression.");
            }
            return [numOp(v1[0], v2[0], "/"), numOp(v1[1], v2[0], "/"), v1[2]];
          case "%":
            if (!isZero(v1[1]) || !isZero(v2[1])) {
              throw new SeveralUnboundVariablesError(
                "Both x and y in the operation x % y (modulo) must be known values. However, unbound variables" +
                  "are present in the expressions corresponding to x or y.",
              );
            }
            return [numOp(v1[0], v2[0], "%"), 0, null];
          case "+":
          case "-": {
            if (!isZero(v1[1]) && !isZero(v2[1])) {
              throw new SeveralUnboundVariablesError("More than one unassigned variable must not appear in an expression.");
            }
            const vexpr = !isZero(v1[1]) ? v1[2] : v2[2];
            return [numOp(v1[0], v2[0], e.op), numOp(v1[1], v2[1], e.op), vexpr];
          }
        }
      }
    }
    throw new Error("unreachable");
  }

  /** Whether a field expression contains a variable (abbreviations resolved). */
  private fieldContainsVariable(e: Expr, datadic: Dict): boolean {
    const abbrevs: Set<string> | undefined = datadic.__abbrevs;
    if (abbrevs === undefined || abbrevs.size === 0) return exprVarNames(e).length > 0;
    const walk = (x: Expr): boolean => {
      switch (x.k) {
        case "var":
          if (x.indices === null && abbrevs.has(x.name)) {
            const a = datadic[x.name];
            return a instanceof Abbrev ? this.fieldContainsVariable(a.expr, datadic) : true;
          }
          return true;
        case "inconsistent":
          return walk(x.v);
        case "neg":
        case "paren":
          return walk(x.e);
        case "bin":
          return walk(x.l) || walk(x.r);
        case "num":
          return false;
      }
    };
    return walk(e);
  }

  // ------------------------------------------------------------ mapping

  private mapRecordHelper(fields: FieldExpr[], keys: readonly string[], recordDic: Dict, datadic: Dict): Dict {
    if (this.rwmode === "read") {
      let tries = 3;
      while (tries > 0) {
        try {
          return this.mapRecordToData(keys, recordDic, fields, datadic);
        } catch (e) {
          if (!(e instanceof SeveralUnboundVariablesError)) throw e;
          tries -= 1;
        }
      }
      throw new SeveralUnboundVariablesError("Found several unbound variables");
    }
    for (let i = 0; i < keys.length && i < fields.length; i++) {
      const val = this.evalWithoutUnknown(fields[i]!.expr, datadic, false, false);
      recordDic[keys[i]!] = toPlainNumber(val);
    }
    return recordDic;
  }

  private mapRecordToData(keys: readonly string[], recordDic: Dict, fields: FieldExpr[], datadic: Dict): Dict {
    const po = this.parseOpts;
    const ignoreAll = this.ignoreAllMismatches;
    const castInt = !ignoreAll;
    let foundUnbound = false;
    let toleratedHere: ToleratedEntry[] | null = null;
    const n = Math.min(keys.length, fields.length);
    for (let i = 0; i < n; i++) {
      const sourcekey = keys[i]!;
      const field = fields[i]!;
      let vv: LF;
      try {
        vv = this.evalExpr(field.expr, datadic, false, castInt);
      } catch (e) {
        if (e instanceof SeveralUnboundVariablesError) {
          foundUnbound = true;
          continue;
        }
        throw e;
      }
      if (vv[2] === null) {
        const srcval = recordDic[sourcekey];
        const expval = toPlainNumber(vv[0]);
        const sa = Array.isArray(srcval);
        const ea = Array.isArray(expval);
        if ((sa && !ea) || (ea && !sa) || (sa && ea && srcval.length !== expval.length)) {
          throw new SizeMismatchError(sizeMismatchMsg(srcval, expval, sourcekey));
        }
        let mismatch: boolean;
        if (!po.fuzzyMatching) {
          mismatch = sa ? !srcval.every((x: unknown, j: number) => numEquals(x, expval[j])) : !numEquals(srcval, expval);
        } else {
          mismatch = !mathAllclose(arithNumber(srcval), expval, 1e-5, 1e-7);
        }
        if (mismatch && !ignoreAll) {
          let msg: string;
          let tolerated: MismatchKind | null;
          if (!this.fieldContainsVariable(field.expr, datadic)) {
            msg = wrongValueMsg(pyStr(srcval), pyStr(vv[0]), sourcekey);
            if (po.ignoreZeroMismatch && !Array.isArray(vv[0]) && numEquals(vv[0], 0)) tolerated = "zero";
            else if (po.ignoreNumberMismatch && field.hasDesired) tolerated = "number";
            else tolerated = null;
          } else {
            msg = fieldInconsistencyMsg(field.text.replace(/ /g, ""), field.singleVar, pyStr(vv[0]), pyStr(srcval), sourcekey);
            tolerated = po.ignoreVarspecMismatch && field.hasInconsistent ? "varspec" : null;
          }
          if (tolerated !== null) {
            if (this.logger.isEnabledFor(LogLevel.DEBUG)) {
              this.logger.debug(msg);
              this.logOffendingLine("debug");
            }
            (toleratedHere ??= []).push(this.toleratedMismatch(tolerated, sourcekey, field, expval, srcval, recordDic));
          } else {
            this.logOffendingLine("error");
            throw new NumberMismatchError(msg);
          }
        }
      } else {
        const targetkey = vv[2].name;
        let val: any;
        try {
          val = this.varvalueConversion(vv, recordDic[sourcekey], castInt, INT_FIELDS.has(sourcekey));
        } catch (e) {
          if (e instanceof InvalidIntegerError) throw new InvalidIntegerError(`${e.message} (variable ${targetkey})`);
          throw e;
        }
        if (vv[2].indices === null) this.set(datadic, targetkey, val);
        else this.setArrayValue(targetkey, vv[2].indices, val, datadic);
      }
    }
    if (foundUnbound) throw new SeveralUnboundVariablesError("Found several unbound variables in this line");
    if (toleratedHere !== null && this.tolerated !== null) extend(this.tolerated, toleratedHere);
    return datadic;
  }

  private logOffendingLine(level: "debug" | "error"): void {
    const last = this.logbuffer.lastEntry();
    if (last === null) return;
    const fn = level === "debug" ? (m: string) => this.logger.debug(m) : (m: string) => this.logger.error(m);
    fn("Record specification: " + last.recordSpec);
    if (this.rwmode === "read") fn("Offending line: " + last.line);
  }

  private toleratedMismatch(
    kind: MismatchKind,
    sourcekey: string,
    field: FieldExpr,
    expval: unknown,
    srcval: unknown,
    recordDic: Dict,
  ): ToleratedEntry {
    const fieldName = sourcekey === "val" ? BODY_FIELD : sourcekey;
    let variable: string | null = null;
    if (kind === "varspec") {
      const names = exprVarNames(field.expr);
      variable = names.length > 0 ? names.join(",") : null;
    }
    const line = (this.loopVars.get("__ofs") ?? 0) + (recordDic.__line_offset ?? 0);
    let expIsInt: boolean;
    const lit = field.expr.k === "num" ? field.expr : field.expr.k === "neg" && field.expr.e.k === "num" ? field.expr.e : null;
    if (lit !== null) expIsInt = /^[0-9]+$/.test(lit.raw);
    else expIsInt = INT_FIELDS.has(sourcekey) && typeof expval === "number" && Number.isInteger(expval);
    const [expected, expectedIsInt] = plainValue(expval, expIsInt);
    const [found, foundIsInt] = plainValue(srcval, INT_FIELDS.has(sourcekey));
    return { kind, field: fieldName, variable, line, expected, found, expectedIsInt, foundIsInt };
  }

  private varvalueConversion(vv: LF, val: any, castInt: boolean, isIntField: boolean): any {
    if (isZero(vv[0]) && typeof vv[1] === "number" && vv[1] === 1) return val;
    const res = numOp(numOp(arithNumber(val), vv[0], "-"), vv[1], "/");
    if (isIntField && typeof val === "number") return toIntegerSolution(res, castInt);
    return toPlainNumber(res);
  }

  // ------------------------------------------------------ record actions

  private checkCtrlSpec(node: RecordNode, recordDic: Dict, datadic: Dict): void {
    let dic = this.rwmode === "read" ? recordDic : datadic;
    while (!has(dic, "MAT") && has(dic, "__up")) dic = dic.__up;
    for (const v of ["MAT", "MF", "MT"]) {
      if (!has(dic, v)) throw new VariableNotFoundError(`Variable ${v} missing in dictionary.`, v);
    }
    const { mat, mf, mt } = node.ctrl;
    if (mat !== "MAT" && parseInt(mat, 10) !== dic.MAT) throw new UnexpectedControlRecordError(`Expected MAT ${mat} but encountered ${dic.MAT}`);
    if (mf !== "MF" && parseInt(mf, 10) !== dic.MF) throw new UnexpectedControlRecordError(`Expected MF ${mf} but encountered ${dic.MF}`);
    if (mt !== "MT" && parseInt(mt, 10) !== dic.MT) throw new UnexpectedControlRecordError(`Expected MT ${mt} but encountered ${dic.MT}`);
  }

  private beginRead(node: { text: string }, what: string): void {
    this.ofs = rec.skipBlankLines(this.lines, this.ofs);
    this.loopVars.set("__ofs", this.ofs);
    if (this.logger.isEnabledFor(LogLevel.INFO)) this.logger.info(`Line #${this.ofs + 1}: Reading a ${what} record`);
    this.logbuffer.saveRecordLog(this.ofs, this.lines[this.ofs]!, node.text);
  }

  private ctrlForWrite(): rec.Ctrl {
    return rec.getCtrl(this.datadic);
  }

  private processRecord(node: RecordNode): void {
    switch (node.k) {
      case "head":
      case "cont":
        return this.processHeadOrCont(node.k, node.fields, node);
      case "text":
        return this.processText(node);
      case "dir":
        return this.processDir(node);
      case "intg":
        return this.processIntg(node);
      case "tab1":
        return this.processTab1(node);
      case "tab2":
        return this.processTab2(node);
      case "list":
        return this.processList(node);
    }
  }

  private processHeadOrCont(kind: "head" | "cont", fields: FieldExpr[], node: RecordNode): void {
    const keys = ["C1", "C2", "L1", "L2", "N1", "N2"];
    if (this.rwmode === "read") {
      this.beginRead(node, kind.toUpperCase());
      const [dic, ofs] = rec.readCont(this.lines, this.ofs, true, this.readOpts);
      this.ofs = ofs;
      this.checkCtrlSpec(node, dic, this.datadic);
      this.mapRecordHelper(fields, keys, dic, this.datadic);
    } else {
      this.logbuffer.saveReducedRecordLog(node.text);
      this.checkCtrlSpec(node, {}, this.datadic);
      const dic = this.mapRecordHelper(fields, keys, {}, this.datadic);
      Object.assign(dic, this.ctrlForWrite());
      extend(this.lines, rec.writeCont(dic, true, this.writeOpts));
    }
  }

  private processDir(node: RecordNode & { k: "dir" }): void {
    const keys = ["L1", "L2", "N1", "N2"];
    if (this.rwmode === "read") {
      this.beginRead(node, "DIR");
      const [dic, ofs] = rec.readDir(this.lines, this.ofs, true, this.readOpts);
      this.ofs = ofs;
      this.checkCtrlSpec(node, dic, this.datadic);
      this.mapRecordHelper(node.fields, keys, dic, this.datadic);
    } else {
      this.logbuffer.saveReducedRecordLog(node.text);
      this.checkCtrlSpec(node, {}, this.datadic);
      const dic = this.mapRecordHelper(node.fields, keys, {}, this.datadic);
      Object.assign(dic, this.ctrlForWrite());
      extend(this.lines, rec.writeDir(dic, true, this.writeOpts));
    }
  }

  private processIntg(node: RecordNode & { k: "intg" }): void {
    const keys = ["II", "JJ", "KIJ"];
    if (this.rwmode === "read") {
      this.beginRead(node, "INTG");
      const ndigit = toFloat(this.evalWithoutUnknown(node.ndigit, this.datadic));
      const [dic, ofs] = rec.readIntg(this.lines, this.ofs, true, ndigit, this.readOpts);
      this.ofs = ofs;
      this.checkCtrlSpec(node, dic, this.datadic);
      this.mapRecordHelper(node.fields, keys, dic, this.datadic);
    } else {
      this.logbuffer.saveReducedRecordLog(node.text);
      this.checkCtrlSpec(node, {}, this.datadic);
      const dic = this.mapRecordHelper(node.fields, keys, {}, this.datadic);
      Object.assign(dic, this.ctrlForWrite());
      const ndigit = toFloat(this.evalWithoutUnknown(node.ndigit, this.datadic));
      extend(this.lines, rec.writeIntg(dic, true, ndigit, this.writeOpts));
    }
  }

  private processText(node: TextRecord): void {
    if (this.rwmode === "read") {
      this.beginRead(node, "TEXT");
      const [dic, ofs] = rec.readText(this.lines, this.ofs, true, this.readOpts);
      this.ofs = ofs;
      this.checkCtrlSpec(node, dic, this.datadic);
      this.mapTextRecord(node, dic, this.datadic);
    } else {
      this.logbuffer.saveReducedRecordLog(node.text);
      this.checkCtrlSpec(node, {}, this.datadic);
      const dic = this.mapTextRecord(node, {}, this.datadic);
      Object.assign(dic, this.ctrlForWrite());
      extend(this.lines, rec.writeText(dic, true, this.writeOpts));
    }
  }

  private mapTextRecord(node: TextRecord, recordDic: Dict, datadic: Dict): Dict {
    const textWidth = 6 * this.parseOpts.width;
    const fields = node.fields;
    if (fields.length > 1 && fields.some((f) => f.length === null)) {
      throw new SizeMismatchError("Several text fields of a TEXT record must all have a length");
    }
    if (fields[0]!.length !== null) {
      const total = fields.reduce((s, f) => s + (f.length ?? 0), 0);
      if (total !== textWidth) {
        throw new SizeMismatchError(
          `The lengths of the text fields of a TEXT record must add up to ${textWidth}, but add up to ${total}`,
        );
      }
    }
    if (this.rwmode === "read") {
      let charcount = 0;
      const fullstring: string = recordDic.HL;
      for (const f of fields) {
        const upper = f.length === null ? fullstring.length : charcount + f.length;
        if (charcount >= upper) {
          throw new SizeMismatchError(
            "Variables span more character slots than provided in the file. Either the ENDF-6 recipe " +
              "is wrong or the `width` argument was smaller than 11 in the EndfParser constructor call.",
          );
        }
        const curstr = fullstring.slice(charcount, upper);
        if (f.v !== null) this.setVarval(f.v, datadic, curstr);
        charcount = upper;
      }
      return datadic;
    }
    let fullstring = "";
    for (const f of fields) {
      let curstr: string;
      if (f.v !== null) {
        curstr = this.getVarval(f.v, datadic, true, true, true);
        if (typeof curstr !== "string") {
          throw new TypeError(`the variable ${this.varnameStr(f.v, datadic)} of a TEXT record must be a string`);
        }
        const accept = this.parseOpts.acceptNonAscii;
        if (!accept || !/^[\x00-\x7f]*$/.test(curstr)) {
          checkTextValue(curstr, `the string in variable ${this.varnameStr(f.v, datadic)}`, accept);
        }
        if ((f.length !== null && curstr.length !== f.length) || (f.length === null && curstr.length > textWidth - fullstring.length)) {
          const expected = f.length !== null ? String(f.length) : `at most ${textWidth - fullstring.length}`;
          throw new SizeMismatchError(
            `String in variable ${this.varnameStr(f.v, datadic)} is of length ${curstr.length} but expected to be of length ${expected}`,
          );
        }
      } else {
        if (f.length === null) throw new IndexError("Programming error: should never happen");
        curstr = " ".repeat(f.length);
      }
      fullstring += curstr;
    }
    recordDic.HL = fullstring;
    return recordDic;
  }

  private varnameStr(v: VarRef, datadic: Dict): string {
    if (v.indices === null) return v.name;
    return v.name + "[" + v.indices.map((q) => String(this.getIndexValue(q, datadic, true))).join(",") + "]";
  }

  private withPathPrefix<T>(path: (string | number)[], fn: () => T): T {
    try {
      return fn();
    } catch (e) {
      if (e instanceof VariableNotFoundError) e.varname = [...path, e.varname].filter((x) => x !== "").join("/");
      throw e;
    }
  }

  private processTab1(node: Tab1Record): void {
    if (this.rwmode === "read") {
      this.beginRead(node, "TAB1");
      const [dic, ofs] = rec.readTab1(this.lines, this.ofs, true, this.readOpts);
      this.ofs = ofs;
      this.mapTab1(node, dic, this.datadic, []);
    } else {
      this.logbuffer.saveReducedRecordLog(node.text);
      const dic = this.mapTab1(node, {}, this.datadic, this.currentPath);
      Object.assign(dic, this.ctrlForWrite());
      extend(this.lines, rec.writeTab1(dic, true, this.writeOpts));
    }
  }

  private static readonly NBT: FieldExpr = Engine.simpleField("NBT");
  private static readonly INT: FieldExpr = Engine.simpleField("INT");
  private static simpleField(name: string): FieldExpr {
    return {
      expr: { k: "var", name, indices: null, text: name },
      hasVar: true,
      hasDesired: false,
      hasInconsistent: false,
      singleVar: true,
      text: name,
    };
  }

  private mapTab1(node: Tab1Record, recordDic: Dict, datadic: Dict, path: (string | number)[]): Dict {
    this.checkCtrlSpec(node, recordDic, datadic);
    const mainRet = this.mapRecordHelper(node.fields.slice(0, 4), ["C1", "C2", "L1", "L2"], recordDic, datadic);
    if (!this.shouldProceed("endf")) return mainRet;
    let dd = datadic;
    let p = path;
    if (node.tableName !== null) [dd, p] = this.openSection(node.tableName, dd, this.rwmode === "read", [...path]);
    const tbl = this.rwmode !== "read" ? {} : recordDic.table;
    const tblRet = this.withPathPrefix(p, () =>
      this.mapRecordHelper([Engine.NBT, Engine.INT, node.xname, node.yname], ["NBT", "INT", "X", "Y"], tbl, dd),
    );
    if (node.tableName !== null) this.closeSection(dd);
    if (this.rwmode !== "read") mainRet.table = tblRet;
    return mainRet;
  }

  private processTab2(node: Tab2Record): void {
    if (this.rwmode === "read") {
      this.beginRead(node, "TAB2");
      const [dic, ofs] = rec.readTab2(this.lines, this.ofs, true, this.readOpts);
      this.ofs = ofs;
      this.mapTab2(node, dic, this.datadic);
    } else {
      this.logbuffer.saveReducedRecordLog(node.text);
      const dic = this.mapTab2(node, {}, this.datadic);
      Object.assign(dic, this.ctrlForWrite());
      extend(this.lines, rec.writeTab2(dic, true, this.writeOpts));
    }
  }

  private mapTab2(node: Tab2Record, recordDic: Dict, datadic: Dict): Dict {
    this.checkCtrlSpec(node, recordDic, datadic);
    const f = node.fields;
    const mainRet = this.mapRecordHelper([f[0]!, f[1]!, f[2]!, f[3]!, f[5]!], ["C1", "C2", "L1", "L2", "N2"], recordDic, datadic);
    if (!this.shouldProceed("endf")) return mainRet;
    let dd = datadic;
    let p: (string | number)[] = [];
    if (node.tableName !== null) [dd, p] = this.openSection(node.tableName, dd, this.rwmode === "read", []);
    const tbl = this.rwmode !== "read" ? {} : recordDic.table;
    const tblRet = this.withPathPrefix(p, () => this.mapRecordHelper([Engine.NBT, Engine.INT], ["NBT", "INT"], tbl, dd));
    if (node.tableName !== null) this.closeSection(dd);
    if (this.rwmode !== "read") mainRet.table = tblRet;
    return mainRet;
  }

  private processList(node: ListRecord): void {
    if (this.rwmode === "read") {
      this.beginRead(node, "LIST");
      const [dic, ofs] = rec.readList(this.lines, this.ofs, true, this.readOpts);
      this.ofs = ofs;
      this.mapList(node, dic, this.datadic);
    } else {
      this.logbuffer.saveReducedRecordLog(node.text);
      const dic = this.mapList(node, {}, this.datadic);
      Object.assign(dic, this.ctrlForWrite());
      extend(this.lines, rec.writeList(dic, true, this.writeOpts));
    }
  }

  private mapList(node: ListRecord, listDic: Dict, datadic: Dict): Dict {
    this.checkCtrlSpec(node, listDic, datadic);
    this.mapRecordHelper(node.fields, ["C1", "C2", "L1", "L2", "N1", "N2"], listDic, datadic);
    if (!this.shouldProceed("endf")) return listDic;
    if (listDic.vals === undefined) listDic.vals = [];
    const vals: any[] = listDic.vals;
    let valIdx = 0;
    const read = this.rwmode === "read";
    let dd = datadic;
    let p: (string | number)[] = [];
    if (node.listName !== null) [dd, p] = this.openSection(node.listName, dd, read, []);
    const walk = (items: ListItem[]): void => {
      for (const item of items) {
        if (item.k === "val") {
          if (read) {
            if (valIdx >= vals.length) {
              throw new MoreListElementsExpectedError(
                `All ${vals.length} values in the list body present in the ENDF file have already been consumed. ` +
                  "You may check the index specifications of your list body. ",
              );
            }
            this.mapRecordHelper([item.f], ["val"], { val: vals[valIdx], __line_offset: 1 + Math.floor(valIdx / 6) }, dd);
          } else {
            const r = this.mapRecordHelper([item.f], ["val"], {}, dd);
            vals.push(r.val);
          }
          valIdx += 1;
        } else if (item.k === "pad") {
          const skip = (6 - (valIdx % 6)) % 6;
          if (!read) for (let i = 0; i < skip; i++) vals.push(0.0);
          valIdx += skip;
        } else {
          this.cycleLoop(item.v, item.start, item.stop, item.headText, dd, () => walk(item.body), "list_loop", item);
        }
      }
    };
    this.withPathPrefix(p, () => walk(node.body));
    if (node.listName !== null) this.closeSection(dd);
    if (valIdx < vals.length) {
      throw new UnconsumedListElementsError(
        `Not all values in the list_body were consumed and associated with variables in datadic (read ${valIdx} out of ${vals.length})`,
      );
    }
    return read ? datadic : listDic;
  }

  private processSend(node: { text: string }): void {
    if (this.rwmode === "read") {
      this.ofs = rec.skipBlankLines(this.lines, this.ofs);
      this.logbuffer.saveRecordLog(this.ofs, this.lines[this.ofs]!, node.text);
      rec.readSend(this.lines, this.ofs, this.readOpts);
    } else {
      this.logbuffer.saveReducedRecordLog(node.text);
      extend(this.lines, rec.writeSend(this.datadic, true, this.zeroAsBlank, this.writeOpts));
    }
  }

  private processStop(node: { text: string; message: string | null }): never {
    if (this.rwmode === "read") this.logbuffer.saveRecordLog(this.ofs, this.lines[this.ofs] ?? "", node.text);
    else this.logbuffer.saveReducedRecordLog(node.text);
    throw new StopException(node.message ?? "stop instruction");
  }

  // ---------------------------------------------------------- sections

  openSection(name: VarRef, datadic: Dict, createMissing: boolean, path: (string | number)[]): [Dict, (string | number)[]] {
    const listMode = this.parseOpts.internalArrayType === "list";
    const varname = name.name;
    path.push(varname);
    const cur = datadic;
    if (createMissing) {
      if (name.indices === null || !listMode) this.setdefault(datadic, varname, {});
      else this.setdefault(datadic, varname, []);
    }
    if (!has(datadic, varname)) {
      const isArr = name.indices !== null;
      throw new MissingSectionError(
        `${isArr ? "Array of sections " : "Section "}\`${varname}\` is missing in dictionary`,
        varname,
        isArr ? "array of sections" : "section",
      );
    }
    let d: any = this.getItem(datadic, varname);
    const idcsStr: string[] = [];
    if (name.indices !== null) {
      let idcs = name.indices.map((q) => this.getIndexValue(q, d, true));
      if (listMode) idcs = this.shiftIndices(varname, idcs, cur);
      idcs.forEach((idx, i) => {
        idcsStr.push(String(idx));
        if (createMissing) {
          if (listMode) this.listSetdefault(d, idx, i + 1 < idcs.length ? [] : {});
          else this.setdefault(d, idx, {});
        }
        const exists = listMode ? Array.isArray(d) && idx >= 0 && idx < d.length : has(d, idx);
        if (!exists) {
          if (this.tracker !== null && isContainer(d)) this.tracker.access(d, idx);
          const ext = `${varname}[${idcsStr.join(",")}]`;
          throw new MissingSectionError(`Section \`${ext}\` is missing in dictionary`, ext, "section");
        }
        d = this.getItem(d, idx);
        path.push(idx);
      });
    }
    this.set(d, "__up", cur);
    if (this.logger.isEnabledFor(LogLevel.INFO)) this.logger.info(`Open section ${varname}[${idcsStr.join(",")}]`);
    return [d, path];
  }

  closeSection(datadic: Dict): Dict {
    const up = datadic.__up;
    this.del(datadic, "__up");
    return up;
  }

  private processSection(node: SectionStmt): void {
    this.loopVars.set("__ofs", this.ofs);
    if (this.rwmode === "write") this.logbuffer.saveReducedRecordLog(node.headText);
    if (node.name.name !== node.tailName.name) {
      throw new InconsistentSectionBracketsError(
        "The section name in the tail does not correspond to " +
          `the one in the head (\`${node.name.name}\` vs \`${node.tailName.name}\`)`,
      );
    }
    const previousPath = this.currentPath;
    const [d, path] = this.openSection(node.name, this.datadic, this.rwmode === "read", [...this.currentPath]);
    this.datadic = d;
    this.currentPath = path;
    this.initializeWorkingVars(this.datadic);
    this.runBody(node.body);
    this.removeWorkingVars(this.datadic);
    this.datadic = this.closeSection(this.datadic);
    this.currentPath = previousPath;
  }

  // ------------------------------------------------------- control flow

  private cycleLoop(
    varname: string,
    startExpr: Expr,
    stopExpr: Expr,
    headText: string,
    datadic: Dict,
    handler: () => void,
    loopName: string,
    loopNode: object | null = null,
  ): void {
    const start0 = this.evalWithoutUnknown(startExpr, datadic);
    const stop0 = this.evalWithoutUnknown(stopExpr, datadic);
    const sf = toFloat(start0);
    const tf = toFloat(stop0);
    if (sf !== Math.trunc(sf)) throw new LoopVariableError("Loop start index must evaluate to an integer");
    if (tf !== Math.trunc(tf)) throw new LoopVariableError("Loop stop index must evaluate to an integer");
    const start = Math.trunc(sf);
    const stop = Math.trunc(tf);
    if (this.loopVars.has(varname)) {
      throw new LoopVariableError(`The loop variable ${varname} is already in use for another loop`);
    }
    if (this.logger.isEnabledFor(LogLevel.INFO)) {
      this.logger.info(`Enter for loop (type ${loopName}) ${headText} (for_start: ${start} and for_stop ${stop})`);
    }
    if (this.arrayForms !== null && loopNode !== null) this.arrayLoopActions(loopNode, datadic);
    for (let i = start; i <= stop; i++) {
      this.loopVars.set(varname, i);
      handler();
    }
    if (start <= stop) this.loopVars.delete(varname);
  }

  private processFor(node: ForStmt): void {
    if (this.rwmode === "write") this.logbuffer.saveReducedRecordLog(node.headText);
    this.cycleLoop(node.v, node.start, node.stop, node.headText, this.datadic, () => this.runBody(node.body), "for_loop", node);
  }

  private processRepeat(node: RepeatStmt): void {
    if (this.rwmode === "write") this.logbuffer.saveReducedRecordLog(node.headText);
    if (node.v === null || node.start === null) {
      throw new LoopVariableError("a repeat loop needs a loop variable with a start value, e.g. repeat [i=1]:");
    }
    const sf = toFloat(this.evalWithoutUnknown(node.start, this.datadic));
    if (sf !== Math.trunc(sf)) throw new LoopVariableError("Loop start index must evaluate to an integer");
    const varname = node.v;
    if (this.loopVars.has(varname)) {
      throw new LoopVariableError(`The loop variable ${varname} is already in use for another loop`);
    }
    if (this.arrayForms !== null) this.arrayLoopActions(node, this.datadic);
    let loopvar = Math.trunc(sf);
    for (;;) {
      this.loopVars.set(varname, loopvar);
      this.runBody(node.body);
      if (this.truthValue(node.until, this.datadic, false)) break;
      loopvar += 1;
    }
    this.loopVars.delete(varname);
  }

  private evalCondition(c: BoolExpr & { k: "cmp" }, datadic: Dict, missingAsFalse: boolean): boolean {
    let l: any;
    let r: any;
    try {
      l = this.evalWithoutUnknown(c.l, datadic);
      r = this.evalWithoutUnknown(c.r, datadic);
    } catch (e) {
      if (missingAsFalse && (e instanceof VariableNotFoundError || e instanceof UnavailableIndexError)) return false;
      throw e;
    }
    if (this.logger.isEnabledFor(LogLevel.INFO)) {
      this.logger.info(`Left side evaluates to ${pyStr(l)} and right side to ${pyStr(r)}`);
    }
    return compareValues(arithNumber(l), arithNumber(r), c.op);
  }

  truthValue(b: BoolExpr, datadic: Dict, missingAsFalse: boolean): boolean {
    switch (b.k) {
      case "cmp":
        return this.evalCondition(b, datadic, missingAsFalse);
      case "and":
        return this.truthValue(b.l, datadic, missingAsFalse) && this.truthValue(b.r, datadic, missingAsFalse);
      case "or":
        return this.truthValue(b.l, datadic, missingAsFalse) || this.truthValue(b.r, datadic, missingAsFalse);
    }
  }

  private processIf(node: IfStmt): void {
    const datadic = this.datadic;
    let body: Stmt[] | null = null;
    for (const br of node.branches) {
      if (this.evaluateIfStatement(br.cond, br.lookahead, br.body, br.headText, datadic)) {
        body = br.body;
        break;
      }
    }
    if (body === null && node.elseBody !== null) body = node.elseBody;
    if (body !== null) {
      const abbrevs: Set<string> | undefined = datadic.__abbrevs;
      const saved = new Map<string, any>();
      if (abbrevs !== undefined) for (const name of abbrevs) saved.set(name, datadic[name]);
      this.runBody(body);
      const abbrevs2: Set<string> | undefined = datadic.__abbrevs;
      if (abbrevs2 !== undefined) {
        for (const name of [...abbrevs2]) {
          if (!saved.has(name)) {
            this.del(datadic, name);
            this.abbrevDiscard(abbrevs2, name);
          }
        }
        for (const [name, expr] of saved) this.set(datadic, name, expr);
      }
    }
  }

  private evaluateIfStatement(cond: BoolExpr, lookahead: Expr | null, body: Stmt[], headText: string, datadic: Dict): boolean {
    const doLookahead = lookahead !== null && this.rwmode === "read";
    if (!doLookahead) {
      if (this.logger.isEnabledFor(LogLevel.INFO)) this.logger.info(`Evaluate if head ${headText}`);
      return this.truthValue(cond, datadic, true);
    }
    // ---- lookahead: run the body with a limited number of records, evaluate, undo
    const la = toFloat(this.evalWithoutUnknown(lookahead!, datadic));
    if (Math.trunc(la) !== la) throw new Error(`lookahead argument must evaluate to an integer(got ${la})`);
    if (this.loopVars.has("__lookahead")) {
      throw new Error("Nested if statements with several lookahead options are not allowed");
    }
    const saved = {
      datadic: this.datadic,
      loopVars: new Map(this.loopVars),
      ofs: this.ofs,
      log: this.logbuffer.dumpState(),
      path: this.currentPath,
      ignoreAll: this.ignoreAllMismatches,
    };
    const outerJournal = this.journal;
    const journal: JournalEntry[] = [];
    this.journal = journal;
    this.ignoreAllMismatches = true;
    this.loopVars.set("__lookahead", Math.trunc(la));
    const restore = (keepLog: boolean): void => {
      this.rollback(journal);
      this.journal = outerJournal;
      this.datadic = saved.datadic;
      this.loopVars = saved.loopVars;
      this.ofs = saved.ofs;
      if (!keepLog) this.logbuffer.loadState(saved.log);
      this.currentPath = saved.path;
      this.ignoreAllMismatches = saved.ignoreAll;
    };
    if (this.logger.isEnabledFor(LogLevel.INFO)) this.logger.info(`Start lookahead for if head ${headText}`);
    try {
      this.runBody(body);
    } catch (e) {
      if (!(e instanceof UnexpectedControlRecordError)) {
        restore(true);
        throw e;
      }
    }
    this.loopVars.delete("__lookahead");
    let truth: boolean;
    try {
      truth = this.truthValue(cond, datadic, true);
    } catch (e) {
      restore(true);
      throw e;
    }
    restore(false);
    return truth;
  }

  private processAbbreviation(node: { name: string; expr: Expr }): void {
    const datadic = this.datadic;
    let abbrevs: Set<string> | undefined = datadic.__abbrevs;
    if (abbrevs === undefined) {
      abbrevs = new Set();
      this.set(datadic, "__abbrevs", abbrevs);
    }
    if (!abbrevs.has(node.name) && has(datadic, node.name)) {
      throw new AbbreviationNameCollisionError(`Abbreviation \`${node.name}\` collides with an equally named variable defined earlier`);
    }
    this.abbrevAdd(abbrevs, node.name);
    this.set(datadic, node.name, new Abbrev(node.expr));
  }

  private processComment(comment: string): void {
    const re = /^ *#(( *var *([a-zA-Z0-9/*]+) *(\[[^\]]*\])? *:)?)?(.*)$/;
    const extract = (line: string): [string | null, string, number] => {
      const m = re.exec(line);
      if (m === null) return [null, line, 0];
      return [m[3] ?? null, m[5] ?? "", (m[1] ?? "").length];
    };
    const lines = comment.split(/\r\n|\n|\r/);
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    let idx = 0;
    while (idx < lines.length) {
      let [varname, text, indent] = extract(lines[idx]!);
      if (varname !== null) {
        let firstindent: number;
        let curdescr: string[];
        if (text.trim() !== "") {
          firstindent = indent + text.length - text.trimStart().length;
          curdescr = [text.trimStart()];
        } else {
          idx += 1;
          if (idx >= lines.length) throw new IndexError("list index out of range");
          const [tmp, c2] = extract(lines[idx]!);
          if (tmp !== null) throw new Error(`empty explaination of ${varname}`);
          text = c2;
          firstindent = text.length - text.trimStart().length;
          curdescr = [text.slice(firstindent)];
        }
        idx += 1;
        while (idx < lines.length) {
          const [newvar, c3] = extract(lines[idx]!);
          if (newvar !== null) {
            idx -= 1;
            break;
          }
          const curindent = c3.length - c3.trimStart().length;
          curdescr.push(c3.slice(Math.min(firstindent, curindent)));
          idx += 1;
        }
        const path = [...this.currentPath.map(String), ...varname.split("/").filter((x) => x.trim() !== "")];
        let d = this.descriptions;
        for (const p of path.slice(0, -1)) {
          if (!isContainer(d[p])) d[p] = {};
          d = d[p];
        }
        d[path[path.length - 1]!] = curdescr.join("\n").trim();
      }
      idx += 1;
    }
  }

  // ------------------------------------------------------------ driver

  runBody(stmts: readonly Stmt[]): void {
    for (const s of stmts) {
      if (!this.shouldProceed("unspecified")) break;
      this.runStmt(s);
    }
  }

  private runStmt(s: Stmt): void {
    switch (s.k) {
      case "head":
      case "cont":
      case "text":
      case "dir":
      case "intg":
      case "tab1":
      case "tab2":
      case "list":
        if (this.shouldProceed("endf")) this.processRecord(s);
        return;
      case "send":
        if (this.shouldProceed("endf")) this.processSend(s);
        return;
      case "stop":
        if (this.shouldProceed("endf")) this.processStop(s);
        return;
      case "for":
        if (this.shouldProceed("meta")) this.processFor(s);
        return;
      case "repeat":
        if (this.shouldProceed("meta")) this.processRepeat(s);
        return;
      case "if":
        if (this.shouldProceed("meta")) this.processIf(s);
        return;
      case "section":
        if (this.shouldProceed("meta")) this.processSection(s);
        return;
      case "abbrev":
        if (this.shouldProceed("meta")) this.processAbbreviation(s);
        return;
      case "comment":
        if (this.shouldProceed("meta")) this.processComment(s.comment);
        return;
    }
  }

  /** Whether the engine is currently in a lookahead. */
  get lookaheadActive(): boolean {
    return this.inLookahead();
  }
}

export { pyFloatStr, isExact, toNumber };

function isPlainDict(x: unknown): boolean {
  return x !== null && typeof x === "object" && Object.getPrototypeOf(x) === Object.prototype;
}
