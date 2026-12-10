/**
 * Reading and writing of ENDF-6 records and splitting of materials into
 * sections (port of endf_parserpy.interpreter.endf_utils).
 */
import {
  BlankLineError,
  InvalidIntegerError,
  MoreListElementsExpectedError,
  NotSectionEndError,
  UnconsumedListElementsError,
  UnexpectedControlRecordError,
  UnexpectedEndOfInputError,
} from "../errors.js";
import { EndfFloat, toNumber } from "../utils/endfFloat.js";
import type { TapeStructure } from "../utils/tapeStructure.js";
import { ENDF6 } from "../utils/tapeStructure.js";
import { checkLineAscii, escapeText, lineContent, longLineHint } from "../utils/textEncoding.js";
import {
  float2fortstr,
  fortstr2float,
  intFieldInRange,
  readFortFloats,
  readFortInt,
  writeFortFloats,
  type ReadOpts,
  type WriteOpts,
} from "./fortran.js";
import { intStr } from "./pyformat.js";

export type FloatValue = number | EndfFloat;
export type Dict = Record<string, any>;

/** Number of KIJ values of an INTG record by NDIGIT. */
export const INTG_NUM_VALUES: Readonly<Record<number, number>> = { 2: 18, 3: 13, 4: 11, 5: 9, 6: 8 };

const CTRL_FIELD_RE = /^ *([+-]?[0-9]+)? *$/;

/** Value of a control field (MAT, MF, MT); blank is 0; null if invalid. */
export function ctrlFieldValue(text: string): number | null {
  const m = CTRL_FIELD_RE.exec(text);
  if (m === null) return null;
  return m[1] === undefined ? 0 : parseInt(m[1], 10);
}

const CTRL_FIELDS: [string, number, number][] = [
  ["MAT", 0, 4],
  ["MF", 4, 2],
  ["MT", 6, 3],
];

function rjust(s: string, w: number): string {
  return s.length >= w ? s : " ".repeat(w - s.length) + s;
}
function ljust(s: string, w: number): string {
  return s.length >= w ? s : s + " ".repeat(w - s.length);
}

export interface Ctrl {
  MAT: number;
  MF: number;
  MT: number;
}

function readCtrlFields(line: string, ofs: number): Ctrl {
  const content = lineContent(line);
  const values: number[] = [];
  for (const [name, start, length] of CTRL_FIELDS) {
    const text = content.slice(ofs + start, ofs + start + length);
    const value = ctrlFieldValue(text);
    if (value === null || !intFieldInRange(value)) {
      const first = ofs + start + 1;
      throw new Error(`invalid ${name} number field: "${escapeText(text)}" (columns ${first}-${first + length - 1})`);
    }
    values.push(value);
  }
  return { MAT: values[0]!, MF: values[1]!, MT: values[2]! };
}

/** Read the MAT, MF and MT numbers of a line. */
export function readCtrl(line: string, nofail = false, readOpts?: ReadOpts): Ctrl {
  const width = readOpts?.width ?? 11;
  try {
    return readCtrlFields(line, 6 * width);
  } catch (e) {
    if (!nofail) throw e;
    return { MAT: 0, MF: 0, MT: 0 };
  }
}

export function checkIntFields(values: readonly unknown[], widths: readonly number[]): void {
  for (let i = 0; i < values.length; i++) {
    const s = fieldIntStr(values[i]);
    if (s.length > widths[i]!) {
      throw new InvalidIntegerError(`integer ${s} does not fit into a field of width ${widths[i]}`);
    }
  }
}

function fieldIntStr(v: unknown): string {
  if (typeof v === "number") return intStr(v);
  if (typeof v === "bigint") return v.toString();
  return String(v);
}

export function writeCtrl(dic: Dict): string {
  const ctrl = rjust(fieldIntStr(dic.MAT), 4) + rjust(fieldIntStr(dic.MF), 2) + rjust(fieldIntStr(dic.MT), 3);
  if (ctrl.length !== 9) checkIntFields([dic.MAT, dic.MF, dic.MT], [4, 2, 3]);
  return ctrl;
}

export function getCtrl(dic: Dict, nofail = false): Ctrl {
  while (!("MAT" in dic) && "__up" in dic) dic = dic.__up;
  if (nofail) return { MAT: dic.MAT ?? 0, MF: dic.MF ?? 0, MT: dic.MT ?? 0 };
  for (const k of ["MAT", "MF", "MT"]) {
    if (!(k in dic)) throw new KeyErrorLike(k);
  }
  return { MAT: dic.MAT, MF: dic.MF, MT: dic.MT };
}

