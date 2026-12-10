/**
 * Check of the framing of a tape: the TPID, SEND, FEND, MEND and TEND
 * records, the order of the sections and blank lines, without parsing
 * the sections (port of endf_parserpy.tape.framing).
 */
import * as fs from "node:fs";
import { TapeStructureError } from "../errors.js";
import { ctrlFieldValue } from "../interpreter/records.js";
import { ENDF6, TapeStructure, type TapeStructureSpec } from "../utils/tapeStructure.js";
import { EV_BLANK, EV_NO_TPID, EV_SECTION, EV_TPID, ScanState, scanFileInto, TapeIndex, textLineNumbers, type ScanEvent } from "./index.js";

/** A problem found by {@link checkFraming}. */
export class FramingProblem {
  constructor(
    readonly line: number,
    readonly message: string,
  ) {}
  toString(): string {
    return `line ${this.line}: ${this.message}`;
  }
}

type Numbers = [number, number, number];

const CTRL_FIELDS: [string, number, number, string][] = [
  ["MAT", 66, 70, "67-70"],
  ["MF", 70, 72, "71-72"],
  ["MT", 72, 75, "73-75"],
];
const NON_PRINTABLE = /[^\x20-\x7e]/;
const PLAIN_NUMBER = /^ *([+-]?(?:[0-9]*\.)?[0-9]+)(?:([+-][0-9]+))? *$/;
const INT_NUMBER = /^ *[+-]?[0-9]+ *$/;
const FIELD_WIDTH = 11;
const AFTER_TEND = "only blank lines may follow the TEND record (the end of the tape), found a line that is not blank";

const isParserBlank = (line: string): boolean => line.replace(/\r+$/, "").replace(/^[ \t]+|[ \t]+$/g, "") === "";
const asciiStrip = (s: string): string => s.replace(/^[ \t\n\r\x0b\x0c]+|[ \t\n\r\x0b\x0c]+$/g, "");

function pyFloatOrNull(text: string): number | null {
  const t = text.replace(/^[\s]+|[\s]+$/g, "").replace(/_/g, "");
  if (!/^[+-]?((\d+\.?\d*|\.\d+)([eE][+-]?\d+)?|inf(inity)?|nan)$/i.test(t)) return null;
  return Number(t.replace(/inf(inity)?/i, "Infinity"));
}

function isZeroFloat(field: string, acceptSpaces: boolean, acceptDExponent: boolean): boolean {
  if (asciiStrip(field) === "") return true;
  const m = PLAIN_NUMBER.exec(field);
  if (m !== null) return Number(m[1]) === 0;
  let text = field;
  if (acceptSpaces) text = text.replace(/ /g, "");
  if (acceptDExponent) text = text.replace(/D/g, "E").replace(/d/g, "e");
  text = text.replace(/(?<=[0-9])([+-])/g, "E$1");
  const v = pyFloatOrNull(text);
  return v !== null && v === 0;
}

function isZeroInt(field: string): boolean {
  if (asciiStrip(field) === "") return true;
  return INT_NUMBER.test(field) && parseInt(field, 10) === 0;
}

function nonzeroFields(line: string, acceptSpaces: boolean, acceptDExponent: boolean): number[] {
  const content = line.slice(0, 66).padEnd(66);
  const bad: number[] = [];
  for (let k = 0; k < 6; k++) {
    const field = content.slice(k * FIELD_WIDTH, (k + 1) * FIELD_WIDTH);
    const ok = k < 2 ? isZeroFloat(field, acceptSpaces, acceptDExponent) : isZeroInt(field);
    if (!ok) bad.push(k + 1);
  }
  return bad;
}

const ctrl = (mat: number | null, mf: number | null, mt: number | null): string => `MAT/MF/MT ${mat}/${mf}/${mt}`;

function describe(kind: string, [mat, mf, mt]: Numbers): string {
  if (kind === "section") return `a record of section MF=${mf}/MT=${mt} of MAT ${mat}`;
  if (kind === "other") {
    return `a record with ${ctrl(mat, mf, mt)}, which is neither a record of a section nor a SEND, FEND, MEND or TEND record`;
  }
  return `a ${kind} record (${ctrl(mat, mf, mt)})`;
}

function kindOf(mat: number, mf: number, mt: number): string {
  if (mat === -1) return "TEND";
  if (mt !== 0) return mat > 0 && mf > 0 && mt > 0 ? "section" : "other";
  if (mf !== 0) return "SEND";
  if (mat === 0) return "MEND";
  return "FEND";
}

