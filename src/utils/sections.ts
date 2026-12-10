/**
 * Access to the sections of a material in the nested form
 * `{MF: {MT: section}}` or in the list form (port of endf_parserpy.utils.sections).
 *
 * A section is selected by its label (`mf`, `mt` and, for repeated
 * sections, `occurrence`) or by its `position` (the tape head not counted).
 */
import { AmbiguousSectionError, IndexError, KeyError, TapeStructureError } from "../errors.js";
import { _lineLabel, isPlainObject, type Material, type Section } from "./tapeStructure.js";

/** A section of a material, as yielded by {@link iterSections}. */
export interface SectionEntry {
  /** position (tape head not counted), null for the tape head */
  position: number | null;
  mf: number;
  mt: number;
  /** occurrence of the label, counting from 0 */
  occurrence: number;
  section: Section;
}

function unwrap(material: any): Material {
  if (material && typeof material.unwrap === "function") return material.unwrap();
  return material;
}

function checkMaterialType(material: unknown): void {
  if (!Array.isArray(material) && !isPlainObject(material)) {
    throw new TypeError(`a material must be a dict {MF: {MT: section}} or a list of sections, not ${typeof material}`);
  }
}

/** The label [MF, MT] of a section. */
export function label(section: Section): [number, number] {
  if (Array.isArray(section)) {
    if (section.length === 0) throw new Error("an unparsed section must not be an empty list");
    const l = _lineLabel(section[0], 1);
    return [l[1], l[2]];
  }
  if (isPlainObject(section)) {
    if (!("MF" in section)) throw new KeyError("a parsed section must have the keys MF and MT; 'MF' is missing");
    if (!("MT" in section)) throw new KeyError("a parsed section must have the keys MF and MT; 'MT' is missing");
    return [section.MF, section.MT];
  }
  throw new TypeError(`a section must be a dict (parsed) or a list of strings (unparsed), not ${typeof section}`);
}

function isHead(section: unknown): boolean {
  if (isPlainObject(section)) return section.MF === 0 && section.MT === 0;
  if (Array.isArray(section) && section.length > 0 && typeof section[0] === "string") {
    try {
      const l = _lineLabel(section[0], 1);
      return l[1] === 0 && l[2] === 0;
    } catch {
      return false;
    }
  }
  return false;
}

/** Whether an object is a section (parsed or unparsed). */
export function isSection(obj: unknown): boolean {
  if (isPlainObject(obj)) return "MF" in obj && "MT" in obj;
  return Array.isArray(obj) && obj.length > 0 && typeof obj[0] === "string";
}

/** Whether an object is a material in the list form. */
export function isSectionList(obj: unknown): obj is Section[] {
  return Array.isArray(obj) && obj.length > 0 && isSection(obj[0]);
}

function headOffset(material: Section[]): number {
  return material.length > 0 && isHead(material[0]) ? 1 : 0;
}

function numKeys(obj: object): number[] {
  return Object.keys(obj)
    .map(Number)
    .sort((a, b) => a - b);
}

function nestedKeys(material: Record<number, any>): [number, number][] {
  const out: [number, number][] = [];
  for (const mf of numKeys(material)) {
    if (mf === 0) continue;
    for (const mt of numKeys(material[mf])) out.push([mf, mt]);
  }
  return out;
}

function labels(material: Material): [number, number][] {
  if (Array.isArray(material)) return material.slice(headOffset(material)).map(label);
  return nestedKeys(material);
}

function count(n: number, word: string): string {
  return n === 1 ? `${n} ${word}` : `${n} ${word}s`;
}

function checkIndex(name: string, value: unknown): void {
  if (typeof value !== "number" || !Number.isInteger(value)) throw new TypeError(`${name} must be an int, not ${typeof value}`);
  if (value < 0) throw new RangeError(`${name} must not be negative, not ${value}`);
}

function checkSelector(mf?: number | null, mt?: number | null, occurrence?: number | null, position?: number | null): void {
  if (position !== null && position !== undefined) {
    if ((mf ?? null) !== null || (mt ?? null) !== null || (occurrence ?? null) !== null) {
      throw new TypeError(
        "a section is selected either by its label (mf, mt and optionally occurrence) or by its position, not by both",
      );
    }
    checkIndex("position", position);
    return;
  }
  if (mf === null || mf === undefined || mt === null || mt === undefined) {
    throw new TypeError("a section is selected by mf and mt, or by position");
  }
  checkIndex("mf", mf);
  checkIndex("mt", mt);
  if (occurrence !== null && occurrence !== undefined) checkIndex("occurrence", occurrence);
}

export function ambiguousSectionError(mf: number, mt: number, positions: number[], hint?: string): AmbiguousSectionError {
  return new AmbiguousSectionError(
    `MF=${mf}/MT=${mt} matches ${positions.length} sections at positions [${positions.join(", ")}]; use ${hint ?? `${mf}/${mt}#k`} to select one`,
    { mf, mt, positions },
  );
}

