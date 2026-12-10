/**
 * The tape structure of a flavor: how its sections are framed and arranged
 * (SEND/FEND records, order, repetition, public form of a material).
 *
 * A tape structure is given as a plain object; `{}` is the structure of
 * ENDF-6. Rules at the top level can be overridden per MF (key `mf`) and
 * per section (key `section`, keys `"MF,MT"`):
 *
 * ```js
 * { mf_order: "free", mt_order: "free", repeat: true, fend: false,
 *   mf: { 1: { fend: true } }, section: { "1,451": { send: false } },
 *   material_form: "list", end_record_fill: "blank" }
 * ```
 */
import { TapeStructureError, UnexpectedControlRecordError } from "../errors.js";
import { ctrlFieldValue } from "../interpreter/records.js";

const SEND = 1;
const FEND = 2;
const REPEAT = 4;
const MT_ASC = 8;
const HAS_SECTIONS = 16;
const NUM_MF = 100;

type RuleName = "send" | "fend" | "repeat" | "mt_order" | "mf_order" | "material_form" | "end_record_fill";

const RULES: Record<RuleName, [readonly unknown[], readonly [boolean, boolean, boolean]]> = {
  send: [[true, false], [true, true, true]],
  fend: [[true, false], [true, true, false]],
  repeat: [[true, false], [true, true, true]],
  mt_order: [["ascending", "free"], [true, true, false]],
  mf_order: [["ascending", "free"], [true, false, false]],
  material_form: [["dict", "list"], [true, false, false]],
  end_record_fill: [["zero", "blank"], [true, false, false]],
};

const DEFAULTS: Record<RuleName, unknown> = {
  send: true,
  fend: true,
  repeat: false,
  mt_order: "ascending",
  mf_order: "ascending",
  material_form: "dict",
  end_record_fill: "zero",
};

const LEVEL_NAMES = ["globally", "per MF", "per section"];

export interface TapeStructureRules {
  send?: boolean;
  fend?: boolean;
  repeat?: boolean;
  mt_order?: "ascending" | "free";
  mf_order?: "ascending" | "free";
  material_form?: "dict" | "list";
  end_record_fill?: "zero" | "blank";
}

export interface TapeStructureSpec extends TapeStructureRules {
  mf?: Record<number | string, TapeStructureRules>;
  section?: Record<string, TapeStructureRules> | Array<[[number, number], TapeStructureRules]>;
}

function err(message: string): Error {
  const e = new Error(`tape_structure: ${message}`);
  e.name = "ValueError";
  return e;
}

function typeErr(message: string): TypeError {
  return new TypeError(message);
}

function checkValue(rule: RuleName, value: unknown): void {
  const values = RULES[rule][0];
  if (typeof values[0] === "boolean") {
    if (typeof value !== "boolean") throw err(`'${rule}' must be True or False, not ${String(value)}`);
  } else if (!values.includes(value)) {
    const choices = values.map((v) => `"${v}"`).join(" or ");
    throw err(`'${rule}' must be ${choices}, not ${JSON.stringify(value)}`);
  }
}

function checkRules(rules: unknown, level: number, where: string): void {
  if (rules === null || typeof rules !== "object" || Array.isArray(rules)) {
    throw typeErr(`tape_structure: the rules ${where} must be a dict, not ${typeof rules}`);
  }
  for (const [rule, value] of Object.entries(rules as object)) {
    if (!(rule in RULES)) {
      const allowed = (Object.keys(RULES) as RuleName[]).filter((r) => RULES[r][1][level]).join(", ");
      throw err(`unknown rule '${rule}' ${where} (allowed: ${allowed})`);
    }
    const r = rule as RuleName;
    if (!RULES[r][1][level]) {
      const allowed = RULES[r][1]
        .map((ok, k) => (ok ? LEVEL_NAMES[k] : null))
        .filter((x) => x !== null)
        .join(" and ");
      throw err(`'${rule}' can only be given ${allowed}, not ${where}`);
    }
    checkValue(r, value);
  }
}

