/**
 * Reading and writing of numbers in the Fortran fixed-width format of
 * ENDF-6 files (port of endf_parserpy.interpreter.fortran_utils).
 */
import { InvalidFloatError, InvalidIntegerError } from "../errors.js";
import { EndfFloat } from "../utils/endfFloat.js";
import { escapeText } from "../utils/textEncoding.js";
import { intStr, pyExp, pyFixed, pyFloat } from "./pyformat.js";

export const INT_FIELD_MIN = -(2 ** 31);
export const INT_FIELD_MAX = 2 ** 31 - 1;

export interface ReadOpts {
  width?: number;
  acceptSpaces?: boolean;
  preserveValueStrings?: boolean;
  acceptNanInf?: boolean;
  acceptDExponent?: boolean;
  ignoreBlankLines?: boolean;
  ignoreSendRecords?: boolean;
  ignoreMissingTpid?: boolean;
  acceptNonAscii?: boolean;
}

export interface WriteOpts {
  width?: number;
  abuseSignpos?: boolean;
  skipIntzero?: boolean;
  preferNoexp?: boolean;
  keepE?: boolean;
  standardFormOnTie?: boolean;
  includeLinenum?: boolean;
  strictDatatypes?: boolean;
  acceptNonAscii?: boolean;
}

export function intFieldInRange(value: number): boolean {
  return value >= INT_FIELD_MIN && value <= INT_FIELD_MAX;
}

const MATCH_INT_FIELD = /^ *([+-]?[0-9]+)? *\r?\n?$/;
const SIMPLE_INT = /^[+-]?[0-9]{1,9}$/;

/** Read an integer field: an optional sign and digits surrounded by blanks, or blank (0). */
export function readFortInt(valstr: string): number {
  // fast path
  let a = 0;
  let b = valstr.length;
  while (a < b && valstr.charCodeAt(a) === 32) a++;
  while (b > a && valstr.charCodeAt(b - 1) === 32) b--;
  if (a === b) return 0;
  const number = a === 0 && b === valstr.length ? valstr : valstr.slice(a, b);
  if (SIMPLE_INT.test(number)) return parseInt(number, 10);
  const m = MATCH_INT_FIELD.exec(valstr);
  if (m === null) {
    throw new InvalidIntegerError(
      `invalid integer field: "${escapeText(valstr)}" (an integer with an optional sign, ` +
        "preceded and followed by blanks only, or blank)",
    );
  }
  const digits = m[1];
  if (digits === undefined) return 0;
  const big = BigInt(digits);
  if (big < BigInt(INT_FIELD_MIN) || big > BigInt(INT_FIELD_MAX)) {
    throw new InvalidIntegerError(
      `invalid integer field: "${escapeText(valstr)}" (outside the range of a 32-bit ` +
        `signed integer, ${INT_FIELD_MIN} to ${INT_FIELD_MAX})`,
    );
  }
  return Number(big);
}

const MATCH_PLAIN_NUMBER = /^ *([+-]?(?:[0-9]*\.)?[0-9]+)(?:([+-][0-9]+))? *$/;
const MATCH_BLANK_FIELD = /^ *\r?\n?$/;
const SEARCH_INVALID_FLOAT_CHAR = /[^ -~]|_/;

function nonFiniteError(orig: string): InvalidFloatError {
  return new InvalidFloatError(
    `non-finite value (overflow / inf / NaN) in field: '${escapeText(orig)}'. ` +
      "Set `acceptNanInf: true` to allow non-finite values.",
  );
}

interface FloatOpts {
  acceptSpaces: boolean;
  preserveValueStrings: boolean;
  acceptNanInf: boolean;
  acceptDExponent: boolean;
  fieldWidth: number | null;
}

function floatOpts(o: ReadOpts | undefined): FloatOpts {
  return {
    acceptSpaces: o?.acceptSpaces ?? true,
    preserveValueStrings: o?.preserveValueStrings ?? false,
    acceptNanInf: o?.acceptNanInf ?? true,
    acceptDExponent: o?.acceptDExponent ?? true,
    fieldWidth: o?.width ?? null,
  };
}

/** Convert a Fortran float field to a number (or EndfFloat with preserveValueStrings). */
export function fortstr2float(valstr: string, readOpts?: ReadOpts): number | EndfFloat {
  return fortstr2floatImpl(valstr, floatOpts(readOpts));
}

