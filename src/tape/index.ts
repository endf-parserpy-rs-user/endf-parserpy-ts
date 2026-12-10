/**
 * Structural index of a tape: the materials and the byte spans of their
 * sections, built by scanning the control fields without parsing
 * (port of endf_parserpy.tape.index).
 */
import * as fs from "node:fs";
import { TapeStructureError } from "../errors.js";
import { pyFloat } from "../interpreter/pyformat.js";
import { TapeStructure, type TapeStructureSpec } from "../utils/tapeStructure.js";
import { controlInt } from "./records.js";

export const EV_TPID = 0;
export const EV_NO_TPID = 1;
export const EV_BLANK = 2;
export const EV_SECTION = 3;
export const EV_RECORD = 4;

/** A scan event: kind, byte offset, line (latin-1, without newline; null for section runs), MAT, MF, MT. */
export type ScanEvent = [number, number, string | null, number, number, number];

function tapeStructureOf(spec: TapeStructureSpec | TapeStructure | null | undefined): TapeStructure | null {
  if (spec === null || spec === undefined) return null;
  const ts = TapeStructure.fromSpec(spec);
  return ts.isEndf6 ? null : ts;
}

function pyStrip(s: string): string {
  return s.replace(/^[\s\x1c-\x1f\x85]+|[\s\x1c-\x1f\x85]+$/g, "");
}

function tryFloat(s: string): number | null {
  try {
    return pyFloat(s);
  } catch {
    return null;
  }
}

/** The value of a float field, tolerant of the ENDF notation without exponent letter. */
export function endfFloat(fieldText: string): number | null {
  const text = pyStrip(fieldText).replace(/D/g, "e").replace(/d/g, "e");
  if (text === "") return null;
  const v = tryFloat(text);
  if (v !== null) return v;
  for (let i = text.length - 1; i > 0; i--) {
    if ("+-".includes(text[i]!) && !"eE".includes(text[i - 1]!)) {
      return tryFloat(text.slice(0, i) + "e" + text.slice(i));
    }
  }
  return null;
}