function checkMf(mf: number, what: string): void {
  if (!Number.isInteger(mf)) throw typeErr(`tape_structure: the MF number ${mf} of ${what} must be an int`);
  if (mf === 0) throw err("the MF number 0 is the tape head (TPID) and takes no rules");
  if (!(mf >= 1 && mf < NUM_MF)) throw err(`the MF number ${mf} of ${what} is not between 1 and 99`);
}

function flags(send: boolean, fend: boolean, repeat: boolean, mtAsc: boolean): number {
  return (send ? SEND : 0) | (fend ? FEND : 0) | (repeat ? REPEAT : 0) | (mtAsc ? MT_ASC : 0);
}

function parseSectionKey(key: string): [number, number] {
  const m = /^\s*\(?\s*(-?\d+)\s*[,/]\s*(-?\d+)\s*\)?\s*$/.exec(key);
  if (m === null) {
    throw typeErr(`tape_structure: a key of 'section' must be a tuple (MF, MT) of two ints, not '${key}'`);
  }
  return [parseInt(m[1]!, 10), parseInt(m[2]!, 10)];
}

/** The validated and resolved rules of a tape structure. */
export class TapeStructure {
  readonly mfFlags: readonly number[];
  readonly sectionFlags: ReadonlyArray<[[number, number], number]>;
  readonly mfAscending: boolean;
  readonly materialForm: "dict" | "list";
  readonly endRecordFill: "zero" | "blank";
  readonly defaults: readonly [boolean, boolean, boolean, boolean];
  private readonly sections: Map<string, number>;
  readonly isEndf6: boolean;

  private constructor(
    mfFlags: number[],
    sectionFlags: [[number, number], number][],
    mfAscending: boolean,
    materialForm: "dict" | "list",
    endRecordFill: "zero" | "blank",
    defaults: [boolean, boolean, boolean, boolean],
  ) {
    this.mfFlags = Object.freeze(mfFlags);
    this.sectionFlags = Object.freeze(sectionFlags);
    this.mfAscending = mfAscending;
    this.materialForm = materialForm;
    this.endRecordFill = endRecordFill;
    this.defaults = Object.freeze(defaults);
    this.sections = new Map(sectionFlags.map(([[mf, mt], f]) => [`${mf},${mt}`, f]));
    const endf6Flags = flags(true, true, false, true);
    this.isEndf6 =
      sectionFlags.length === 0 &&
      mfAscending &&
      materialForm === "dict" &&
      endRecordFill === "zero" &&
      defaults[0] && defaults[1] && !defaults[2] && defaults[3] &&
      mfFlags.every((f) => f === endf6Flags);
  }