function fortstr2floatImpl(valstr: string, o: FloatOpts): number | EndfFloat {
  const orig = valstr;
  if (o.fieldWidth !== null) valstr = valstr.slice(0, o.fieldWidth);
  const m = MATCH_PLAIN_NUMBER.exec(valstr);
  if (m !== null) {
    valstr = m[2] !== undefined ? m[1] + "E" + m[2] : m[1]!;
    const val = Number(valstr);
    if (!o.acceptNanInf && !Number.isFinite(val)) throw nonFiniteError(orig);
    if (o.preserveValueStrings) return new EndfFloat(val, orig);
    return val;
  }
  if (MATCH_BLANK_FIELD.test(valstr)) {
    if (o.preserveValueStrings) return new EndfFloat(0.0, orig);
    return 0.0;
  }
  let content = valstr.endsWith("\n") ? valstr.slice(0, -1) : valstr;
  content = content.endsWith("\r") ? content.slice(0, -1) : content;
  if (SEARCH_INVALID_FLOAT_CHAR.test(content)) {
    throw new InvalidFloatError(
      `malformed number field: '${escapeText(orig)}' (a tab, an underscore or a ` +
        "character outside printable ASCII is not part of a number)",
    );
  }
  if (o.acceptSpaces) valstr = valstr.replaceAll(" ", "");
  if (o.acceptDExponent) valstr = valstr.replaceAll("D", "E").replaceAll("d", "e");
  // insert E before a sign that follows a digit (Python loop semantics)
  for (let i = 0; i < valstr.length; i++) {
    const c = valstr[i];
    if (i > 0 && (c === "+" || c === "-")) {
      const p = valstr.charCodeAt(i - 1);
      if (p >= 48 && p <= 57) valstr = valstr.slice(0, i) + "E" + valstr.slice(i);
    }
  }
  let val: number;
  try {
    val = pyFloat(valstr);
  } catch (e) {
    throw new InvalidFloatError(escapeText((e as Error).message));
  }
  if (!o.acceptNanInf && !Number.isFinite(val)) throw nonFiniteError(orig);
  if (o.preserveValueStrings) return new EndfFloat(val, orig);
  return val;
}

/** Read n float fields of a line. */
export function readFortFloats(line: string, n: number, readOpts?: ReadOpts): (number | EndfFloat)[] {
  const width = readOpts?.width ?? 11;
  const o = floatOpts(readOpts);
  const vals: (number | EndfFloat)[] = new Array(n);
  const fast = o.acceptNanInf && !o.preserveValueStrings && (o.fieldWidth === null || o.fieldWidth === width);
  for (let k = 0, i = 0; k < n; k++, i += width) {
    const valstr = line.slice(i, i + width);
    if (fast) {
      const m = MATCH_PLAIN_NUMBER.exec(valstr);
      if (m !== null) {
        vals[k] = Number(m[2] !== undefined ? m[1] + "E" + m[2] : m[1]);
        continue;
      }
    }
    vals[k] = fortstr2floatImpl(valstr, o);
  }
  return vals;
}

function rjust(s: string, w: number): string {
  return s.length >= w ? s : " ".repeat(w - s.length) + s;
}

export function float2basicnumstr(val: number, writeOpts: WriteOpts = {}): string {
  const width = writeOpts.width ?? 11;
  const abuseSignpos = writeOpts.abuseSignpos ?? false;
  const skipIntzero = writeOpts.skipIntzero ?? false;
  const intpart = Math.trunc(val);
  const lenIntpart = intStr(Math.abs(intpart)).length;
  const isInteger = intpart === val;
  let numstr: string;
  if (isInteger) {
    if (intpart === 0) return rjust("0", width);
    numstr = intStr(intpart);
  } else {
    let effwidth = width;
    if (val < 0 || !abuseSignpos) effwidth -= 1;
    const shouldSkipZero = skipIntzero && intpart === 0;
    if (shouldSkipZero) effwidth += 1;
    const floatwidth = Math.max(effwidth - 1 - lenIntpart, 0);
    numstr = pyFixed(val, floatwidth);
    const dotpos = numstr.indexOf(".");
    if (dotpos >= 0) {
      if (shouldSkipZero && numstr[dotpos - 1] === "0") {
        numstr = numstr.slice(0, dotpos - 1) + numstr.slice(dotpos);
      }
      numstr = numstr.replace(/0+$/, "").replace(/\.+$/, "");
      if (numstr === "+" || numstr === "-" || numstr === "") numstr = "0";
    }
  }
  if (val >= 0 && !abuseSignpos) numstr = " " + numstr;
  return rjust(numstr, width);
}

function fortranifyExpformstr(numstr: string, keepE: boolean): string {
  const epos = numstr.indexOf("e");
  const expdigits = numstr.slice(epos + 2).replace(/^0+/, "") || "0";
  if (keepE) return numstr.slice(0, epos + 2) + expdigits;
  return numstr.slice(0, epos) + numstr.slice(epos + 1, epos + 2) + expdigits;
}

function isCarriedMantissa(numstr: string): boolean {
  const mantissa = numstr.replace(/^[ +-]+/, "");
  if (mantissa.slice(0, 1) !== "1") return false;
  for (let i = 1; i < mantissa.length; i++) {
    const c = mantissa[i]!;
    if (c !== "0" && c !== ".") return "eE+-".includes(c);
  }
  return true;
}