function roundHalfEven(x: number): number {
  const r = Math.round(x);
  return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

function readZaAwr(line: string): [number | null, number | null] {
  const za = endfFloat(line.slice(0, 11));
  const awr = endfFloat(line.slice(11, 22));
  return [za !== null && Number.isFinite(za) ? roundHalfEven(za) : null, awr];
}

/** Byte span of a section in the source. */
export interface SectionIndexEntry {
  offset: number;
  length: number;
  lineCount: number;
}

/** A material of the tape. */
export class MaterialIndexEntry {
  /** sections by "MF,MT" (the first occurrence of repeated sections) */
  readonly sections = new Map<string, SectionIndexEntry>();
  /** all sections in tape order if the material has repeated sections, else null */
  repeatedSections: [[number, number], SectionIndexEntry][] | null = null;
  constructor(
    readonly position: number,
    readonly mat: number,
    readonly za: number | null,
    readonly awr: number | null,
    readonly byteOffset: number,
    public byteLength: number,
  ) {}

  /** The sections in tape order as [[MF, MT], entry] pairs. */
  get sectionList(): [[number, number], SectionIndexEntry][] {
    if (this.repeatedSections !== null) return [...this.repeatedSections];
    return [...this.sections].map(([k, e]) => [k.split(",").map(Number) as [number, number], e]);
  }

  get hasRepeatedSections(): boolean {
    return this.repeatedSections !== null;
  }

  /** The [MF, MT] labels of the sections (each once, in tape order). */
  sectionKeys(): [number, number][] {
    return [...this.sections.keys()].map((k) => k.split(",").map(Number) as [number, number]);
  }
}

export class ScanState {
  materials: MaterialIndexEntry[] = [];
  cur: MaterialIndexEntry | null = null;
  secKey: [number, number] | null = null;
  secOffset = 0;
  secLength = 0;
  secLines = 0;
  prevCtrl: string | null = null;
  tpid: [string, number, number] | null = null;
  headDone = false;
  done = false;
  duplicate: [number, number, [number, number], number, number] | null = null;

  constructor(
    readonly ignoreMissingTpid = false,
    readonly events: ScanEvent[] | null = null,
    readonly lenient = false,
    readonly ts: TapeStructure | null = null,
  ) {}

  storeSection(key: [number, number], entry: SectionIndexEntry): void {
    const cur = this.cur!;
    const k = `${key[0]},${key[1]}`;
    const first = cur.sections.get(k);
    if (cur.repeatedSections !== null) cur.repeatedSections.push([key, entry]);
    if (first === undefined) cur.sections.set(k, entry);
    else if (this.ts !== null && this.ts.repeat(key[0], key[1])) {
      if (cur.repeatedSections === null) cur.repeatedSections = [...cur.sectionList, [key, entry]];
    } else if (this.duplicate === null) {
      this.duplicate = [cur.position, cur.mat, key, first.offset, entry.offset];
    }
  }

  flushSection(): void {
    if (this.secKey !== null && this.cur !== null) {
      this.storeSection(this.secKey, { offset: this.secOffset, length: this.secLength, lineCount: this.secLines });
    }
    this.secKey = null;
  }

  closeMaterial(end: number): void {
    this.flushSection();
    this.cur!.byteLength = end - this.cur!.byteOffset;
    this.materials.push(this.cur!);
    this.cur = null;
  }

  result(end: number | null = null, lineNumbers: ((offsets: number[]) => Map<number, number>) | null = null): [MaterialIndexEntry[], [string, number, number] | null] {
    if (!this.headDone) throw new TapeStructureError("the tape does not contain any records");
    if (this.cur !== null && this.lenient && end !== null) this.closeMaterial(end);
    if (this.duplicate !== null) throw this.duplicateError(lineNumbers);
    if (this.cur !== null) {
      throw new TapeStructureError("the tape ends in the middle of a material; the final MEND or TEND record is missing");
    }
    return [this.materials, this.tpid];
  }

  private duplicateError(lineNumbers: ((offsets: number[]) => Map<number, number>) | null): TapeStructureError {
    const [position, mat, [mf, mt], first, second] = this.duplicate!;
    let where = `at byte offsets ${first} and ${second}`;
    if (lineNumbers !== null) {
      const lines = lineNumbers([first, second]);
      where = `in lines ${lines.get(first)} and ${lines.get(second)}`;
    }
    return new TapeStructureError(
      `section MF=${mf}/MT=${mt} of MAT ${mat} occurs a second time in the material at position ${position}: the sections start ${where}; a material can hold only one section with the same MF and MT numbers`,
    );
  }
}

function consumeRun(st: ScanState, mat: number, mf: number, mt: number, offset: number, length: number, lineCount: number, headLine: string): void {
  if (mat === -1 && !st.lenient) {
    st.done = true;
    return;
  }
  if (mat > 0 && mf > 0 && mt > 0) {
    if (st.lenient && st.cur !== null && mat !== st.cur.mat) st.closeMaterial(offset);
    if (st.cur === null) {
      const [za, awr] = readZaAwr(headLine);
      st.cur = new MaterialIndexEntry(st.materials.length, mat, za, awr, offset, 0);
    }
    if (st.secKey === null || st.secKey[0] !== mf || st.secKey[1] !== mt) {
      st.flushSection();
      st.secKey = [mf, mt];
      st.secOffset = offset;
      st.secLength = 0;
      st.secLines = 0;
    }
    st.secLength += length;
    st.secLines += lineCount;
  } else if (mf !== 0 && mt === 0) {
    if (st.secKey !== null && st.cur !== null) {
      st.storeSection(st.secKey, { offset: st.secOffset, length: st.secLength + length, lineCount: st.secLines + lineCount });
    }
    st.secKey = null;
  } else if (mat === 0 && mf === 0 && mt === 0) {
    st.flushSection();
    if (st.cur !== null) st.closeMaterial(offset + length);
  } else {
    st.flushSection();
  }
}

const bytesStrip = (s: string): string => s.replace(/^[ \t\n\r\x0b\x0c]+|[ \t\n\r\x0b\x0c]+$/g, "");

function scanTpid(st: ScanState, part: string, offset: number, byteLength: number): boolean {
  if (bytesStrip(part) !== "") {
    const mat = controlInt(part.slice(66, 70));
    const mf = controlInt(part.slice(70, 72));
    const mt = controlInt(part.slice(72, 75));
    if (mat < 0 || mf !== 0 || mt !== 0) {
      if (st.ignoreMissingTpid) {
        st.headDone = true;
        return false;
      }
      st.events?.push([EV_NO_TPID, offset, part, mat, mf, mt]);
      throw new TapeStructureError(`the tape does not begin with a tape head (TPID) record (found MAT=${mat}, MF=${mf}, MT=${mt})`);
    }
    st.tpid = [part.replace(/\r+$/, ""), offset, byteLength];
    st.headDone = true;
    st.events?.push([EV_TPID, offset, part, mat, mf, mt]);
  } else {
    st.events?.push([EV_BLANK, offset, part, 0, 0, 0]);
  }
  return true;
}

function scanRecord(st: ScanState, part: string, offset: number, byteLength: number): void {
  const ctrl = part.slice(66, 75);
  if (ctrl === st.prevCtrl) {
    st.secLength += byteLength;
    st.secLines += 1;
    return;
  }
  if (bytesStrip(part) === "") {
    st.events?.push([EV_BLANK, offset, part, 0, 0, 0]);
    return;
  }
  const mat = controlInt(ctrl.slice(0, 4));
  const mf = controlInt(ctrl.slice(4, 6));
  const mt = controlInt(ctrl.slice(6, 9));
  const regular = mat > 0 && mf > 0 && mt > 0;
  st.events?.push([regular ? EV_SECTION : EV_RECORD, offset, part, mat, mf, mt]);
  consumeRun(st, mat, mf, mt, offset, byteLength, 1, part);
  st.prevCtrl = regular ? ctrl : null;
}

/** Scan records given as [byte length (with newline), line content] pairs. */
function scanRecords(st: ScanState, records: Iterable<[number, string]>, recordLines: Map<number, number> | null): void {
  let offset = 0;
  let lineno = 0;
  for (const [byteLength, part] of records) {
    lineno += 1;
    if (!st.headDone) {
      if (!scanTpid(st, part, offset, byteLength)) {
        recordLines?.set(offset, lineno);
        scanRecord(st, part, offset, byteLength);
      }
    } else if (part.slice(66, 75) === st.prevCtrl) {
      st.secLength += byteLength;
      st.secLines += 1;
    } else {
      recordLines?.set(offset, lineno);
      scanRecord(st, part, offset, byteLength);
      if (st.done) break;
    }
    offset += byteLength;
  }
}

/** The lines of a latin-1 buffer as [byte length, content] pairs (content without "\n"). */
function* bufferRecords(text: string): Generator<[number, string]> {
  let pos = 0;
  while (pos < text.length) {
    const nl = text.indexOf("\n", pos);
    if (nl === -1) {
      yield [text.length - pos, text.slice(pos)];
      return;
    }
    yield [nl + 1 - pos, text.slice(pos, nl)];
    pos = nl + 1;
  }
}

/** Line numbers (from 1) of byte offsets in a latin-1 text. */
export function textLineNumbers(text: string, offsets: number[]): Map<number, number> {
  const targets = [...new Set(offsets)].sort((a, b) => a - b);
  const result = new Map<number, number>();
  let count = 0;
  let pos = 0;
  for (const t of targets) {
    for (;;) {
      const nl = text.indexOf("\n", pos);
      if (nl === -1 || nl >= t) break;
      count += 1;
      pos = nl + 1;
    }
    result.set(t, count + 1);
  }
  return result;
}

/** Scan a whole file into a scan state. */
export function scanFileInto(st: ScanState, text: string): void {
  scanRecords(st, bufferRecords(text), null);
}

function* lineRecords(lines: Iterable<string>): Generator<[number, string]> {
  for (const line of lines) {
    const stripped = line.replace(/[\r\n]+$/, "");
    // latin-1 encoding with errors="replace": each code point is one byte
    let content = "";
    for (const ch of stripped) content += ch.codePointAt(0)! <= 0xff ? ch : "?";
    yield [content.length + 1, content];
  }
}

function sourceStat(path: string): { size: number; mtimeNs: bigint } {
  const st = fs.statSync(path, { bigint: true });
  return { size: Number(st.size), mtimeNs: st.mtimeNs };
}

/** Index of the materials of a tape and the byte spans of their sections. */
export class TapeIndex {
  readonly materials: MaterialIndexEntry[];
  private readonly byMatMap = new Map<number, number[]>();
  private readonly byZaMap = new Map<number, number[]>();

  constructor(
    materials: Iterable<MaterialIndexEntry>,
    readonly tpidLine: string | null,
    readonly tpidOffset: number | null,
    readonly tpidLength: number | null,
    readonly source: string | null = null,
    readonly sourceSize: number | null = null,
    readonly sourceMtimeNs: bigint | null = null,
  ) {
    this.materials = [...materials];
    for (const e of this.materials) {
      if (!this.byMatMap.has(e.mat)) this.byMatMap.set(e.mat, []);
      this.byMatMap.get(e.mat)!.push(e.position);
      if (e.za !== null) {
        if (!this.byZaMap.has(e.za)) this.byZaMap.set(e.za, []);
        this.byZaMap.get(e.za)!.push(e.position);
      }
    }
  }

  /** Index a tape file. */
  static fromFile(path: string, opts: { ignoreMissingTpid?: boolean; tapeStructure?: TapeStructureSpec | TapeStructure | null } = {}): TapeIndex {
    path = String(path);
    const st = new ScanState(opts.ignoreMissingTpid ?? false, null, false, tapeStructureOf(opts.tapeStructure));
    const text = fs.readFileSync(path, "latin1");
    scanFileInto(st, text);
    const [materials, tpid] = st.result(null, (offsets) => textLineNumbers(text, offsets));
    return TapeIndex.fromScan(path, materials, tpid);
  }

  static fromScan(path: string, materials: MaterialIndexEntry[], tpid: [string, number, number] | null): TapeIndex {
    const stat = sourceStat(path);
    const [line, ofs, len] = tpid ?? [null, null, null];
    return new TapeIndex(materials, line, ofs, len, path, stat.size, stat.mtimeNs);
  }

  /** Index a tape given as lines. */
  static fromLines(
    lines: Iterable<string>,
    source: string | null = null,
    opts: { ignoreMissingTpid?: boolean; tapeStructure?: TapeStructureSpec | TapeStructure | null } = {},
  ): TapeIndex {
    const st = new ScanState(opts.ignoreMissingTpid ?? false, null, false, tapeStructureOf(opts.tapeStructure));
    const recordLines = new Map<number, number>();
    scanRecords(st, lineRecords(lines), recordLines);
    const [materials, tpid] = st.result(null, (offsets) => new Map(offsets.map((o) => [o, recordLines.get(o)!])));
    const [line, ofs, len] = tpid ?? [null, null, null];
    return new TapeIndex(materials, line, ofs, len, source);
  }

  /** Positions of the materials with this MAT number. */
  byMat(mat: number): number[] {
    return [...(this.byMatMap.get(mat) ?? [])];
  }

  /** Positions of the materials with this ZA number. */
  byZa(za: number): number[] {
    return [...(this.byZaMap.get(za) ?? [])];
  }

  get length(): number {
    return this.materials.length;
  }

  at(position: number): MaterialIndexEntry {
    const e = this.materials[position < 0 ? this.materials.length + position : position];
    if (e === undefined) throw new RangeError("list index out of range");
    return e;
  }

  [Symbol.iterator](): Iterator<MaterialIndexEntry> {
    return this.materials[Symbol.iterator]();
  }

  toString(): string {
    return `TapeIndex(${this.materials.length} materials${this.source ? `, source='${this.source}'` : ""})`;
  }
}