  /** Validate and resolve a tape structure (null: ENDF-6). */
  static fromSpec(spec?: TapeStructureSpec | TapeStructure | null): TapeStructure {
    if (spec === null || spec === undefined) return ENDF6;
    if (spec instanceof TapeStructure) return spec;
    if (typeof spec !== "object" || Array.isArray(spec)) {
      throw typeErr(`tape_structure must be a dict, a TapeStructure or None, not ${typeof spec}`);
    }
    const top: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(spec)) if (k !== "mf" && k !== "section") top[k] = v;
    checkRules(top, 0, "at the top level");
    const rules: Record<string, any> = { ...DEFAULTS, ...top };
    const byMf = spec.mf ?? {};
    const bySectionRaw = spec.section ?? {};
    if (typeof byMf !== "object" || Array.isArray(byMf)) {
      throw typeErr("tape_structure: 'mf' must be a dict {MF: {rule: value}}");
    }
    const byMfNum = new Map<number, TapeStructureRules>();
    for (const [mfs, mfRules] of Object.entries(byMf)) {
      const mf = Number(mfs);
      checkMf(mf, "an entry of 'mf'");
      checkRules(mfRules, 1, `for MF=${mf}`);
      byMfNum.set(mf, mfRules);
    }
    const bySection: [[number, number], TapeStructureRules][] = [];
    if (Array.isArray(bySectionRaw)) {
      for (const [key, r] of bySectionRaw) bySection.push([[key[0], key[1]], r]);
    } else if (typeof bySectionRaw === "object") {
      for (const [key, r] of Object.entries(bySectionRaw)) bySection.push([parseSectionKey(key), r]);
    } else {
      throw typeErr("tape_structure: 'section' must be a dict {(MF, MT): {rule: value}}");
    }
    for (const [[mf, mt], secRules] of bySection) {
      const keyStr = `(${mf}, ${mt})`;
      checkMf(mf, `the section ${keyStr}`);
      if (!(mt >= 1 && mt <= 999)) throw err(`the MT number ${mt} of the section ${keyStr} is not between 1 and 999`);
      checkRules(secRules, 2, `for the section ${keyStr}`);
    }
    const defaults: [boolean, boolean, boolean, boolean] = [
      rules.send,
      rules.fend,
      rules.repeat,
      rules.mt_order === "ascending",
    ];
    const mfFlags: number[] = [];
    const mfResolved: Record<string, any>[] = [];
    for (let mf = 0; mf < NUM_MF; mf++) {
      const r: Record<string, any> = {
        send: defaults[0],
        fend: defaults[1],
        repeat: defaults[2],
        mt_order: rules.mt_order,
        ...(byMfNum.get(mf) ?? {}),
      };
      mfResolved.push(r);
      mfFlags.push(flags(r.send, r.fend, r.repeat, r.mt_order === "ascending"));
    }
    bySection.sort((a, b) => a[0][0] - b[0][0] || a[0][1] - b[0][1]);
    const sectionFlags: [[number, number], number][] = [];
    for (const [[mf, mt], secRules] of bySection) {
      const r = mfResolved[mf]!;
      const send = secRules.send ?? r.send;
      const repeat = secRules.repeat ?? r.repeat;
      sectionFlags.push([[mf, mt], flags(send, false, repeat, false)]);
      mfFlags[mf]! |= HAS_SECTIONS;
    }
    return new TapeStructure(
      mfFlags,
      sectionFlags,
      rules.mf_order === "ascending",
      rules.material_form,
      rules.end_record_fill,
      defaults,
    );
  }

  /** @internal */
  static _create(): TapeStructure {
    const f = flags(true, true, false, true);
    return new TapeStructure(new Array(NUM_MF).fill(f), [], true, "dict", "zero", [true, true, false, true]);
  }

  private sectionFlagsOf(mf: number, mt: number): number {
    if (mf >= 0 && mf < NUM_MF) {
      const f = this.mfFlags[mf]!;
      if (f & HAS_SECTIONS) return this.sections.get(`${mf},${mt}`) ?? f;
      return f;
    }
    return flags(...this.defaults);
  }

  /** Whether a SEND record follows the section MF/MT. */
  send(mf: number, mt: number): boolean {
    return (this.sectionFlagsOf(mf, mt) & SEND) !== 0;
  }
  /** Whether the section MF/MT may occur more than once in a material. */
  repeat(mf: number, mt: number): boolean {
    return (this.sectionFlagsOf(mf, mt) & REPEAT) !== 0;
  }
  /** Whether a FEND record follows a run of sections of the MF. */
  fend(mf: number): boolean {
    if (mf >= 0 && mf < NUM_MF) return (this.mfFlags[mf]! & FEND) !== 0;
    return this.defaults[1];
  }
  /** Whether the MT numbers of a run of the MF are ascending. */
  mtAscending(mf: number): boolean {
    if (mf >= 0 && mf < NUM_MF) return (this.mfFlags[mf]! & MT_ASC) !== 0;
    return this.defaults[3];
  }
  /** Whether a section MF/MT has rules of its own. */
  hasSectionRules(mf: number, mt: number): boolean {
    return this.sections.has(`${mf},${mt}`);
  }

  /** The structure as a normalized spec (rules equal to ENDF-6 left out). */
  toSpec(): TapeStructureSpec {
    const [send, fend, repeat, mtAsc] = this.defaults;
    const spec: Record<string, any> = {};
    const top: Record<RuleName, unknown> = {
      send,
      fend,
      repeat,
      mt_order: mtAsc ? "ascending" : "free",
      mf_order: this.mfAscending ? "ascending" : "free",
      material_form: this.materialForm,
      end_record_fill: this.endRecordFill,
    };
    for (const [rule, value] of Object.entries(top)) if (value !== DEFAULTS[rule as RuleName]) spec[rule] = value;
    const base = flags(...this.defaults);
    const byMf: Record<number, TapeStructureRules> = {};
    for (let mf = 1; mf < NUM_MF; mf++) {
      const f = this.mfFlags[mf]! & ~HAS_SECTIONS;
      if (f === base) continue;
      const entry: Record<string, any> = {};
      for (const [rule, bit] of [["send", SEND], ["fend", FEND], ["repeat", REPEAT]] as const) {
        if (((f & bit) !== 0) !== ((base & bit) !== 0)) entry[rule] = (f & bit) !== 0;
      }
      if (((f & MT_ASC) !== 0) !== ((base & MT_ASC) !== 0)) entry.mt_order = f & MT_ASC ? "ascending" : "free";
      byMf[mf] = entry;
    }
    if (Object.keys(byMf).length > 0) spec.mf = byMf;
    const bySection: Record<string, TapeStructureRules> = {};
    for (const [[mf, mt], f] of this.sectionFlags) {
      const mff = this.mfFlags[mf]!;
      const entry: Record<string, any> = {};
      for (const [rule, bit] of [["send", SEND], ["repeat", REPEAT]] as const) {
        if (((f & bit) !== 0) !== ((mff & bit) !== 0)) entry[rule] = (f & bit) !== 0;
      }
      if (Object.keys(entry).length > 0) bySection[`${mf},${mt}`] = entry;
    }
    if (Object.keys(bySection).length > 0) spec.section = bySection;
    return spec;
  }

  toString(): string {
    return `TapeStructure.fromSpec(${JSON.stringify(this.toSpec())})`;
  }
}