const eq = (a: readonly number[] | null, b: readonly number[] | null): boolean =>
  a !== null && b !== null && a.length === b.length && a.every((x, i) => x === b[i]);

class Checker {
  ctrlCache = new Map<string, [Numbers | null, string]>();
  contentCache = new Map<string, number[]>();
  ts: TapeStructure;
  problems: [number | null, string][] = [];
  level = 0;
  mat: number | null = null;
  mf: number | null = null;
  mt: number | null = null;
  materials = 0;
  sections = new Set<string>();
  lastSection: Numbers | null = null;
  separated = true;
  afterFend = false;
  tendSeen = false;
  assumedSend: Numbers | null = null;

  constructor(
    readonly checkAscii: boolean,
    readonly numberOpts: [boolean, boolean],
    readonly structure = true,
    ts: TapeStructure | null = null,
  ) {
    this.ts = ts ?? ENDF6;
  }

  problem(offset: number | null, message: string): void {
    this.problems.push([offset, message]);
  }

  implicitEnds(): void {
    if (this.level === 3 && !this.ts.send(this.mf!, this.mt!)) this.level = 2;
    if (this.level === 2 && !this.ts.fend(this.mf!)) this.level = 1;
  }

  expected(): string {
    const { mat, mf, mt, ts } = this;
    if (this.level === 3 && !ts.send(mf!, mt!)) {
      if (ts.fend(mf!)) {
        return `a record of section MF=${mf}/MT=${mt} of MAT ${mat}, a section of MF=${mf} of MAT ${mat} or the FEND record (${ctrl(mat, 0, 0)})`;
      }
      return `a record of section MF=${mf}/MT=${mt} of MAT ${mat}, a section of MAT ${mat} or the MEND record (${ctrl(0, 0, 0)})`;
    }
    if (this.level === 2 && !ts.fend(mf!)) return `a section of MAT ${mat} or the MEND record (${ctrl(0, 0, 0)})`;
    if (this.level === 3) return `a record of section MF=${mf}/MT=${mt} of MAT ${mat} or its SEND record (${ctrl(mat, mf, 0)})`;
    if (this.level === 2) return `a section of MF=${mf} of MAT ${mat} or the FEND record (${ctrl(mat, 0, 0)})`;
    if (this.level === 1) return `a section of MAT ${mat} or the MEND record (${ctrl(0, 0, 0)})`;
    if (this.materials === 0) return `a section or the TEND record (${ctrl(-1, 0, 0)})`;
    return `a section of a new material or the TEND record (${ctrl(-1, 0, 0)})`;
  }

  mismatch(offset: number, kind: string, numbers: Numbers, note: string | null = null): void {
    let message = `expected ${this.expected()}, found ${describe(kind, numbers)}`;
    if (note) message += `; ${note}`;
    this.problem(offset, message);
  }

  controlNumbers(offset: number, line: string): Numbers | null {
    const key = line.slice(66, 75);
    let cached = this.ctrlCache.get(key);
    if (cached === undefined) {
      const numbers: (number | null)[] = [];
      const invalid: string[] = [];
      for (const [name, a, b, columns] of CTRL_FIELDS) {
        const field = line.slice(a, b);
        const value = ctrlFieldValue(field);
        if (value === null) invalid.push(`invalid ${name} field "${field}" (columns ${columns})`);
        numbers.push(value);
      }
      cached = [invalid.length ? null : (numbers as Numbers), invalid.join(", ")];
      this.ctrlCache.set(key, cached);
    }
    const [numbers, invalid] = cached;
    if (invalid) {
      this.problem(offset, invalid);
      return null;
    }
    return numbers;
  }

  checkLine(offset: number, line: string, kind: string): void {
    if (this.checkAscii) {
      const m = NON_PRINTABLE.exec(line.replace(/\r+$/, ""));
      if (m !== null) {
        const what = kind === "other" || kind === "blank" ? "line" : `${kind} record`;
        const code = m[0].charCodeAt(0).toString(16).padStart(2, "0");
        this.problem(
          offset,
          `column ${m.index + 1} of the ${what} contains the byte 0x${code}, which is not a printable ASCII character (codes 32 to 126) as required by the ENDF-6 format; use the option acceptNonAscii: true to accept it`,
        );
      }
    }
    if (["SEND", "FEND", "MEND", "TEND"].includes(kind)) {
      const content = line.slice(0, 66).replace(/\r+$/, "");
      let bad = this.contentCache.get(content);
      if (bad === undefined) {
        bad = nonzeroFields(content, ...this.numberOpts);
        this.contentCache.set(content, bad);
      }
      if (bad.length) {
        const fields = bad.length === 1 ? `field ${bad[0]} is` : `fields ${bad.join(", ")} are`;
        const text = content.replace(/[\s\x1c-\x1f\x85]+$/, "");
        this.problem(offset, `the fields 1-6 (columns 1-66) of the ${kind} record must be zero or blank, but ${fields} not: "${text}"`);
      }
    }
  }