class KeyErrorLike extends Error {
  constructor(key: string) {
    super(`'${key}'`);
    this.name = "KeyError";
  }
}

function lineAt(lines: readonly string[], ofs: number): string {
  const line = lines[ofs];
  if (line === undefined) throw new UnexpectedEndOfInputError("expected input but consumed all lines");
  return line;
}

export function readText(lines: readonly string[], ofs: number, withCtrl: boolean, readOpts: ReadOpts): [Dict, number] {
  const width = readOpts.width ?? 11;
  const line = lineAt(lines, ofs);
  const dic: Dict = { HL: ljust(line.slice(0, width * 6), width * 6) };
  if (withCtrl) Object.assign(dic, readCtrl(line, false, readOpts));
  return [dic, ofs + 1];
}

export function writeText(dic: Dict, withCtrl: boolean, writeOpts: WriteOpts): string[] {
  const width = writeOpts.width ?? 11;
  return [ljust(dic.HL, width * 6) + (withCtrl ? writeCtrl(dic) : "")];
}

export function readDir(lines: readonly string[], ofs: number, withCtrl: boolean, readOpts: ReadOpts): [Dict, number] {
  const w = readOpts.width ?? 11;
  const line = lineAt(lines, ofs);
  const dic: Dict = {
    L1: readFortInt(line.slice(2 * w, 3 * w)),
    L2: readFortInt(line.slice(3 * w, 4 * w)),
    N1: readFortInt(line.slice(4 * w, 5 * w)),
    N2: readFortInt(line.slice(5 * w, 6 * w)),
  };
  if (withCtrl) Object.assign(dic, readCtrl(line, false, readOpts));
  return [dic, ofs + 1];
}

export function writeDir(dic: Dict, withCtrl: boolean, writeOpts: WriteOpts): string[] {
  const w = writeOpts.width ?? 11;
  const ints = ["L1", "L2", "N1", "N2"].map((k) => toIntField(dic, k, writeOpts));
  const s = ints.map((v) => rjust(fieldIntStr(v), w)).join("");
  if (s.length !== 4 * w) checkIntFields(ints, [w, w, w, w]);
  return [" ".repeat(2 * w) + s + (withCtrl ? writeCtrl(dic) : "")];
}

export function intgFieldStarts(ndigit: number): number[] {
  const start = ndigit <= 5 ? 11 : 10;
  const step = ndigit + 1;
  const out: number[] = [];
  for (let i = 0; i < INTG_NUM_VALUES[ndigit]!; i++) out.push(start + i * step);
  return out;
}

export function readIntg(
  lines: readonly string[],
  ofs: number,
  withCtrl: boolean,
  ndigit: number,
  readOpts: ReadOpts,
): [Dict, number] {
  if (!Number.isInteger(ndigit)) throw new InvalidIntegerError("NDIGIT must be integer");
  if (ndigit < 2 || ndigit > 6) throw new InvalidIntegerError("NDIGIT must be between 2 and 6");
  const line = lineAt(lines, ofs);
  const dic: Dict = {
    II: readFortInt(line.slice(0, 5)),
    JJ: readFortInt(line.slice(5, 10)),
    KIJ: intgFieldStarts(ndigit).map((i) => readFortInt(line.slice(i, i + ndigit + 1))),
  };
  if (withCtrl) Object.assign(dic, readCtrl(line, false, readOpts));
  return [dic, ofs + 1];
}

export function writeIntg(dic: Dict, withCtrl: boolean, ndigit: number, writeOpts: WriteOpts): string[] {
  const width = writeOpts.width ?? 11;
  if (!Number.isInteger(ndigit)) throw new Error("ndigit must be specified");
  const II = rjust(fieldIntStr(dic.II), 5);
  const JJ = rjust(fieldIntStr(dic.JJ), 5);
  const spacer = ndigit === 6 ? "" : " ";
  const kij: unknown[] = Array.from(dic.KIJ as ArrayLike<unknown>);
  const maxn = INTG_NUM_VALUES[ndigit];
  if (maxn === undefined) throw new InvalidIntegerError("NDIGIT must be between 2 and 6");
  if (kij.length > maxn) {
    throw new InvalidIntegerError(`more than ${maxn} values KIJ of an INTG record with NDIGIT=${ndigit}`);
  }
  const KIJ = kij.map((c) => rjust(fieldIntStr(c), ndigit + 1)).join("");
  const fields = II + JJ + spacer + KIJ;
  if (fields.length !== 10 + spacer.length + kij.length * (ndigit + 1)) {
    checkIntFields([dic.II, dic.JJ, ...kij], [5, 5, ...kij.map(() => ndigit + 1)]);
  }
  return [ljust(fields, width * 6) + (withCtrl ? writeCtrl(dic) : "")];
}