/** The tape structure of ENDF-6: all rules at their defaults. */
export const ENDF6: TapeStructure = TapeStructure._create();

export type ParsedSection = Record<string, any>;
export type UnparsedSection = string[];
export type Section = ParsedSection | UnparsedSection;
export type MaterialDict = Record<number, Record<number, Section>>;
export type MaterialList = Section[];
export type Material = MaterialDict | MaterialList;

export function isPlainObject(x: unknown): x is Record<string, any> {
  return x !== null && typeof x === "object" && !Array.isArray(x);
}

function lineLabel(line: unknown, lineno: number | null = null, what = "the section given as a list of lines"): [number, number, number] {
  if (typeof line !== "string") throw new TypeError(`a line of ${what} must be a str, not ${typeof line}`);
  const text = line.replace(/[\r\n]+$/, "").slice(66, 75).padEnd(9);
  const values: number[] = [];
  for (const [name, start, length] of [["MAT", 0, 4], ["MF", 4, 2], ["MT", 6, 3]] as const) {
    const field = text.slice(start, start + length);
    const value = ctrlFieldValue(field);
    if (value === null) {
      const where = lineno !== null ? ` of line ${lineno}` : "";
      const e = new Error(
        `invalid ${name} number field: "${field}" (columns ${67 + start}-${66 + start + length})${where} of ${what}`,
      );
      e.name = "ValueError";
      throw e;
    }
    values.push(value);
  }
  return [values[0]!, values[1]!, values[2]!];
}
export { lineLabel as _lineLabel };