  section(offset: number, numbers: Numbers): void {
    const [mat, mf, mt] = numbers;
    let level = this.level;
    const assumedSend = this.assumedSend;
    this.assumedSend = null;
    if (level === 3 && mat === this.mat && mf === this.mf && mt === this.mt) return;
    if (level === 2 && eq(numbers, assumedSend)) {
      this.level = 3;
      return;
    }
    if (level >= 2 && !(level === 3 && mf === this.mf && mt === this.mt)) {
      this.implicitEnds();
      if (this.level < level && this.level === 1 && mat === this.mat) {
        [this.mat, this.mf, this.mt] = [mat, mf, mt];
        this.level = 3;
        return;
      }
      level = this.level;
    }
    if (level === 3 && mf === this.mf && mt === this.mt) {
      this.mismatch(offset, "section", numbers);
      return;
    }
    if (level === 3) this.mismatch(offset, "section", numbers, `the SEND record of section MF=${this.mf}/MT=${this.mt} is missing`);
    else if (level === 2 && mat === this.mat && mf !== this.mf) {
      this.mismatch(offset, "section", numbers, `the FEND record of MF=${this.mf} is missing`);
    } else if ((level === 1 || level === 2) && mat !== this.mat) {
      const missing = level === 1 ? "MEND record is" : "FEND and MEND records are";
      this.mismatch(offset, "section", numbers, `the ${missing} missing`);
    }
    if (level === 0 || mat !== this.mat) this.materials += 1;
    [this.mat, this.mf, this.mt] = [mat, mf, mt];
    this.level = 3;
  }

  order(offset: number, numbers: Numbers): void {
    const [mat, mf, mt] = numbers;
    const ts = this.ts;
    const last = this.lastSection;
    if (!this.separated && last !== null && mf === last[1] && mt === last[2]) return;
    const afterFend = this.afterFend;
    this.afterFend = false;
    this.separated = false;
    this.lastSection = numbers;
    const key = `${mf},${mt}`;
    if (last === null || mat !== last[0] || (this.structure && this.level === 0)) {
      this.sections = new Set([key]);
      return;
    }
    const [, lastMf, lastMt] = last;
    const mtAsc = ts.mtAscending(mf) && !(afterFend && this.structure);
    if (this.sections.has(key) && !ts.repeat(mf, mt)) {
      const message = ts.isEndf6
        ? `section MF=${mf}/MT=${mt} of MAT ${mat} occurs a second time in the material`
        : `section MF=${mf}/MT=${mt} of MAT ${mat} occurs a second time in the material, which the tape structure does not allow`;
      this.problem(offset, message);
    } else if (!ts.mfAscending) {
      if (mf === lastMf && mtAsc && mt < lastMt) {
        this.problem(
          offset,
          `section MF=${mf}/MT=${mt} of MAT ${mat} follows section MF=${lastMf}/MT=${lastMt}; the tape structure requires ascending MT within an MF`,
        );
      }
    } else if (mf === lastMf && afterFend && this.structure) {
      this.problem(
        offset,
        `section MF=${mf}/MT=${mt} of MAT ${mat} follows the FEND record of MF=${lastMf}; the FEND record ends the MF, so that the next section must have a greater MF`,
      );
    } else if (mf < lastMf || (mf === lastMf && mtAsc && mt < lastMt)) {
      this.problem(
        offset,
        `section MF=${mf}/MT=${mt} of MAT ${mat} follows section MF=${lastMf}/MT=${lastMt}; the sections of a material must be in ascending order of MF, and of MT within an MF`,
      );
    }
    this.sections.add(key);
  }