function fitsWidth(numstr: string, val: number, width: number, abuseSignpos: boolean): boolean {
  if (abuseSignpos) return numstr.length <= width;
  return !(numstr.length > width || (val >= 0 && numstr.length === width));
}

export function float2expformstr(val: number, writeOpts: WriteOpts = {}): string {
  const width = writeOpts.width ?? 11;
  const abuseSignpos = writeOpts.abuseSignpos ?? false;
  const keepE = writeOpts.keepE ?? false;
  const numstr6 = pyExp(val, 6);
  let epos = numstr6.indexOf("e");
  const expLen = numstr6.slice(epos + 2).replace(/^0+/, "").length || 1;
  let prec = width - expLen - 4;
  if (abuseSignpos && val >= 0) prec += 1;
  if (keepE) prec -= 1;
  let numstr: string;
  if (prec === 6) {
    numstr = numstr6;
  } else {
    numstr = pyExp(val, Math.max(prec, 0));
    epos = numstr.indexOf("e");
  }
  const expdigits = numstr.slice(epos + 2).replace(/^0+/, "") || "0";
  if (keepE) numstr = numstr.slice(0, epos + 2) + expdigits;
  else numstr = numstr.slice(0, epos) + numstr.slice(epos + 1, epos + 2) + expdigits;
  if (!fitsWidth(numstr, val, width, abuseSignpos)) {
    prec -= 1;
    numstr = fortranifyExpformstr(pyExp(val, Math.max(prec, 0)), keepE);
  }
  while (prec < 20 && numstr.replace(/^[ +-]+/, "").slice(0, 1) === "1" && isCarriedMantissa(numstr)) {
    const candidate = fortranifyExpformstr(pyExp(val, prec + 1), keepE);
    if (!fitsWidth(candidate, val, width, abuseSignpos)) break;
    numstr = candidate;
    prec += 1;
  }
  return rjust(numstr, width);
}

function plainFloat(s: string): number {
  return Number(fortstr2float(s));
}

function standardFormIfAsClose(val: number, candidate: string, candDelta: number, writeOpts: WriteOpts): string {
  const std = float2expformstr(val, { ...writeOpts, abuseSignpos: false });
  if (Math.abs(plainFloat(std) - val) <= candDelta) return std;
  return candidate;
}

/** Format a number for a float field of an ENDF-6 record. */
export function float2fortstr(value: number | EndfFloat, writeOpts: WriteOpts = {}): string {
  const width = writeOpts.width ?? 11;
  let val: number;
  if (value instanceof EndfFloat) {
    const origStr = value.getOriginalString();
    if (origStr !== "") {
      if (width !== origStr.length) {
        throw new InvalidFloatError(
          `Length of string representation of float number '${origStr}' incompatible with specified width=${width}`,
        );
      }
      return origStr;
    }
    val = value.valueOf();
  } else {
    val = value;
  }
  if (typeof val !== "number") val = Number(val);
  if (!Number.isFinite(val)) {
    const repr = Number.isNaN(val) ? "NaN" : val > 0 ? "Inf" : "-Inf";
    return rjust(repr, width);
  }
  if (val === 0) val = 0;
  const preferNoexp = writeOpts.preferNoexp ?? false;
  const abuse = writeOpts.abuseSignpos ?? false;
  const sfot = writeOpts.standardFormOnTie ?? false;
  const valstrExp = float2expformstr(val, writeOpts);
  if (!preferNoexp) {
    if (val >= 0 && abuse && sfot) {
      const delta2 = Math.abs(plainFloat(valstrExp) - val);
      return standardFormIfAsClose(val, valstrExp, delta2, writeOpts);
    }
    return valstrExp;
  }
  let valstrBasic = float2basicnumstr(val, writeOpts);
  let delta2: number | null;
  if (valstrBasic.length > width) {
    delta2 = null;
  } else {
    const delta1 = Math.abs(plainFloat(valstrBasic) - val);
    delta2 = Math.abs(plainFloat(valstrExp) - val);
    if (delta2 >= delta1) {
      valstrBasic = rjust(valstrBasic, width);
      if (!sfot) return valstrBasic;
      if (val >= 0 && abuse) return standardFormIfAsClose(val, valstrBasic, delta1, writeOpts);
      return delta2 <= delta1 ? valstrExp : valstrBasic;
    }
  }
  if (val >= 0 && abuse && sfot) {
    if (delta2 === null) delta2 = Math.abs(plainFloat(valstrExp) - val);
    return standardFormIfAsClose(val, valstrExp, delta2, writeOpts);
  }
  return valstrExp;
}

export function writeFortFloats(vals: readonly (number | EndfFloat)[], writeOpts: WriteOpts = {}): string {
  let s = "";
  for (const v of vals) s += float2fortstr(v, writeOpts);
  return s;
}