/** Return the label [MAT, MF, MT] of a section (parsed or list of lines). */
export function sectionLabel(section: Section): [number, number, number] {
  if (Array.isArray(section)) {
    if (section.length === 0) throw new Error("an unparsed section must not be an empty list");
    return lineLabel(section[0], 1);
  }
  if (isPlainObject(section)) {
    for (const k of ["MAT", "MF", "MT"]) {
      if (!(k in section)) throw new Error(`a parsed section must have the keys MAT, MF and MT; '${k}' is missing`);
    }
    return [section.MAT, section.MF, section.MT];
  }
  throw new TypeError(`a section must be a dict (parsed) or a list of strings (unparsed), not ${typeof section}`);
}

/** Whether a material is in the list form. */
export function isListForm(material: unknown): material is MaterialList {
  return Array.isArray(material);
}

function sortedNumKeys(obj: object): number[] {
  return Object.keys(obj)
    .map(Number)
    .sort((a, b) => a - b);
}

/** Return a material in the list form (canonical order: MF0/MT0, ascending MF, MT). */
export function toListForm(material: Material): MaterialList {
  if (Array.isArray(material)) return material;
  if (!isPlainObject(material)) {
    throw new TypeError(`a material must be a dict {MF: {MT: section}} or a list of sections, not ${typeof material}`);
  }
  const result: MaterialList = [];
  for (const mf of sortedNumKeys(material)) {
    const mtdic = (material as any)[mf];
    for (const mt of sortedNumKeys(mtdic)) {
      const section = mtdic[mt];
      if (isPlainObject(section)) {
        if (!("MF" in section)) section.MF = mf;
        if (section.MF !== mf) throw new UnexpectedControlRecordError(`expected MF=${mf} but found MF=${section.MF}`);
        if (!("MT" in section)) section.MT = mt;
        if (section.MT !== mt) throw new UnexpectedControlRecordError(`expected MT=${mt} but found MT=${section.MT}`);
      }
      result.push(section);
    }
  }
  return result;
}

function positionsStr(positions: number[]): string {
  const p = positions.map(String);
  if (p.length === 1) return p[0]!;
  return p.slice(0, -1).join(", ") + " and " + p[p.length - 1];
}

/** Return a material in the nested form {MF: {MT: section}}. */
export function toDictForm(material: Material): MaterialDict {
  if (!Array.isArray(material)) return material;
  const result: MaterialDict = {};
  for (const section of material) {
    let mf: number;
    let mt: number;
    if (isPlainObject(section)) {
      mf = (section as ParsedSection).MF;
      mt = (section as ParsedSection).MT;
    } else {
      [, mf, mt] = sectionLabel(section);
    }
    const mtdic = result[mf];
    if (mtdic === undefined) result[mf] = { [mt]: section };
    else if (mt in mtdic) {
      const positions = material
        .map((s, pos) => [pos, sectionLabel(s)] as const)
        .filter(([, l]) => l[1] === mf && l[2] === mt)
        .map(([pos]) => pos);
      throw new TapeStructureError(
        `the material has ${positions.length} sections MF=${mf}/MT=${mt} ` +
          `(at positions ${positionsStr(positions)} of the list); the nested ` +
          "form {MF: {MT: section}} holds one section per MF/MT; use " +
          'materialForm: "list"',
      );
    } else mtdic[mt] = section;
  }
  return result;
}

/** Whether the text of a recipe ends with a SEND record. */
export function recipeEndsWithSend(recipe: string): boolean {
  const lines = recipe.split(/\r?\n|\r/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const code = lines[i]!.split("#", 1)[0]!.trim();
    if (code) return code === "SEND";
  }
  return false;
}

export type RecipeDict = Record<number, string | Record<number, string>>;