  endRecord(offset: number, kind: string, numbers: Numbers): void {
    this.assumedSend = null;
    const [mat, mf] = numbers;
    let level = this.level;
    if (level === 3 && kind === "SEND" && !this.ts.send(this.mf!, this.mt!)) {
      this.mismatch(offset, kind, numbers);
      this.level = 2;
      return;
    }
    if (kind === "FEND" || kind === "MEND" || kind === "TEND") {
      if (level === 3 && !this.ts.send(this.mf!, this.mt!)) this.level = level = 2;
      if (level === 2 && kind === "FEND" && !this.ts.fend(this.mf!)) {
        this.mismatch(offset, kind, numbers);
        this.level = 1;
        return;
      }
      if (level === 2 && kind !== "FEND" && !this.ts.fend(this.mf!)) this.level = level = 1;
    }
    if (kind === "SEND") {
      if (level === 3) {
        if (!eq(numbers, [this.mat!, this.mf!, 0])) this.mismatch(offset, kind, numbers);
        this.level = 2;
      } else this.mismatch(offset, kind, numbers);
    } else if (kind === "FEND") {
      if (level === 3) {
        this.mismatch(offset, kind, numbers, `the SEND record of section MF=${this.mf}/MT=${this.mt} is missing`);
        this.level = 1;
      } else if (level === 2) {
        if (mat !== this.mat) this.mismatch(offset, kind, numbers);
        this.level = 1;
      } else this.mismatch(offset, kind, numbers);
    } else if (kind === "MEND") {
      if (level === 2 || level === 3) {
        const missing = level === 3 ? "SEND and FEND records are" : "FEND record is";
        this.mismatch(offset, kind, numbers, `the ${missing} missing`);
        this.level = 0;
      } else if (level === 1) this.level = 0;
      else this.mismatch(offset, kind, numbers);
    } else if (kind === "TEND") {
      if (level > 0) {
        const missing = ({ 1: "MEND record is", 2: "FEND and MEND records are", 3: "SEND, FEND and MEND records are" } as Record<number, string>)[level];
        this.mismatch(offset, kind, numbers, `the ${missing} missing`);
      } else if (!eq(numbers, [-1, 0, 0])) this.mismatch(offset, kind, numbers);
      this.level = -1;
    } else {
      this.mismatch(offset, kind, numbers);
    }
    void mf;
  }

  endOfFile(offset: number | null): void {
    this.implicitEnds();
    const missing = ({ 3: "SEND, FEND, MEND and TEND records", 2: "FEND, MEND and TEND records", 1: "MEND and TEND records", 0: "TEND record" } as Record<number, string>)[this.level];
    const verb = this.level === 0 ? "is" : "are";
    this.problem(offset, `the file ends here, the ${missing} ${verb} missing`);
  }
}

function tailAfter(text: string, offset: number): number | null {
  let pos = offset;
  const lines = text.slice(offset).split("\n");
  const last = lines.pop()!;
  for (const line of lines) {
    if (!isParserBlank(line)) return pos;
    pos += line.length + 1;
  }
  if (last && !isParserBlank(last)) return pos;
  return null;
}

export interface FramingOptions {
  ignoreSendRecords?: boolean;
  ignoreBlankLines?: boolean;
  ignoreMissingTpid?: boolean;
  acceptNonAscii?: boolean;
  acceptSpaces?: boolean;
  acceptDExponent?: boolean;
  tapeStructure?: TapeStructureSpec | TapeStructure | null;
}

/**
 * Check the framing of a tape file (end records, order of sections, blank
 * lines) without parsing the sections; returns the problems found.
 */
export function checkFraming(path: string, opts: FramingOptions = {}): FramingProblem[] {
  return checkFramingAndIndex(path, opts)[0];
}

export function checkFramingAndIndex(path: string, opts: FramingOptions = {}): [FramingProblem[], TapeIndex | null, TapeStructureError | null] {
  path = String(path);
  const events: ScanEvent[] = [];
  const lenient = Boolean(opts.ignoreSendRecords);
  const ts = TapeStructure.fromSpec(opts.tapeStructure ?? null);
  const st = new ScanState(opts.ignoreMissingTpid ?? false, events, lenient, ts);
  let index: TapeIndex | null = null;
  let error: TapeStructureError | null = null;
  const text = fs.readFileSync(path, "latin1");
  try {
    scanFileInto(st, text);
    const [materials, tpid] = st.result(text.length, (offsets) => textLineNumbers(text, offsets));
    index = TapeIndex.fromScan(path, materials, tpid);
  } catch (exc) {
    if (!(exc instanceof TapeStructureError)) throw exc;
    error = exc;
  }
  return [checkEvents(text, events, ts, opts), index, error];
}