export function readCont(lines: readonly string[], ofs: number, withCtrl: boolean, readOpts: ReadOpts): [Dict, number] {
  const w = readOpts.width ?? 11;
  const line = lineAt(lines, ofs);
  const dic: Dict = {
    C1: fortstr2float(line.slice(0, w), readOpts),
    C2: fortstr2float(line.slice(w, 2 * w), readOpts),
    L1: readFortInt(line.slice(2 * w, 3 * w)),
    L2: readFortInt(line.slice(3 * w, 4 * w)),
    N1: readFortInt(line.slice(4 * w, 5 * w)),
    N2: readFortInt(line.slice(5 * w, 6 * w)),
  };
  if (withCtrl) Object.assign(dic, readCtrl(line, false, readOpts));
  return [dic, ofs + 1];
}

function toIntField(dic: Dict, key: string, writeOpts: WriteOpts): number {
  const v = dic[key];
  if (typeof v === "number" && Number.isInteger(v)) return v;
  const f = toNumber(v);
  if (!Number.isInteger(f) || (writeOpts.strictDatatypes ?? false)) {
    throw new InvalidIntegerError(`variable in slot \`${key}\` is not of type integer (value = ${f})`);
  }
  dic[key] = f;
  return f;
}

export function writeCont(dic: Dict, withCtrl: boolean, writeOpts: WriteOpts): string[] {
  const w = writeOpts.width ?? 11;
  const ints = ["L1", "L2", "N1", "N2"].map((k) => toIntField(dic, k, writeOpts));
  const C1 = float2fortstr(floatArg(dic.C1), writeOpts);
  const C2 = float2fortstr(floatArg(dic.C2), writeOpts);
  const s = ints.map((v) => rjust(fieldIntStr(v), w)).join("");
  if (s.length !== 4 * w) checkIntFields(ints, [w, w, w, w]);
  return [C1 + C2 + s + (withCtrl ? writeCtrl(dic) : "")];
}

function floatArg(v: unknown): number | EndfFloat {
  if (v instanceof EndfFloat) return v;
  if (typeof v === "number") return v;
  if (typeof v === "string") {
    throw new TypeError(`a string (${JSON.stringify(v)}) cannot be written to a number field`);
  }
  return toNumber(v);
}

function prepareZerostrFields(zeroAsBlank: boolean, writeOpts: WriteOpts): string {
  const w = writeOpts.width ?? 11;
  const zerostr = zeroAsBlank ? " ".repeat(w) : float2fortstr(0, writeOpts);
  const zerostr2 = zeroAsBlank ? " ".repeat(w) : rjust("0", w);
  return zerostr + zerostr + zerostr2.repeat(4);
}

export function readSend(lines: readonly string[], ofs: number, readOpts: ReadOpts): [Dict, number] {
  const [dic, nofs] = readCont(lines, ofs, true, readOpts);
  if (
    toNumber(dic.C1) !== 0 ||
    toNumber(dic.C2) !== 0 ||
    dic.L1 !== 0 ||
    dic.L2 !== 0 ||
    dic.N1 !== 0 ||
    dic.N2 !== 0 ||
    dic.MT !== 0
  ) {
    throw new NotSectionEndError("Not a Section End (SEND) record");
  }
  return [dic, nofs];
}

export function writeSend(dic: Dict, withCtrl: boolean, zeroAsBlank: boolean, writeOpts: WriteOpts): string[] {
  const ctrl = { ...getCtrl(dic), MT: 0 };
  const withLinenum = withCtrl && (writeOpts.includeLinenum ?? true);
  return [prepareZerostrFields(zeroAsBlank, writeOpts) + (withCtrl ? writeCtrl(ctrl) : "") + (withLinenum ? "99999" : "")];
}

export function writeFend(dic: Dict, withCtrl: boolean, zeroAsBlank: boolean, writeOpts: WriteOpts): string[] {
  const ctrl = { ...getCtrl(dic), MF: 0, MT: 0 };
  const withLinenum = withCtrl && (writeOpts.includeLinenum ?? true);
  return [prepareZerostrFields(zeroAsBlank, writeOpts) + (withCtrl ? writeCtrl(ctrl) : "") + (withLinenum ? "    0" : "")];
}

export function writeMend(withCtrl: boolean, zeroAsBlank: boolean, writeOpts: WriteOpts): string[] {
  const withLinenum = withCtrl && (writeOpts.includeLinenum ?? true);
  return [
    prepareZerostrFields(zeroAsBlank, writeOpts) +
      (withCtrl ? writeCtrl({ MAT: 0, MF: 0, MT: 0 }) : "") +
      (withLinenum ? "    0" : ""),
  ];
}