/** Check that the recipes and the tape structure agree on the SEND records. */
export function checkRecipes(recipes: RecipeDict, tapeStructure: TapeStructure | TapeStructureSpec | null): void {
  const ts = TapeStructure.fromSpec(tapeStructure as any);
  for (const [mfs, entry] of Object.entries(recipes)) {
    const mf = Number(mfs);
    if (!Number.isInteger(mf) || mf === 0) continue;
    const items: [number | null, string][] = [];
    if (typeof entry === "string") items.push([null, entry]);
    else if (isPlainObject(entry)) {
      for (const [mts, text] of Object.entries(entry)) {
        if (typeof text === "string") items.push([Number(mts) === -1 ? null : Number(mts), text]);
      }
    }
    for (const [mt, text] of items) {
      const hasSend = recipeEndsWithSend(text);
      let labels: [number | null, string][];
      if (mt !== null) labels = [[mt, "section"]];
      else {
        labels = [[null, "MF"]];
        for (const [[f, m]] of ts.sectionFlags) if (f === mf) labels.push([m, "section"]);
      }
      for (const [m] of labels) {
        const expected = ts.send(mf, m === null ? -1 : m);
        if (expected === hasSend) continue;
        const what = m !== null ? `MF=${mf}/MT=${m}` : `MF=${mf}`;
        const recipe = mt !== null ? `MF=${mf}/MT=${mt}` : `MF=${mf}`;
        let rule: string;
        if (m !== null && ts.hasSectionRules(mf, m)) rule = `rule of the section (${mf}, ${m})`;
        else if ((ts.mfFlags[mf]! & ~HAS_SECTIONS) !== flags(...ts.defaults)) rule = `rule of MF=${mf}`;
        else rule = "global rule";
        const e = new Error(
          hasSend
            ? `the recipe for ${recipe} ends with a SEND record, but the tape structure has no SEND record after ` +
                `the sections of ${what} (${rule}); remove SEND from the recipe or set "send": True`
            : `the recipe for ${recipe} does not end with a SEND record, but the tape structure expects one ` +
                `after the sections of ${what} (${rule})`,
        );
        e.name = "ValueError";
        throw e;
      }
    }
  }
}

function lenientLabel(section: unknown): [number | null, number | null, number | null] {
  if (isPlainObject(section)) return [section.MAT ?? null, section.MF ?? null, section.MT ?? null];
  if (Array.isArray(section) && section.length > 0) {
    try {
      return lineLabel(section[0], 1);
    } catch {
      return [null, null, null];
    }
  }
  return [null, null, null];
}

/** Keys [MF, MT] of a material in the nested form, in canonical order. */
export function dictFormKeys(material: MaterialDict): [number, number][] {
  const out: [number, number][] = [];
  for (const mf of sortedNumKeys(material)) for (const mt of sortedNumKeys(material[mf]!)) out.push([mf, mt]);
  return out;
}

function materialKind(element: unknown): string | null {
  if (Array.isArray(element)) {
    if (element.length > 0 && (isPlainObject(element[0]) || Array.isArray(element[0]))) return "a list of sections";
    return null;
  }
  if (isPlainObject(element) && !("MF" in element)) {
    if (Object.keys(element).some((k) => /^-?\d+$/.test(k))) return "a dict {MF: {MT: section}}";
  }
  return null;
}

function valueError(msg: string): Error {
  const e = new Error(msg);
  e.name = "ValueError";
  return e;
}