/** Locate a section in a list of labels; returns its index. */
export function locateInLabels(
  lbls: readonly [number, number][],
  mf: number | null,
  mt: number | null,
  occurrence: number | null = null,
  position: number | null = null,
  hint?: string,
): number {
  if (position !== null) {
    if (position >= lbls.length) {
      throw new IndexError(`section position ${position} out of range; the material has ${count(lbls.length, "section")}`);
    }
    return position;
  }
  const positions: number[] = [];
  lbls.forEach((l, k) => {
    if (l[0] === mf && l[1] === mt) positions.push(k);
  });
  if (positions.length === 0) throw new KeyError(`no section MF=${mf}/MT=${mt} in the material`);
  if (occurrence === null) {
    if (positions.length > 1) throw ambiguousSectionError(mf!, mt!, positions, hint);
    return positions[0]!;
  }
  if (occurrence >= positions.length) {
    throw new IndexError(`occurrence ${occurrence} out of range; MF=${mf}/MT=${mt} matches ${count(positions.length, "section")}`);
  }
  return positions[occurrence]!;
}

function headSlot(material: Material): [any, number] {
  if (Array.isArray(material)) {
    if (headOffset(material)) return [material, 0];
  } else if (0 in material && 0 in (material as any)[0]) {
    return [(material as any)[0], 0];
  }
  throw new KeyError("no section MF=0/MT=0 in the material");
}

function slot(material: Material, mf: number | null, mt: number | null, occurrence: number | null, position: number | null): [any, number, number | null] {
  if (position === null && mf === 0 && mt === 0) {
    if (occurrence) throw new IndexError(`occurrence ${occurrence} out of range; MF=0/MT=0 matches 1 section`);
    const [c, k] = headSlot(material);
    return [c, k, null];
  }
  const lbls = labels(material);
  const k = locateInLabels(lbls, mf, mt, occurrence, position);
  if (Array.isArray(material)) return [material, k + headOffset(material), k];
  const [lmf, lmt] = lbls[k]!;
  return [(material as any)[lmf], lmt, k];
}

/** Iterate over the sections of a material (the tape head only if `head`). */
export function* iterSections(material0: Material, options: { head?: boolean } = {}): Generator<SectionEntry> {
  const material = unwrap(material0);
  checkMaterialType(material);
  let lbls: [number, number][];
  let sections: Section[];
  if (Array.isArray(material)) {
    const offset = headOffset(material);
    if (options.head && offset) yield { position: null, mf: 0, mt: 0, occurrence: 0, section: material[0]! };
    sections = material.slice(offset);
    lbls = sections.map(label);
  } else {
    const m = material as any;
    if (options.head && 0 in m && 0 in m[0]) yield { position: null, mf: 0, mt: 0, occurrence: 0, section: m[0][0] };
    lbls = nestedKeys(m);
    sections = lbls.map(([mf, mt]) => m[mf][mt]);
  }
  const seen = new Map<string, number>();
  for (let k = 0; k < lbls.length; k++) {
    const [mf, mt] = lbls[k]!;
    const key = `${mf},${mt}`;
    const occ = seen.get(key) ?? 0;
    seen.set(key, occ + 1);
    yield { position: k, mf, mt, occurrence: occ, section: sections[k]! };
  }
}

/** Positions of the sections MF/MT of a material. */
export function sectionPositions(material0: Material, mf: number, mt: number): number[] {
  const material = unwrap(material0);
  checkMaterialType(material);
  checkSelector(mf, mt);
  const out: number[] = [];
  labels(material).forEach((l, k) => {
    if (l[0] === mf && l[1] === mt) out.push(k);
  });
  return out;
}

export interface SectionSelectorOptions {
  occurrence?: number | null;
  position?: number | null;
}

/** Position of a section (null for the tape head). */
export function locateSection(material0: Material, mf: number | null = null, mt: number | null = null, opts: SectionSelectorOptions = {}): number | null {
  const material = unwrap(material0);
  checkMaterialType(material);
  checkSelector(mf, mt, opts.occurrence, opts.position);
  return slot(material, mf, mt, opts.occurrence ?? null, opts.position ?? null)[2];
}

/** Return a section of a material. */
export function getSection(material0: Material, mf: number | null = null, mt: number | null = null, opts: SectionSelectorOptions = {}): Section {
  const material = unwrap(material0);
  checkMaterialType(material);
  checkSelector(mf, mt, opts.occurrence, opts.position);
  const [c, k] = slot(material, mf, mt, opts.occurrence ?? null, opts.position ?? null);
  return c[k];
}

export function insertionIndex(lbls: [number, number][], l: [number, number]): number {
  let position = 0;
  lbls.forEach((other, k) => {
    if (other[0] < l[0] || (other[0] === l[0] && other[1] <= l[1])) position = k + 1;
  });
  return position;
}