export function writeTend(withCtrl: boolean, zeroAsBlank: boolean, writeOpts: WriteOpts): string[] {
  const withLinenum = withCtrl && (writeOpts.includeLinenum ?? true);
  return [
    prepareZerostrFields(zeroAsBlank, writeOpts) +
      (withCtrl ? writeCtrl({ MAT: -1, MF: 0, MT: 0 }) : "") +
      (withLinenum ? "    0" : ""),
  ];
}

export function readList(lines: readonly string[], ofs: number, withCtrl: boolean, readOpts: ReadOpts): [Dict, number] {
  const [dic, o] = readCont(lines, ofs, withCtrl, readOpts);
  const npl = dic.N1 as number;
  if (npl <= 0) {
    dic.vals = [];
    return [dic, o];
  }
  const [vals, o2] = readEndfNumbers(lines, npl, o, readOpts);
  dic.vals = vals;
  return [dic, o2];
}

export function writeList(dic: Dict, withCtrl: boolean, writeOpts: WriteOpts): string[] {
  const npl = dic.N1 as number;
  const vals = dic.vals as unknown[];
  const numVals = vals.length;
  if (npl < numVals) {
    throw new UnconsumedListElementsError(`NPL=${npl} (N1 slot) indicates fewer elements than present (${numVals})`);
  } else if (npl > numVals) {
    throw new MoreListElementsExpectedError(`NPL=${npl} (N1 slot) indicates more elements than present (${numVals})`);
  }
  const lines = writeCont(dic, withCtrl, writeOpts);
  let body: string[] = [];
  if (npl > 0) body = writeEndfNumbers(vals, false, writeOpts);
  if (withCtrl) {
    const ctrl = writeCtrl(dic);
    body = body.map((t) => t + ctrl);
  }
  return lines.concat(body);
}

export function readTab2(lines: readonly string[], ofs: number, withCtrl: boolean, readOpts: ReadOpts): [Dict, number] {
  const startline = lineAt(lines, ofs);
  const [dic, o] = readCont(lines, ofs, true, readOpts);
  const [vals, o2] = readEndfInts(lines, 2 * (dic.N1 as number), o, readOpts);
  const NBT: number[] = [];
  const INT: number[] = [];
  for (let i = 0; i < vals.length; i += 2) {
    NBT.push(vals[i]!);
    if (i + 1 < vals.length) INT.push(vals[i + 1]!);
  }
  dic.table = { NBT, INT };
  if (withCtrl) Object.assign(dic, readCtrl(startline, false, readOpts));
  return [dic, o2];
}

export function writeTab2(dic0: Dict, withCtrl: boolean, writeOpts: WriteOpts): string[] {
  const dic = { ...dic0 };
  const tbl = dic.table as Dict;
  const NBT = Array.from(tbl.NBT as ArrayLike<unknown>);
  const INT = Array.from(tbl.INT as ArrayLike<unknown>);
  if (NBT.length !== INT.length) throw new Error("NBT and INT must be of same length");
  dic.N1 = NBT.length;
  const lines = writeCont(dic, withCtrl, writeOpts);
  const vals: unknown[] = [];
  for (let i = 0; i < NBT.length; i++) vals.push(NBT[i], INT[i]);
  let tbl_lines = writeEndfNumbers(vals, true, writeOpts);
  if (withCtrl) {
    const ctrl = writeCtrl(dic);
    tbl_lines = tbl_lines.map((t) => t + ctrl);
  }
  return lines.concat(tbl_lines);
}

export function readTab1(lines: readonly string[], ofs: number, withCtrl: boolean, readOpts: ReadOpts): [Dict, number] {
  const startline = lineAt(lines, ofs);
  const [dic, o] = readCont(lines, ofs, withCtrl, readOpts);
  const [tbl, o2] = readTab1BodyLines(lines, o, dic.N1 as number, dic.N2 as number, readOpts);
  dic.table = tbl;
  if (withCtrl) Object.assign(dic, readCtrl(startline, false, readOpts));
  return [dic, o2];
}

export function writeTab1(dic0: Dict, withCtrl: boolean, writeOpts: WriteOpts): string[] {
  const dic = { ...dic0 };
  const tbl = dic.table as Dict;
  const NBT = Array.from(tbl.NBT as ArrayLike<unknown>);
  const INT = Array.from(tbl.INT as ArrayLike<unknown>);
  const X = Array.from(tbl.X as ArrayLike<unknown>);
  const Y = Array.from(tbl.Y as ArrayLike<unknown>);
  dic.N1 = NBT.length;
  dic.N2 = X.length;
  const lines = writeCont(dic, withCtrl, writeOpts);
  let tbl_lines = writeTab1BodyLines(NBT, INT, X, Y, writeOpts);
  if (withCtrl) {
    const ctrl = writeCtrl(dic);
    tbl_lines = tbl_lines.map((t) => t + ctrl);
  }
  return lines.concat(tbl_lines);
}