/** Check a material in the list form before it is written; returns the labels. */
export function checkMaterial(
  material: MaterialList,
  tapeStructure: TapeStructure,
  givenAsList = true,
  keys: [number, number][] | null = null,
): [number | null, number, number][] {
  const ts = tapeStructure;
  const labels: [number | null, number, number][] = [];
  let materialMat: [number, number, number] | null = null;
  let prev: [number, number] | null = null;
  const seen = new Set<string>();
  const seenMf = new Set<number>();
  material.forEach((section, pos) => {
    if (givenAsList) {
      const kind = materialKind(section);
      if (kind !== null) {
        throw new TypeError(
          `write writes one material, but the element at position ${pos} of the list is itself a material ` +
            `(${kind}); use writeTape for a tape of several materials`,
        );
      }
      if (!isPlainObject(section) && !Array.isArray(section)) {
        throw new TypeError(
          `a section must be a dict (parsed) or a list of strings (unparsed), got ${typeof section} at position ${pos} of the list`,
        );
      }
      if (isPlainObject(section) && ((section as ParsedSection).MF == null || (section as ParsedSection).MT == null)) {
        throw valueError(`the parsed section at position ${pos} of the list has no MF or MT key`);
      }
    }
    let mat: number | null;
    let mf: number;
    let mt: number;
    if (keys !== null) {
      [mf, mt] = keys[pos]!;
      mat = lenientLabel(section)[0];
    } else if (Array.isArray(section) && section.length > 0) {
      [mat, mf, mt] = lineLabel(section[0], 1, `the section at position ${pos}`);
    } else {
      const l = lenientLabel(section);
      mat = l[0];
      mf = l[1]!;
      mt = l[2]!;
    }
    labels.push([mat, mf, mt]);
    if (mf === 0 && mt === 0) {
      if (pos !== 0 && givenAsList) {
        throw valueError(`the tape head (MF=0/MT=0) must be the first section of the list, found at position ${pos}`);
      }
      return;
    }
    if (mat !== null && mat !== undefined) {
      if (materialMat === null) materialMat = [mat, mf, mt];
      else if (mat !== materialMat[0]) {
        throw valueError(
          `section MF=${mf}/MT=${mt} at position ${pos} of the list has MAT=${mat}, but the material has ` +
            `MAT=${materialMat[0]} (from the section MF=${materialMat[1]}/MT=${materialMat[2]}); all sections of a ` +
            "material must have the same MAT number (the tape head MF=0/MT=0 is not counted)",
        );
      }
    }
    if (!givenAsList) return;
    const where = `cannot write the section MF=${mf}/MT=${mt} at position ${pos} of the list`;
    if (prev !== null) {
      const [pmf, pmt] = prev;
      if (ts.mfAscending && mf < pmf) {
        throw valueError(`${where} after MF=${pmf}/MT=${pmt}: the tape structure requires ascending MF`);
      }
      if (mf === pmf && ts.mtAscending(mf)) {
        if (mt < pmt || (mt === pmt && !ts.repeat(mf, mt))) {
          throw valueError(`${where} after MF=${pmf}/MT=${pmt}: the tape structure requires ascending MT within an MF`);
        }
      }
      if (ts.mfAscending && mf !== pmf && seenMf.has(mf)) {
        throw valueError(`${where} after MF=${pmf}/MT=${pmt}: the tape structure requires ascending MF`);
      }
    }
    const key = `${mf},${mt}`;
    if (seen.has(key) && !ts.repeat(mf, mt)) {
      const first = labels.slice(0, -1).findIndex((l) => l[1] === mf && l[2] === mt);
      throw valueError(
        `${where}: MF=${mf}/MT=${mt} already occurs at position ${first}, and the tape structure does not allow a repeated section`,
      );
    }
    seen.add(key);
    seenMf.add(mf);
    prev = [mf, mt];
  });
  return labels;
}

/** Check that all lines of an unparsed section have the MAT/MF/MT numbers of its first line. */
export function checkVerbatimLabels(lines: readonly string[], mf: number, mt: number): void {
  if (lines.length === 0) return;
  const first = lines[0];
  if (typeof first !== "string") return;
  const firstCols = first.replace(/[\r\n]+$/, "").slice(66, 75);
  let expected: [number, number, number] | null = null;
  for (let k = 2; k <= lines.length; k++) {
    const line = lines[k - 1];
    if (typeof line !== "string") continue;
    const cols = line.replace(/[\r\n]+$/, "").slice(66, 75);
    if (cols === firstCols || cols.trim() === "") continue;
    let found: [number, number, number];
    try {
      if (expected === null) expected = lineLabel(first, 1);
      found = lineLabel(line, k);
    } catch {
      continue;
    }
    if (found.join("/") !== expected.join("/")) {
      throw valueError(
        `line ${k} of the section MF=${mf}/MT=${mt} given as a list of lines has MAT/MF/MT ${found.join("/")}, ` +
          `which differ from ${expected.join("/")} of its first line`,
      );
    }
  }
}
