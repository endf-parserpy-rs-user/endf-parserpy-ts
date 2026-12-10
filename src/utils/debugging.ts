/** Comparison of nested ENDF data (port of endf_parserpy.utils.debugging_utils.compare_objects). */
import { IndexError } from "../errors.js";
import { EndfObject } from "./accessories.js";
import { EndfFloat, mathAllclose } from "./endfFloat.js";
import { isPlainObject } from "./tapeStructure.js";

export interface CompareOptions {
  atol?: number;
  rtol?: number;
  /** compare only the lengths of strings */
  strlenOnly?: boolean;
  /** strip trailing whitespace of strings before comparison */
  doRstrip?: boolean;
  /** compare only the first `rstrcut` characters of strings */
  rstrcut?: number | null;
  /** throw at the first difference (default true); else print and collect the differences */
  failOnDiff?: boolean;
  /** collects the messages of the differences */
  diffLog?: string[] | null;
  /** output of the messages when not failing (default console.log) */
  print?: (msg: string) => void;
  /** path of the compared objects, the prefix of the paths in the messages (default "") */
  curpath?: string;
}

function typeName(x: unknown): string {
  if (x === null || x === undefined) return "null";
  if (Array.isArray(x)) return "list";
  if (isPlainObject(x)) return "dict";
  if (typeof x === "number") return "number";
  return typeof x;
}

function setStr(keys: string[]): string {
  return "{" + keys.map((k) => (/^-?\d+$/.test(k) ? k : `'${k}'`)).join(", ") + "}";
}

/**
 * Compare two nested objects; numbers are compared with tolerances.
 * Returns true if no difference was found.
 */
export function compareObjects(obj1: any, obj2: any, opts: CompareOptions = {}): boolean {
  if (obj1 instanceof EndfObject) obj1 = obj1.unwrap();
  if (obj2 instanceof EndfObject) obj2 = obj2.unwrap();
  const o = {
    atol: opts.atol ?? 1e-8,
    rtol: opts.rtol ?? 1e-6,
    strlenOnly: opts.strlenOnly ?? false,
    doRstrip: opts.doRstrip ?? false,
    rstrcut: opts.rstrcut ?? null,
    failOnDiff: opts.failOnDiff ?? true,
    diffLog: opts.diffLog ?? [],
    print: opts.print ?? ((m: string) => console.log(m)),
  };
  return cmp(obj1, obj2, opts.curpath ?? "", o);
}

function cmp(obj1: any, obj2: any, curpath: string, o: Required<Omit<CompareOptions, "rstrcut" | "diffLog" | "curpath">> & { rstrcut: number | null; diffLog: string[] }): boolean {
  let foundDiff = false;
  const treatDiff = (msg: string, Exc: new (m: string) => Error): void => {
    foundDiff = true;
    if (o.failOnDiff) throw new Exc(msg);
    o.diffLog.push(msg);
    o.print(msg);
  };
  if (obj1 instanceof EndfFloat) obj1 = obj1.valueOf();
  if (obj2 instanceof EndfFloat) obj2 = obj2.valueOf();
  if (typeName(obj1) !== typeName(obj2)) {
    treatDiff(`at path ${curpath}: type mismatch found, obj1: ${String(obj1)}, obj2: ${String(obj2)}`, TypeError);
  } else if (isPlainObject(obj1)) {
    const k1 = Object.keys(obj1);
    const k2 = Object.keys(obj2);
    const only1 = k1.filter((k) => !(k in obj2));
    if (only1.length) treatDiff(`at path ${curpath}: only obj1 contains ${setStr(only1)}`, IndexError);
    const only2 = k2.filter((k) => !(k in obj1));
    if (only2.length) treatDiff(`at path ${curpath}: only obj2 contains ${setStr(only2)}`, IndexError);
    const common = k1.filter((k) => k in obj2);
    const ints = common.filter((k) => /^-?\d+$/.test(k)).sort((a, b) => Number(a) - Number(b));
    const nonints = common.filter((k) => !/^-?\d+$/.test(k)).sort();
    for (const key of [...nonints, ...ints]) {
      const ret = cmp(obj1[key], obj2[key], `${curpath}/${key}`, o);
      foundDiff = foundDiff || !ret;
    }
  } else if (typeof obj1 === "string") {
    let a = obj1;
    let b = obj2 as string;
    if (o.doRstrip) {
      a = a.trimEnd();
      b = b.trimEnd();
    }
    if (o.rstrcut !== null) {
      a = a.slice(0, o.rstrcut);
      b = b.slice(0, o.rstrcut);
    }
    if (o.strlenOnly) {
      if (a.length !== b.length) treatDiff(`at path ${curpath}: string lengths differ (${a} != ${b})`, RangeError);
    } else if (a !== b) treatDiff(`at path ${curpath}: strings differ (${a} != ${b})`, RangeError);
  } else if (Array.isArray(obj1)) {
    if (obj1.length !== obj2.length) treatDiff(`Length mismatch at ${curpath} (${obj1.length} vs ${obj2.length})`, RangeError);
    for (let i = 0; i < Math.min(obj1.length, obj2.length); i++) {
      const ret = cmp(obj1[i], obj2[i], `${curpath}[${i}]`, o);
      foundDiff = foundDiff || !ret;
    }
  } else if (typeof obj1 === "number") {
    const eq = Number.isInteger(obj1) && Number.isInteger(obj2) ? obj1 === obj2 : mathAllclose(obj1, obj2, o.rtol, o.atol);
    if (!eq) treatDiff(`Value mismatch at ${curpath} (${obj1} vs ${obj2})`, RangeError);
  } else if (obj1 !== obj2) {
    treatDiff(`Value mismatch at ${curpath} (${String(obj1)} vs ${String(obj2)})`, RangeError);
  }
  return !foundDiff;
}