export function readTab1BodyLines(
  lines: readonly string[],
  ofs: number,
  nr: number,
  np: number,
  readOpts: ReadOpts,
): [Dict, number] {
  const [ivals, o] = readEndfInts(lines, 2 * nr, ofs, readOpts);
  const NBT: number[] = [];
  const INT: number[] = [];
  for (let i = 0; i < ivals.length; i++) (i % 2 === 0 ? NBT : INT).push(ivals[i]!);
  const [vals, o2] = readEndfNumbers(lines, 2 * np, o, readOpts);
  const X: FloatValue[] = [];
  const Y: FloatValue[] = [];
  for (let i = 0; i < vals.length; i++) (i % 2 === 0 ? X : Y).push(vals[i]!);
  return [{ NBT, INT, X, Y }, o2];
}

export function writeTab1BodyLines(
  NBT: readonly unknown[],
  INT: readonly unknown[],
  X: readonly unknown[],
  Y: readonly unknown[],
  writeOpts: WriteOpts,
): string[] {
  if (NBT.length !== INT.length) throw new Error("NBT and INT must be of same length");
  if (X.length !== Y.length) throw new Error("x and y values must be of same length");
  const ivals: unknown[] = [];
  for (let i = 0; i < NBT.length; i++) ivals.push(NBT[i], INT[i]);
  const lines = writeEndfNumbers(ivals, true, writeOpts);
  const vals: unknown[] = [];
  for (let i = 0; i < X.length; i++) vals.push(X[i], Y[i]);
  return lines.concat(writeEndfNumbers(vals, false, writeOpts));
}

export function readEndfNumbers(lines: readonly string[], num: number, ofs: number, readOpts: ReadOpts): [FloatValue[], number] {
  const vals: FloatValue[] = [];
  while (num > 0) {
    const l = lineAt(lines, ofs);
    const m = Math.min(6, num);
    const v = readFortFloats(l, m, readOpts);
    for (const x of v) vals.push(x);
    num -= 6;
    ofs += 1;
  }
  return [vals, ofs];
}

export function readEndfInts(lines: readonly string[], num: number, ofs: number, readOpts: ReadOpts): [number[], number] {
  const width = readOpts.width ?? 11;
  const vals: number[] = [];
  while (num > 0) {
    const line = lineAt(lines, ofs);
    const m = Math.min(6, num);
    for (let i = 0; i < m * width; i += width) vals.push(readFortInt(line.slice(i, i + width)));
    num -= 6;
    ofs += 1;
  }
  return [vals, ofs];
}

export function writeEndfNumbers(vals: readonly unknown[], toInt: boolean, writeOpts: WriteOpts): string[] {
  const width = writeOpts.width ?? 11;
  const lines: string[] = [];
  for (let i = 0; i < vals.length; i += 6) {
    const m = Math.min(i + 6, vals.length);
    const chunk = vals.slice(i, m);
    if (toInt) {
      const line = chunk.map((v) => rjust(fieldIntStr(v), width)).join("");
      if (line.length !== (m - i) * width) checkIntFields(chunk, chunk.map(() => width));
      lines.push(line);
    } else {
      lines.push(writeFortFloats(chunk.map(floatArg), writeOpts));
    }
  }
  if (lines.length > 0) lines[lines.length - 1] = ljust(lines[lines.length - 1]!, width * 6);
  return lines;
}

export const BLANK_LINE_HINT =
  "Remove it, or create the parser with ignoreBlankLines: true to skip blank lines.";

export function blankLineMessage(linenum: number): string {
  return `Line ${linenum} is a blank line. ${BLANK_LINE_HINT}`;
}

const BLANK_CONTENT = /^[ \t]*$/;
export function isBlankLine(line: string): boolean {
  return BLANK_CONTENT.test(lineContent(line));
}

export function skipBlankLines(lines: readonly string[], ofs: number): number {
  if (ofs >= lines.length) throw new UnexpectedEndOfInputError("expected input but consumed all lines");
  while (isBlankLine(lines[ofs]!)) {
    ofs += 1;
    if (ofs >= lines.length) throw new UnexpectedEndOfInputError("expected input but consumed all lines");
  }
  return ofs;
}

function lineColumns(line: string, ncols: number): string {
  return ljust(lineContent(line).slice(0, ncols), ncols);
}