function insertHead(material: Material, section: Section): void {
  if (Array.isArray(material)) {
    if (headOffset(material)) throw new Error("the material already has a tape head (MF0/MT0)");
    material.unshift(section);
  } else {
    const m = material as any;
    if (0 in m && 0 in m[0]) throw new Error("the material already has a tape head (MF0/MT0)");
    (m[0] ??= {})[0] = section;
  }
}

/** Insert a section; returns its position (null for the tape head). */
export function insertSection(material0: Material, section: Section, position: number | null = null): number | null {
  const material = unwrap(material0);
  checkMaterialType(material);
  const [mf, mt] = label(section);
  if (mf === 0 && mt === 0) {
    if (position) throw new IndexError("the tape head (MF0/MT0) is always the first section");
    insertHead(material, section);
    return null;
  }
  if (Array.isArray(material)) {
    const offset = headOffset(material);
    const num = material.length - offset;
    if (position === null) position = insertionIndex(labels(material), [mf, mt]);
    else {
      checkIndex("position", position);
      if (position > num) {
        throw new IndexError(`section position ${position} out of range for an insertion; the material has ${count(num, "section")}`);
      }
    }
    material.splice(position + offset, 0, section);
    return position;
  }
  if (position !== null) {
    throw new Error("in the nested form the position of a section follows from its label; insert it without a position");
  }
  const m = material as any;
  if (mf in m && mt in m[mf]) {
    throw new TapeStructureError(
      `the material already has a section MF=${mf}/MT=${mt}; the nested form {MF: {MT: section}} holds one section per MF/MT; use materialForm: "list"`,
    );
  }
  (m[mf] ??= {})[mt] = section;
  return nestedKeys(m).findIndex(([a, b]) => a === mf && b === mt);
}

/** Replace (or add) a section; returns its position. */
export function setSection(material0: Material, section: Section, occurrence: number | null = null, opts: { position?: number | null } = {}): number | null {
  const material = unwrap(material0);
  checkMaterialType(material);
  const position = opts.position ?? null;
  if (position !== null) {
    if (occurrence !== null) throw new TypeError("a section is selected either by its occurrence or by its position, not by both");
    checkIndex("position", position);
    const lbls = labels(material);
    locateInLabels(lbls, null, null, null, position);
    if (Array.isArray(material)) material[position + headOffset(material)] = section;
    else {
      const l = label(section);
      const cur = lbls[position]!;
      if (l[0] !== cur[0] || l[1] !== cur[1]) {
        throw new Error(
          `in the nested form a section set by position keeps its label: position ${position} holds MF=${cur[0]}/MT=${cur[1]}, the section has MF=${l[0]}/MT=${l[1]}`,
        );
      }
      (material as any)[l[0]][l[1]] = section;
    }
    return position;
  }
  const [mf, mt] = label(section);
  if (occurrence !== null) checkIndex("occurrence", occurrence);
  if (mf === 0 && mt === 0) {
    let c: any;
    let k: number;
    try {
      [c, k] = headSlot(material);
    } catch (e) {
      if (occurrence) throw e;
      insertHead(material, section);
      return null;
    }
    if (occurrence) throw new IndexError(`occurrence ${occurrence} out of range; MF=0/MT=0 matches 1 section`);
    c[k] = section;
    return null;
  }
  const lbls = labels(material);
  if (occurrence === null && !lbls.some((l) => l[0] === mf && l[1] === mt)) return insertSection(material, section);
  const k = locateInLabels(lbls, mf, mt, occurrence);
  if (Array.isArray(material)) material[k + headOffset(material)] = section;
  else (material as any)[mf][mt] = section;
  return k;
}

/** Remove a section and return it. */
export function removeSection(material0: Material, mf: number | null = null, mt: number | null = null, opts: SectionSelectorOptions = {}): Section {
  const material = unwrap(material0);
  checkMaterialType(material);
  checkSelector(mf, mt, opts.occurrence, opts.position);
  const [c, k] = slot(material, mf, mt, opts.occurrence ?? null, opts.position ?? null);
  const section = c[k];
  if (Array.isArray(c)) c.splice(k, 1);
  else delete c[k];
  return section;
}

function labelledSections(material: Material): [number, number, Section][] {
  if (Array.isArray(material)) return material.map((s) => [...label(s), s] as [number, number, Section]);
  const out: [number, number, Section][] = [];
  for (const mf of numKeys(material)) for (const mt of numKeys((material as any)[mf])) out.push([mf, mt, (material as any)[mf][mt]]);
  return out;
}

/** [MF, MT] of the sections left unparsed (lists of lines). */
export function listUnparsedSections(material: Material): [number, number][] {
  return labelledSections(unwrap(material))
    .filter(([, , s]) => Array.isArray(s))
    .map(([mf, mt]) => [mf, mt]);
}

/** [MF, MT] of the parsed sections. */
export function listParsedSections(material: Material): [number, number][] {
  return labelledSections(unwrap(material))
    .filter(([, , s]) => isPlainObject(s))
    .map(([mf, mt]) => [mf, mt]);
}