function checkEvents(text: string, events: ScanEvent[], ts: TapeStructure, opts: FramingOptions): FramingProblem[] {
  const checkStructure = !opts.ignoreSendRecords;
  const checker = new Checker(!opts.acceptNonAscii, [Boolean(opts.acceptSpaces), Boolean(opts.acceptDExponent)], checkStructure, ts);
  let endOffset: number | null = null;
  let numbersSend: Numbers | null = null;
  for (const [kind, offset, line0, mat, mf, mt] of events) {
    const line = line0 ?? "";
    if (checker.level === -1) {
      if (kind === EV_BLANK && isParserBlank(line)) continue;
      checker.problem(offset, AFTER_TEND);
      break;
    }
    if (kind === EV_BLANK) {
      if (!isParserBlank(line)) {
        checker.checkLine(offset, line, "blank");
        if (checkStructure) checker.problem(offset, "the line holds whitespace other than blanks and tabs; it is neither a blank line nor a record");
      } else if (!opts.ignoreBlankLines && !checker.tendSeen) {
        checker.problem(offset, "blank line");
      }
      continue;
    }
    if (kind === EV_TPID) {
      checker.controlNumbers(offset, line.replace(/\r+$/, "").padEnd(75));
      continue;
    }
    if (kind === EV_NO_TPID) {
      checker.problem(offset, `the tape does not begin with a tape head (TPID) record (found ${ctrl(mat, mf, mt)})`);
      return withLineNumbers(text, checker.problems);
    }
    if (kind === EV_SECTION) {
      checker.order(offset, [mat, mf, mt]);
      if (checkStructure) checker.section(offset, [mat, mf, mt]);
      continue;
    }
    const padded = line.replace(/\r+$/, "").padEnd(75);
    const numbers = checker.controlNumbers(offset, padded);
    let strict: Numbers = numbers ?? [mat, mf, mt];
    let recKind = kindOf(...strict);
    if (recKind === "section") {
      checker.order(offset, strict);
      if (checkStructure) checker.section(offset, strict);
      continue;
    }
    checker.separated = true;
    checker.checkLine(offset, line, recKind);
    if (mat === -1 && checkStructure) endOffset = offset + line.length + 1;
    if (!checkStructure) {
      if (recKind === "other" && numbers !== null) checker.problem(offset, `found ${describe(recKind, numbers)}`);
      else if (eq(numbers, [-1, 0, 0])) checker.tendSeen = true;
      continue;
    }
    if (numbers === null && recKind === "other") continue;
    if (numbers === null) {
      const expected = ({ 3: "SEND", 2: "FEND", 1: "MEND", 0: "TEND" } as Record<number, string>)[checker.level];
      if (expected !== undefined) {
        recKind = expected;
        if (expected === "SEND") numbersSend = [checker.mat!, checker.mf!, checker.mt!];
        strict = ({
          SEND: [checker.mat!, checker.mf!, 0],
          FEND: [checker.mat!, 0, 0],
          MEND: [0, 0, 0],
          TEND: [-1, 0, 0],
        } as Record<string, Numbers>)[expected]!;
      }
    }
    checker.endRecord(offset, recKind, strict);
    if (recKind === "FEND") checker.afterFend = true;
    if (numbers === null && recKind === "SEND") checker.assumedSend = numbersSend;
  }
  if (checkStructure) {
    if (endOffset !== null) {
      const tail = tailAfter(text, endOffset);
      if (tail !== null) checker.problem(tail, AFTER_TEND);
    } else if (checker.level >= 0) checker.endOfFile(null);
  }
  return withLineNumbers(text, checker.problems);
}

function withLineNumbers(text: string, problems: [number | null, string][]): FramingProblem[] {
  if (problems.length === 0) return [];
  const offsets = problems.map(([o]) => o).filter((o): o is number => o !== null);
  const lines = textLineNumbers(text, offsets);
  const numLines = (text.match(/\n/g)?.length ?? 0) + (text !== "" && !text.endsWith("\n") ? 1 : 0);
  return problems.map(([offset, message]) => {
    let line = offset !== null ? lines.get(offset)! : Math.max(numLines, 1);
    if (offset !== null && offset >= text.length) line = Math.max(numLines, 1);
    return new FramingProblem(line, message);
  });
}