const LINENUM_STRINGS: string[] = [];
function linenumStrings(n: number): string[] {
  for (let i = LINENUM_STRINGS.length; i < n; i++) LINENUM_STRINGS.push(rjust(String(i), 5));
  return LINENUM_STRINGS;
}

/** Bring the lines of a section to 75 columns and append line numbers. */
export function addLinenumbersToSection(lines: readonly string[], writeOpts: WriteOpts): string[] {
  const width = writeOpts.width ?? 11;
  const mfdict = readCtrl(lines[0]!, false, { width });
  const n = width * 6 + 9;
  const out = lines.map((t) => (t.length === n && t[n - 1] !== "\r" && t[n - 1] !== "\n" ? t : lineColumns(t, n)));
  if (!(writeOpts.includeLinenum ?? true)) return out;
  const ofs = mfdict.MF !== 0 ? 1 : 0;
  const linenumMax = 99999;
  const numstrs = linenumStrings(Math.min(out.length, linenumMax) + ofs);
  return out.map((t, i) => t.slice(0, n) + numstrs[(i % linenumMax) + ofs]);
}

export type SplitSection = [mf: number, mt: number, lines: string[]];

/**
 * Split the lines of a material into sections, checking the framing records
 * (port of `split_material`).
 */
export function splitMaterial(
  lines: readonly string[],
  readOpts: ReadOpts,
  lineNumbers: number[][] | null = null,
  tapeStructure: TapeStructure | null = null,
): SplitSection[] {
  const ts = tapeStructure ?? ENDF6;
  const endf6 = ts.isEndf6;
  const ignoreBlankLines = readOpts.ignoreBlankLines ?? false;
  const ignoreSendRecords = readOpts.ignoreSendRecords ?? false;
  const ignoreMissingTpid = readOpts.ignoreMissingTpid ?? false;
  const acceptNonAscii = readOpts.acceptNonAscii ?? true;
  const width = readOpts.width ?? 11;

  let orderMat: number | null = null;
  let orderMf = 0;
  let orderMt = 0;

  const controlErr = (sectype: string, secnum: number, expsecnum: unknown, ofs: number): string =>
    `Currently in ${sectype}=${expsecnum} section but encountered ` +
    `${sectype}=${secnum} in control record of line ${ofs + 1}.`;
  const sendErr = (sectype: string, secnum: number, expsecnum: unknown, ofs: number): string =>
    "Expecting a Section End (SEND/FEND/MEND) record with " +
    `${sectype}=${expsecnum} but encountered ${sectype}=${secnum} ` +
    `in control record of line ${ofs + 1}.`;
  const orderErr = (mat: number, mf: number, mt: number, afterFend: boolean, ofs: number): string => {
    if (mf < orderMf || afterFend) {
      let after = `MF=${orderMf}`;
      if (mf === orderMf) after = `the FEND record of MF=${orderMf}`;
      return (
        "The sections of a material must be in ascending order of MF, " +
        `but encountered MF=${mf} after ${after} of MAT=${mat} ` +
        `in control record of line ${ofs + 1}.`
      );
    }
    return (
      "The sections of an MF must be in ascending order of MT, " +
      `but encountered MT=${mt} after MT=${orderMt} in MF=${mf} ` +
      `of MAT=${mat} in control record of line ${ofs + 1}.`
    );
  };
  const eofErr = (sectype: string, secnum: unknown): string =>
    "Reached the End-Of-File but still in an open " +
    `${sectype}=${secnum} section. Required Section End ` +
    "records are missing";
  const sendHint = (mf: unknown, mt: unknown): string =>
    endf6 ? "" : ` The tape structure requires a SEND record after MF=${mf}/MT=${mt}.`;
  const fendHint = (mf: unknown): string => (endf6 ? "" : ` The tape structure requires a FEND record after MF=${mf}.`);

  let ofs = 0;
  if (lines.length === 0) throw new UnexpectedEndOfInputError("expected input but consumed all lines");
  while (isBlankLine(lines[ofs]!)) {
    if (!ignoreBlankLines) throw new BlankLineError(blankLineMessage(ofs + 1));
    ofs += 1;
    if (ofs >= lines.length) throw new UnexpectedEndOfInputError("expected input but consumed all lines");
  }
  const sections: SplitSection[] = [];
  if (!acceptNonAscii) checkLineAscii(lines[ofs]!, ofs + 1, width);
  const th = readCtrl(lines[ofs]!, false, readOpts);
  if (th.MAT < 0 || th.MF !== 0 || th.MT !== 0) {
    if (!ignoreMissingTpid) {
      throw new UnexpectedControlRecordError(
        "tape head (TPID) must contain MF=0, MT=0 and a MAT number " +
          "that is not negative in control record " +
          `but contains MAT=${th.MAT}, MF=${th.MF}, MT=${th.MT}.`,
      );
    }
    ofs -= 1;
  } else {
    sections.push([th.MF, th.MT, [lines[0]!]]);
    if (lineNumbers !== null) lineNumbers.push([ofs]);
  }
  let secLevel = 0;
  let lastMat: number | null = null;
  let lastMf: number | null = null;
  let lastMt: number | null = null;
  let regularSec: string[] = [];
  let regularNums: number[] = [];
  let regularMf: number | null = null;
  let regularMt: number | null = null;
  let materialEnded = false;
  const seen: Set<string> | null = endf6 ? null : new Set();
  let separated = true;
  let tendSeen = false;
  let mat = 0;
  let mf = 0;
  let mt = 0;
  const ctrlOfs = 6 * width;
  const nlines = lines.length;
  while (ofs < nlines - 1) {
    ofs += 1;
    const line = lines[ofs]!;
    if (isBlankLine(line)) {
      if (secLevel === -1 || tendSeen) continue;
      if (ignoreBlankLines) continue;
      throw new BlankLineError(blankLineMessage(ofs + 1));
    }
    if (!acceptNonAscii) checkLineAscii(line, ofs + 1, width);
    if (secLevel === -1) {
      throw new UnexpectedControlRecordError(
        "Already encountered Tape End (TEND) record. Nothing else is allowed to follow afterwards.",
      );
    }
    const d = readCtrlFields(line, ctrlOfs);
    mat = d.MAT;
    mf = d.MF;
    mt = d.MT;
    const isRegular = mat !== 0 && mf !== 0 && mt !== 0;
    if (isRegular && !ignoreSendRecords) {
      if (!endf6 && secLevel >= 3 && (lastMt !== mt || lastMf !== mf || lastMat !== mat) && !ts.send(lastMf!, lastMt!)) {
        secLevel = 2;
      }
      if (!endf6 && secLevel === 2 && lastMf !== mf && !ts.fend(lastMf!)) secLevel = 1;
      if (secLevel >= 3 && lastMt !== mt) {
        throw new UnexpectedControlRecordError(
          controlErr("MT", mt, lastMt, ofs) + sendHint(lastMf, lastMt) + longLineHint(line, ofs + 1),
        );
      }
      if (secLevel >= 2 && lastMf !== mf) {
        throw new UnexpectedControlRecordError(
          controlErr("MF", mf, lastMf, ofs) +
            (secLevel === 2 ? fendHint(lastMf) : sendHint(lastMf, lastMt)) +
            longLineHint(line, ofs + 1),
        );
      }
      if (secLevel >= 1 && lastMat !== mat) {
        throw new UnexpectedControlRecordError(controlErr("MAT", mat, lastMat, ofs) + longLineHint(line, ofs + 1));
      }
    }
    if (isRegular) {
      if (separated || mf !== regularMf || mt !== regularMt) {
        if (materialEnded && !ignoreSendRecords) {
          throw new UnexpectedControlRecordError(
            "No MF/MT section allowed after the MEND record: parse " +
              "reads one material; use parseTape for a tape of " +
              `several materials, in control record of line ${ofs + 1}.` +
              longLineHint(line, ofs + 1),
          );
        }
        if (ignoreSendRecords && orderMat !== null && mat !== orderMat) {
          throw new UnexpectedControlRecordError(
            `A section of MAT=${mat} follows the sections of ` +
              `MAT=${orderMat}: parse reads one material; use ` +
              "parseTape for a tape of several materials, in " +
              `control record of line ${ofs + 1}.` +
              longLineHint(line, ofs + 1),
          );
        }
        if (orderMat === mat && (ignoreSendRecords || secLevel !== 0)) {
          const afterFend = secLevel === 1 && !ignoreSendRecords;
          let wrongOrder: boolean;
          if (endf6) {
            wrongOrder = mf < orderMf || (mf === orderMf && mt <= orderMt) || (mf === orderMf && afterFend);
          } else {
            wrongOrder = ts.mfAscending && (mf < orderMf || (mf === orderMf && afterFend));
            if (!wrongOrder && mf === orderMf && !afterFend && ts.mtAscending(mf)) {
              wrongOrder = mt < orderMt || (mt === orderMt && !ts.repeat(mf, mt));
            }
          }
          if (wrongOrder) {
            throw new UnexpectedControlRecordError(orderErr(mat, mf, mt, afterFend, ofs) + longLineHint(line, ofs + 1));
          }
          if (seen !== null && seen.has(`${mf},${mt}`) && !ts.repeat(mf, mt)) {
            throw new UnexpectedControlRecordError(
              `The section MF=${mf}/MT=${mt} of MAT=${mat} occurs a ` +
                "second time in the material, which the tape " +
                "structure does not allow, in control record of " +
                `line ${ofs + 1}.` +
                longLineHint(line, ofs + 1),
            );
          }
        } else if (seen !== null) {
          seen.clear();
        }
        if (seen !== null) seen.add(`${mf},${mt}`);
        orderMat = mat;
        orderMf = mf;
        orderMt = mt;
        separated = false;
        regularSec = [];
        regularNums = [];
        sections.push([mf, mt, regularSec]);
        if (lineNumbers !== null) lineNumbers.push(regularNums);
        regularMf = mf;
        regularMt = mt;
      }
      regularSec.push(line);
      if (lineNumbers !== null) regularNums.push(ofs);
      secLevel = 3;
      lastMat = mat;
      lastMf = mf;
      lastMt = mt;
      continue;
    }
    separated = true;
    if (ignoreSendRecords) {
      readSend([line], 0, readOpts);
      if (mat === -1 && mf === 0 && mt === 0) tendSeen = true;
      continue;
    }
    if (!endf6) {
      if (secLevel === 3 && !ts.send(lastMf!, lastMt!)) {
        if (mf !== 0 && mt === 0) {
          throw new UnexpectedControlRecordError(
            `Unexpected SEND record after section MF=${lastMf}/` +
              `MT=${lastMt} of MAT=${lastMat}: the tape structure ` +
              "has no SEND record after this section, in control " +
              `record of line ${ofs + 1}.` +
              longLineHint(line, ofs + 1),
          );
        }
        secLevel = 2;
      }
      if (secLevel === 2 && !ts.fend(lastMf!)) {
        if (mat === lastMat && mf === 0 && mt === 0) {
          throw new UnexpectedControlRecordError(
            `Unexpected FEND record after MF=${lastMf} of ` +
              `MAT=${lastMat}: the tape structure has no FEND record ` +
              "after the sections of this MF, in control record of " +
              `line ${ofs + 1}.` +
              longLineHint(line, ofs + 1),
          );
        }
        if (mf === 0) secLevel = 1;
      }
    }
    if (secLevel >= 2 && mat !== lastMat) {
      throw new UnexpectedControlRecordError(sendErr("MAT", mat, lastMat, ofs) + longLineHint(line, ofs + 1));
    }
    if (secLevel === 1 && mat !== 0) {
      throw new UnexpectedControlRecordError(sendErr("MAT", mat, 0, ofs) + longLineHint(line, ofs + 1));
    }
    if (secLevel >= 3 && mf !== lastMf) {
      throw new UnexpectedControlRecordError(sendErr("MF", mf, lastMf, ofs) + longLineHint(line, ofs + 1));
    }
    if (secLevel < 3 && mf !== 0) {
      throw new UnexpectedControlRecordError(sendErr("MF", mf, 0, ofs) + longLineHint(line, ofs + 1));
    }
    if (secLevel === 0 && mat !== -1) {
      throw new UnexpectedControlRecordError(sendErr("MAT", mat, -1, ofs) + longLineHint(line, ofs + 1));
    }
    secLevel -= 1;
    if (secLevel === 0) materialEnded = true;
    readSend([line], 0, readOpts);
  }
  if (!ignoreSendRecords) {
    if (!endf6) {
      if (secLevel === 3 && !ts.send(lastMf!, lastMt!)) secLevel = 2;
      if (secLevel === 2 && !ts.fend(lastMf!)) secLevel = 1;
    }
    if (secLevel >= 1) {
      const sectype = ["MAT", "MF", "MT"][secLevel - 1]!;
      const secnum = [mat, mf, mt][secLevel - 1];
      throw new UnexpectedEndOfInputError(eofErr(sectype, secnum));
    } else if (secLevel === 0) {
      throw new UnexpectedEndOfInputError("Tape End (TEND) record missing");
    }
  }
  return sections;
}

/** Split into the nested form {MF: {MT: lines}} (port of `split_sections`). */
export function splitSections(lines: readonly string[], readOpts: ReadOpts, tapeStructure: TapeStructure | null = null): Record<number, Record<number, string[]>> {
  const out: Record<number, Record<number, string[]>> = {};
  for (const [mf, mt, seclines] of splitMaterial(lines, readOpts, null, tapeStructure)) {
    const mtdic = (out[mf] ??= {});
    const target = (mtdic[mt] ??= []);
    for (const l of seclines) target.push(l);
  }
  return out;
}
