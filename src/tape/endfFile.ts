/**
 * Lazy access to and editing of the materials and sections of a tape file
 * (port of endf_parserpy.tape.endf_file and tape.material).
 *
 * An EndfFile indexes the file and parses sections only when they are
 * accessed; edits are kept in memory until {@link EndfFile.export} or
 * {@link EndfFile.toText} write the tape, with unchanged sections copied
 * verbatim.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import {
  AmbiguousMaterialError,
  KeyError,
  SectionParseError,
  SectionRenderError,
  StaleSourceError,
  TapeStructureError,
} from "../errors.js";
import { EndfParser } from "../parser.js";
import { EndfPath, OccurrenceToken, PositionToken, recursiveEqualityCheck } from "../utils/accessories.js";
import { ambiguousSectionError, insertionIndex, label as sectionLabelOf, locateInLabels } from "../utils/sections.js";
import { isPlainObject, sectionLabel, TapeStructure, type Material, type Section } from "../utils/tapeStructure.js";
import { warnToleratedMismatches, type ToleratedMismatch } from "../utils/tolerated.js";
import { EndfMaterialPath, parseIndexSpec, parseSectionPath, sectionHas, walkSection, type MaterialLookup } from "./address.js";
import { TapeIndex, textLineNumbers, type MaterialIndexEntry, type SectionIndexEntry } from "./index.js";
import { checkOnError, FailedUnit, writeTape, writeTapeFile, type OnError } from "./operations.js";
import { controlLine, controlNumbers, DEFAULT_TPID_LINE, stripSend, TEND_LINE } from "./records.js";
import { frozenView, isSectionView, makeView, navigate, ownValue, plain } from "./views.js";

type Key = string;
const k2 = (mf: number, mt: number): Key => `${mf},${mt}`;
const unk = (k: Key): [number, number] => k.split(",").map(Number) as [number, number];

function splitLines(raw: string): string[] {
  const lines = raw.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  if (raw.includes("\r")) return lines.map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
  return lines;
}

const INPUT_LINE_PATTERNS: [RegExp, number, string | null][] = [
  [/\b(line )(\d+)(, column \d+ (?:\(MAT\/MF\/MT|of the input))/g, 1, null],
  [/^(Line )(\d+)(: )/gm, 1, "Line after the section ({record} record added to parse it alone): "],
  [/(Hint: line )(\d+)( is longer than 80 columns)/g, 1, null],
  [/(End of the data reached after line )(\d+)()/g, 1, "End of the data reached after the section and the end records added to parse it alone"],
  [/(in control record of line )(\d+)(\.)/g, 1, "in control record of the {record} record added after the section."],
  [/^(Line )(\d+)( is a blank line\.)/gm, 1, null],
  [/^(-------- Line )(\d+)( -----------)$/gm, 1, "-------- Line after the section ({record} record added to parse it alone) -----------"],
];
const ADDED_END_RECORDS = ["FEND", "MEND", "TEND"];

/** Translate the line numbers in an error message on a mini tape into those of the file. */
export function messageInFileLines(message: string, firstLine: number, lines: readonly string[]): string {
  for (const [pattern, first, beyond] of INPUT_LINE_PATTERNS) {
    message = message.replace(pattern, (all: string, g1: string, g2: string, g3: string) => {
      const n = parseInt(g2, 10) + 1 - first;
      if (n < 2) return all;
      if (n <= lines.length + 1) return g1 + String(firstLine + n - 2) + g3;
      const k = n - lines.length - 2;
      if (beyond === null || k >= ADDED_END_RECORDS.length) return all;
      return beyond.replace("{record}", ADDED_END_RECORDS[k]!);
    });
  }
  return message;
}

function sectionOf(material: Material, mf: number, mt: number): Section {
  if (Array.isArray(material)) {
    for (const section of material) {
      const l = sectionLabel(section);
      if (l[1] === mf && l[2] === mt) return section;
    }
    throw new KeyError(`(${mf}, ${mt})`);
  }
  return (material as any)[mf][mt];
}

function valueMatch(field: unknown, value: unknown, tol: number): boolean {
  if (tol && typeof field === "number" && typeof value === "number") return Math.abs(field - value) <= tol;
  if (typeof field === "object" && field !== null) return recursiveEqualityCheck(field, value, new Set());
  if (typeof field === "object" || typeof value === "object") {
    return field !== null && value !== null && (field as any)?.valueOf?.() === (value as any)?.valueOf?.();
  }
  return field === value;
}

/** A section that failed to parse (with `onError: "mark"`). */
export class FailedSection extends FailedUnit {
  constructor(
    exception: unknown,
    rawLines: readonly string[],
    readonly position: number,
    readonly mf: number,
    readonly mt: number,
  ) {
    super(exception, rawLines);
  }
  override toString(): string {
    return `FailedSection(position=${this.position}, MF=${this.mf}, MT=${this.mt}, exception=${String(this.exception)})`;
  }
}

class WeightedLru<V> {
  private readonly map = new Map<string, [V, number]>();
  private size = 0;
  constructor(readonly maxBytes: number) {}
  get(key: string): V | undefined {
    const e = this.map.get(key);
    if (e === undefined) return undefined;
    this.map.delete(key);
    this.map.set(key, e);
    return e[0];
  }
  put(key: string, value: V, weight: number): void {
    const old = this.map.get(key);
    if (old !== undefined) {
      this.size -= old[1];
      this.map.delete(key);
    }
    this.map.set(key, [value, weight]);
    this.size += weight;
    while (this.size > this.maxBytes && this.map.size > 1) {
      const [k, [, w]] = this.map.entries().next().value as [string, [V, number]];
      this.map.delete(k);
      this.size -= w;
    }
  }
  dropMaterial(position: number): void {
    for (const k of [...this.map.keys()]) {
      if (k.split(",")[0] === String(position)) {
        this.size -= this.map.get(k)![1];
        this.map.delete(k);
      }
    }
  }
  clear(): void {
    this.map.clear();
    this.size = 0;
  }
  get nbytes(): number {
    return this.size;
  }
  keys(): string[] {
    return [...this.map.keys()];
  }
}

/** Cache of parsed sections: LRU by size, and weakly held beyond the limit. */
class SectionCache {
  private readonly strong: WeightedLru<object>;
  private readonly weak = new Map<string, WeakRef<object>>();
  constructor(maxBytes: number) {
    this.strong = new WeightedLru(maxBytes);
  }
  get maxBytes(): number {
    return this.strong.maxBytes;
  }
  get(key: string): any {
    const v = this.strong.get(key);
    if (v !== undefined) return v;
    return this.weak.get(key)?.deref();
  }
  put(key: string, value: any, weight: number): void {
    if (typeof value === "object" && value !== null) this.weak.set(key, new WeakRef(value));
    this.strong.put(key, value, weight);
  }
  dropMaterial(position: number): void {
    this.strong.dropMaterial(position);
    for (const k of [...this.weak.keys()]) if (k.split(",")[0] === String(position)) this.weak.delete(k);
  }
  clear(): void {
    this.strong.clear();
    this.weak.clear();
  }
  get nbytes(): number {
    return this.strong.nbytes;
  }
}

class SectionRef {
  constructor(
    public mf: number,
    public mt: number,
    public index: number | null = null,
    public section: any = null,
  ) {}
}

class MaterialSlot {
  removed = false;
  sequence: SectionRef[] | null = null;
  originalLength = 0;
  overlay = new Map<Key, any>();
  deleted = new Set<Key>();
  constructor(
    public originalPosition: number | null = null,
    public mat: number | null = null,
    public za: number | null = null,
    public awr: number | null = null,
  ) {}

  get isModified(): boolean {
    if (this.sequence !== null) {
      return (
        this.originalPosition === null ||
        this.sequence.some((r) => r.section !== null) ||
        this.sequence.map((r) => r.index).join() !== Array.from({ length: this.originalLength }, (_, i) => i).join()
      );
    }
    return this.overlay.size > 0 || this.deleted.size > 0 || this.originalPosition === null;
  }
}

const KEY_MESSAGE =
  "a section is addressed by an [MF, MT] pair, e.g. material.get([3, 2]), by [MF, MT, k] for the k-th section with this label, or by a section path such as '3/102#1' or '#0'";

/** A key of a section of a material: [MF, MT], [MF, MT, k] or a path. */
export type SectionKey = readonly [number, number] | readonly [number, number, number] | string | EndfPath;

type ParsedKey = [number | null, number | null, number | null, number | null, EndfPath | null];

function sectionKey(key: SectionKey): ParsedKey {
  if (Array.isArray(key)) {
    if (key.length === 3) {
      const k = key[2];
      if (!Number.isInteger(k) || k < 0) throw new KeyError(`the occurrence in [${key.join(", ")}] must be a non-negative int`);
      return [Number(key[0]), Number(key[1]), k, null, null];
    }
    if (key.length === 2) return [Number(key[0]), Number(key[1]), null, null, null];
    throw new KeyError(KEY_MESSAGE);
  }
  if (typeof key === "string" || key instanceof EndfPath) {
    const els = new EndfPath(key as any).elements;
    const rest = (n: number): EndfPath | null => (els.length > n ? EndfPath.fromElements(els.slice(n)) : null);
    if (els.length > 0 && els[0] instanceof PositionToken) return [null, null, null, els[0].k, rest(1)];
    if (els.length >= 2 && typeof els[0] === "number") {
      if (els[1] instanceof OccurrenceToken) return [els[0], els[1].mt, els[1].k, null, rest(2)];
      if (typeof els[1] === "number") return [els[0], els[1], null, null, rest(2)];
    }
    throw new KeyError(`the path '${String(key)}' does not address a section; a section of a material is addressed by MF/MT, MF/MT#k or #k`);
  }
  throw new KeyError(KEY_MESSAGE);
}

/** A material of an EndfFile. */
export class MaterialView {
  constructor(
    private readonly file: EndfFile,
    /** @internal */ readonly slot: MaterialSlot,
  ) {}

  private checkLive(): void {
    if (this.slot.removed) throw new Error("this material has been deleted from the tape");
  }

  /** Current position of the material on the tape. */
  get position(): number {
    this.checkLive();
    return this.file._positionOf(this.slot);
  }
  get mat(): number | null {
    this.checkLive();
    return this.slot.mat;
  }
  get za(): number | null {
    this.checkLive();
    return this.slot.za;
  }
  get awr(): number | null {
    this.checkLive();
    return this.slot.awr;
  }
  get isModified(): boolean {
    this.checkLive();
    return this.slot.isModified;
  }

  /** The [MF, MT] labels of the sections. */
  sections(): [number, number][] {
    this.checkLive();
    return this.file._slotSectionKeys(this.slot).map(unk);
  }

  /** The material in the nested form (detached copies of edited sections). */
  toTapeDict(): Material {
    this.checkLive();
    return this.file._assemble(this.slot, true, true, false);
  }

  /** The material in the list form. */
  toTapeList(): Material {
    this.checkLive();
    return this.file._assemble(this.slot, true, false, true);
  }

  private locate(key: SectionKey): [number, number, number | null, EndfPath | null] {
    const [mf, mt, occurrence, position, subpath] = sectionKey(key);
    const [m, t, k] = this.file._locateSlotSection(this.slot, mf, mt, occurrence, position);
    return [m, t, k, subpath];
  }

  /** A section (or a field of it with a path). */
  get(key: SectionKey): any {
    this.checkLive();
    const [mf, mt, k, subpath] = this.locate(key);
    return this.file._locatedView(this.slot, mf, mt, k, subpath);
  }

  /** Replace or add a section, or set a field of a section. */
  set(key: SectionKey, value: any): void {
    this.checkLive();
    let [mf, mt, occurrence, position, subpath] = sectionKey(key);
    let k: number | null = null;
    if (occurrence !== null || position !== null || subpath !== null) {
      [mf, mt, k] = this.file._locateSlotSection(this.slot, mf, mt, occurrence, position);
    }
    if (subpath === null) this.file._setSlotSection(this.slot, mf!, mt!, value, k);
    else this.file._setSlotField(this.slot, mf!, mt!, subpath, value, k);
  }

  /** Delete a section or a field of a section. */
  delete(key: SectionKey): void {
    this.checkLive();
    const [mf, mt, k, subpath] = this.locate(key);
    if (subpath === null) this.file._deleteSlotSection(this.slot, mf, mt, k);
    else this.file._deleteSlotField(this.slot, mf, mt, subpath, k);
  }

  /** Insert a section (at its place by label, or at a position). */
  insertSection(section: Section, position: number | null = null): number {
    this.checkLive();
    return this.file._insertSlotSection(this.slot, section, position);
  }

  has(key: SectionKey): boolean {
    this.checkLive();
    if (Array.isArray(key) && key.length === 2) {
      return this.file._slotSectionKeysSet(this.slot).has(k2(Number(key[0]), Number(key[1])));
    }
    let loc: [number, number, number | null, EndfPath | null];
    try {
      loc = this.locate(key);
    } catch (e) {
      if (e instanceof KeyError || e instanceof RangeError || (e as Error).name === "IndexError") return false;
      throw e;
    }
    return this.file._slotHas(this.slot, ...loc);
  }

  get length(): number {
    this.checkLive();
    return this.file._slotSectionKeys(this.slot).length;
  }

  [Symbol.iterator](): Iterator<[number, number]> {
    return this.sections()[Symbol.iterator]();
  }

  toString(): string {
    if (this.slot.removed) return `<MaterialView (deleted) MAT=${this.slot.mat}>`;
    return `<MaterialView position=${this.position} MAT=${this.slot.mat} ZA=${this.slot.za}>`;
  }
}

export interface EndfFileOptions {
  /** the parser (default: a new EndfParser) */
  parser?: EndfParser | null;
  /** "index" (default): parse on access; "load_raw": read all sections; "parse_all": parse all sections */
  mode?: "index" | "load_raw" | "parse_all";
  parsedCacheBytes?: number;
  rawCacheBytes?: number;
  /** "mark" (default): a section that fails to parse is a FailedSection; "raise": throw a SectionParseError */
  onError?: OnError;
  /** "eager" (default): check each edit at once, return frozen views; "deferred": live views, check on export */
  checkEdits?: "eager" | "deferred";
  /** check that the file did not change before each read (default false) */
  verifySource?: boolean;
  ignoreMissingTpid?: boolean;
  /** @internal */
  index?: TapeIndex;
}

/** Key of a material: its position, or a material path such as "125", "125#1/3/1", "#0/1/451/AWR". */
export type MaterialKey = number | string | EndfMaterialPath;

const UNSET = Symbol("unset");

/** Lazy, editable access to a tape file. */
export class EndfFile {
  private readonly filePath: string;
  private readonly parserInst: EndfParser;
  private readonly onError: OnError;
  private readonly checkEdits: "eager" | "deferred";
  private readonly verifySource: boolean;
  private ts!: TapeStructure;
  private freeOrder!: boolean;
  private readonly tapeIndex: TapeIndex;
  private materialSlots: MaterialSlot[];
  private readonly rawCache: WeightedLru<string>;
  private readonly sectionCache: SectionCache;
  private readonly materialViews = new Map<MaterialSlot, MaterialView>();
  private readonly secondaryIndexMap = new Map<string, Map<any, number[]>>();
  private sectionLines: Map<number, number> | null = null;
  private invalidated = false;

  constructor(filename: string, opts: EndfFileOptions = {}) {
    const mode = opts.mode ?? "index";
    if (!["index", "load_raw", "parse_all"].includes(mode)) throw new RangeError(`mode must be one of index, load_raw, parse_all, got '${mode}'`);
    checkOnError(opts.onError ?? "mark");
    const checkEdits = opts.checkEdits ?? "eager";
    if (checkEdits !== "eager" && checkEdits !== "deferred") throw new RangeError(`checkEdits must be one of eager, deferred, got '${checkEdits}'`);
    this.filePath = String(filename);
    this.parserInst = opts.parser ?? new EndfParser();
    if (!(this.parserInst instanceof EndfParser)) throw new TypeError("parser must be an EndfParser instance");
    this.onError = opts.onError ?? "mark";
    this.checkEdits = checkEdits;
    this.verifySource = opts.verifySource ?? false;
    this.initTapeStructure();
    this.tapeIndex =
      opts.index ?? TapeIndex.fromFile(this.filePath, { ignoreMissingTpid: opts.ignoreMissingTpid ?? false, tapeStructure: this.ts });
    this.materialSlots = this.tapeIndex.materials.map((e) => new MaterialSlot(e.position, e.mat, e.za, e.awr));
    this.rawCache = new WeightedLru(opts.rawCacheBytes ?? 64 << 20);
    this.sectionCache = new SectionCache(opts.parsedCacheBytes ?? 64 << 20);
    if (mode === "load_raw") this.preload(false);
    else if (mode === "parse_all") this.preload(true);
  }

  private initTapeStructure(): void {
    this.ts = this.parserInst.tapeStructure;
    let allMtAsc = true;
    for (let mf = 0; mf < 100; mf++) if (!this.ts.mtAscending(mf)) allMtAsc = false;
    this.freeOrder = !(this.ts.mfAscending && allMtAsc);
  }

  private ensureValid(): void {
    if (this.invalidated) {
      throw new StaleSourceError(
        `this EndfFile was invalidated when export() overwrote its source file '${this.filePath}'; its structural index no longer matches the file on disk -- re-open it with new EndfFile('${this.filePath}')`,
      );
    }
  }

  private preload(parse: boolean): void {
    for (const entry of this.tapeIndex) {
      for (const key of entry.sections.keys()) {
        const [mf, mt] = unk(key);
        if (parse) this.getSection(entry.position, mf, mt);
        else this.getRaw(entry.position, mf, mt, entry.sections.get(key)!);
      }
    }
  }

  /** Number of materials. */
  get length(): number {
    this.ensureValid();
    return this.materialSlots.length;
  }

  private materialView(slot: MaterialSlot): MaterialView {
    let view = this.materialViews.get(slot);
    if (view === undefined) {
      view = new MaterialView(this, slot);
      this.materialViews.set(slot, view);
    }
    return view;
  }

  private removeMaterial(position: number): void {
    const [slot] = this.materialSlots.splice(position, 1);
    if (slot === undefined) throw new RangeError("list index out of range");
    slot.removed = true;
    this.materialViews.delete(slot);
    this.secondaryIndexMap.clear();
  }

  private lookup(): MaterialLookup {
    const slots = this.materialSlots;
    return { length: slots.length, byMat: (mat) => slots.flatMap((s, i) => (s.mat === mat ? [i] : [])) };
  }

  private resolveMaterialKey(key: string | EndfMaterialPath): [number, EndfMaterialPath] {
    const mp = key instanceof EndfMaterialPath ? key : new EndfMaterialPath(key);
    if (mp.depth === "mf") {
      throw new RangeError(`EndfMaterialPath('${mp}') addresses a whole MF file; MF-level addressing is not supported -- address a section as material/MF/MT`);
    }
    return [mp.resolveMaterial(this.lookup()), mp];
  }

  private resolveKey(key: string | EndfMaterialPath): [number, number | null, number | null, EndfPath | null, number | null] {
    const [position, mp] = this.resolveMaterialKey(key);
    if (mp.depth === "material") return [position, null, null, null, null];
    const [mf, mt, k] = this._locateSlotSection(this.materialSlots[position]!, mp.mf, mp.mt, mp.sectionOccurrence, mp.sectionPosition);
    return [position, mf, mt, mp.subpath, k];
  }

  private slotAt(position: number): MaterialSlot {
    const slot = this.materialSlots[position < 0 ? this.materialSlots.length + position : position];
    if (slot === undefined) throw new RangeError("list index out of range");
    return slot;
  }

  /** A material (by position or path), a section or a field (by path). */
  get(key: MaterialKey): any {
    this.ensureValid();
    if (typeof key === "number") return this.materialView(this.slotAt(key));
    if (typeof key !== "string" && !(key instanceof EndfMaterialPath)) {
      throw new TypeError(
        "EndfFile is indexed by an integer material position or an EndfMaterialPath (string or object); use byMat() or byZa() for other lookups",
      );
    }
    const [position, mf, mt, subpath, k] = this.resolveKey(key);
    const slot = this.materialSlots[position]!;
    if (mf === null) return this.materialView(slot);
    return this._locatedView(slot, mf, mt!, k, subpath);
  }

  /** Set a section or a field addressed by a path. */
  set(key: string | EndfMaterialPath, value: any): void {
    this.ensureValid();
    if (typeof key === "number") throw new RangeError("a whole material cannot be assigned by position; use appendMaterial() to add a material");
    const [position, mp] = this.resolveMaterialKey(key);
    const slot = this.materialSlots[position]!;
    if (mp.depth === "material") throw new RangeError("a whole material cannot be assigned; use appendMaterial() to add a material");
    let mf: number;
    let mt: number;
    let k: number | null;
    if (mp.sectionPosition === null && mp.sectionOccurrence === null) [mf, mt, k] = [mp.mf!, mp.mt!, null];
    else [mf, mt, k] = this._locateSlotSection(slot, mp.mf, mp.mt, mp.sectionOccurrence, mp.sectionPosition);
    if (mp.subpath === null) this._setSlotSection(slot, mf, mt, value, k);
    else this._setSlotField(slot, mf, mt, mp.subpath, value, k);
  }

  /** Delete a material (by position or path), a section or a field. */
  delete(key: MaterialKey): void {
    this.ensureValid();
    if (typeof key === "number") {
      this.removeMaterial(key < 0 ? this.materialSlots.length + key : key);
      return;
    }
    const [position, mf, mt, subpath, k] = this.resolveKey(key);
    const slot = this.materialSlots[position]!;
    if (mf === null) {
      this.removeMaterial(position);
      return;
    }
    if (subpath === null) this._deleteSlotSection(slot, mf, mt!, k);
    else this._deleteSlotField(slot, mf, mt!, subpath, k);
  }

  /** Whether a material position or a path exists. */
  has(key: MaterialKey): boolean {
    this.ensureValid();
    if (typeof key === "number") return -this.materialSlots.length <= key && key < this.materialSlots.length;
    if (typeof key !== "string" && !(key instanceof EndfMaterialPath)) return false;
    let r: ReturnType<EndfFile["resolveKey"]>;
    try {
      r = this.resolveKey(key);
    } catch (e) {
      if (e instanceof KeyError || (e as Error).name === "IndexError") return false;
      throw e;
    }
    const [position, mf, mt, subpath, k] = r;
    if (mf === null) return true;
    return this._slotHas(this.materialSlots[position]!, mf, mt!, k, subpath);
  }

  /** @internal */
  _slotHas(slot: MaterialSlot, mf: number, mt: number, k: number | null, subpath: EndfPath | null): boolean {
    if (!this._slotSectionKeysSet(slot).has(k2(mf, mt))) return false;
    if (subpath === null) return true;
    let section: any;
    try {
      section = this.getLocated(slot, mf, mt, k);
    } catch (e) {
      if (e instanceof KeyError || e instanceof SectionParseError) return false;
      throw e;
    }
    if (!isPlainObject(section)) return false;
    return sectionHas(section, subpath);
  }

  *[Symbol.iterator](): Iterator<MaterialView> {
    this.ensureValid();
    for (let i = 0; i < this.materialSlots.length; i++) yield this.materialView(this.materialSlots[i]!);
  }

  /** All materials. */
  materials(): MaterialView[] {
    return [...this];
  }

  /** @internal */
  _positionOf(slot: MaterialSlot): number {
    const i = this.materialSlots.indexOf(slot);
    if (i < 0) throw new Error("this material has been deleted from the tape");
    return i;
  }

  /** Append a material given in the nested form {MF: {MT: section}}. */
  appendMaterial(material: Record<number, Record<number, Section>>, opts: { mat: number; za?: number | null; awr?: number | null }): MaterialView {
    this.ensureValid();
    const mat = Math.trunc(Number(opts.mat));
    const slot = new MaterialSlot(null, mat, opts.za == null ? null : Math.trunc(Number(opts.za)), opts.awr == null ? null : Number(opts.awr));
    for (const [mfs, mtdic] of Object.entries(material)) {
      const mf = Number(mfs);
      if (mf === 0) continue;
      for (const [mts, section0] of Object.entries(mtdic)) {
        const mt = Number(mts);
        EndfFile.checkSectionKey(mf, mt);
        let section: any = section0;
        if (isSectionView(section)) section = plain(section);
        if (!isPlainObject(section) && !Array.isArray(section)) {
          throw new TypeError(`section MF=${mf}/MT=${mt} of the appended material must be a mapping (parsed) or a list of strings (raw)`);
        }
        const sectionMat = EndfFile.sectionMat(section);
        if (sectionMat !== null && sectionMat !== mat) {
          throw new RangeError(`mat=${mat} was given, but section MF=${mf}/MT=${mt} of the material carries MAT=${sectionMat}; the two must agree`);
        }
        if (this.checkEdits === "eager") this.checkSection(mf, mt, section);
        slot.overlay.set(k2(mf, mt), section);
      }
    }
    this.materialSlots.push(slot);
    this.secondaryIndexMap.clear();
    return this.get(this.materialSlots.length - 1);
  }

  /** Reorder the materials by a permutation of their positions. */
  reorder(order: Iterable<number>): void {
    this.ensureValid();
    const o = [...order];
    const sorted = [...o].sort((a, b) => a - b);
    if (sorted.length !== this.materialSlots.length || sorted.some((x, i) => x !== i)) {
      throw new RangeError("order must be a permutation of the positions 0..length-1");
    }
    this.materialSlots = o.map((i) => this.materialSlots[i]!);
    this.secondaryIndexMap.clear();
  }

  private positions(mat: number | typeof UNSET = UNSET, za: number | typeof UNSET = UNSET): number[] {
    return this.materialSlots.flatMap((s, i) => ((mat === UNSET || s.mat === mat) && (za === UNSET || s.za === za) ? [i] : []));
  }

  /** The material with this MAT number (`occurrence` selects among several). */
  byMat(mat: number, opts: { occurrence?: number | null } = {}): MaterialView {
    this.ensureValid();
    const positions = this.positions(mat);
    if (positions.length === 0) throw new KeyError(`no material with MAT=${mat}`);
    if (opts.occurrence != null) {
      const p = positions.at(opts.occurrence);
      if (p === undefined) throw new RangeError("list index out of range");
      return this.get(p);
    }
    if (positions.length > 1) {
      throw new AmbiguousMaterialError(
        `MAT=${mat} matches ${positions.length} materials at positions [${positions.join(", ")}]; pass occurrence=0..${positions.length - 1}`,
      );
    }
    return this.get(positions[0]!);
  }

  /** The materials with this ZA number. */
  byZa(za: number): MaterialView[] {
    this.ensureValid();
    return this.positions(UNSET, za).map((i) => this.get(i));
  }

  /** The materials with the given MAT and/or ZA numbers. */
  find(opts: { mat?: number | null; za?: number | null } = {}): MaterialView[] {
    this.ensureValid();
    return this.positions(opts.mat ?? UNSET, opts.za ?? UNSET).map((i) => this.get(i));
  }

  /**
   * Map the values of a field (e.g. "1/451/LRP") or several fields to the
   * positions of the materials; the key of several fields is the JSON
   * array of their values.
   */
  buildIndex(sectionPath: string | readonly string[], opts: { name?: string | null } = {}): Map<any, number[]> {
    this.ensureValid();
    const [specs, isMulti] = parseIndexSpec(sectionPath);
    const mapping = new Map<any, number[]>();
    this.materialSlots.forEach((slot, position) => {
      const values = this.collectIndexValues(slot, specs);
      if (values === null) return;
      for (const v of values) {
        if (typeof v === "object" && v !== null && typeof (v as any).valueOf() === "object") {
          throw new RangeError(`section path ${JSON.stringify(sectionPath)} resolves to a non-hashable value; buildIndex needs scalar field(s)`);
        }
      }
      const plainValues = values.map((v) => (typeof v === "object" && v !== null ? (v as any).valueOf() : v));
      const key = isMulti ? JSON.stringify(plainValues) : plainValues[0];
      if (!mapping.has(key)) mapping.set(key, []);
      mapping.get(key)!.push(position);
    });
    if (opts.name != null) this.secondaryIndexMap.set(opts.name, mapping);
    return mapping;
  }

  private resolveQueryField(slot: MaterialSlot, mf: number, mt: number, subpath: EndfPath | null): [boolean, any] {
    if (!this._slotSectionKeysSet(slot).has(k2(mf, mt))) return [false, null];
    const section = this.getSlotSection(slot, mf, mt);
    if (section instanceof FailedSection) return [false, null];
    if (!sectionHas(section, subpath)) return [false, null];
    return [true, walkSection(section, subpath)];
  }

  private collectIndexValues(slot: MaterialSlot, specs: [number, number, EndfPath | null][]): any[] | null {
    const values: any[] = [];
    for (const [mf, mt, subpath] of specs) {
      const [found, value] = this.resolveQueryField(slot, mf, mt, subpath);
      if (!found) return null;
      values.push(value);
    }
    return values;
  }

  /** The materials whose field equals `value` (within `tol`) or satisfies `predicate`. */
  query(sectionPath: string, value: any = UNSET, opts: { predicate?: ((field: any) => boolean) | null; tol?: number } = {}): MaterialView[] {
    this.ensureValid();
    const predicate = opts.predicate ?? null;
    if ((value === UNSET) === (predicate === null)) throw new RangeError("pass exactly one of value or predicate");
    const [mf, mt, subpath] = parseSectionPath(sectionPath);
    const matches: MaterialView[] = [];
    this.materialSlots.forEach((slot, position) => {
      const [found, field] = this.resolveQueryField(slot, mf, mt, subpath);
      if (!found) return;
      const matched = predicate !== null ? Boolean(predicate(frozenView(field))) : valueMatch(field, value, opts.tol ?? 0);
      if (matched) matches.push(this.get(position));
    });
    return matches;
  }

  /** Indexes built with buildIndex(..., {name}). */
  get secondaryIndexes(): Map<string, Map<any, number[]>> {
    return this.secondaryIndexMap;
  }

  /** @internal */
  _slotSectionKeysSet(slot: MaterialSlot): Set<Key> {
    if (slot.sequence !== null) return new Set(slot.sequence.map((r) => k2(r.mf, r.mt)));
    const keys = new Set<Key>(slot.originalPosition !== null ? this.tapeIndex.materials[slot.originalPosition]!.sections.keys() : []);
    for (const d of slot.deleted) keys.delete(d);
    for (const o of slot.overlay.keys()) keys.add(o);
    return keys;
  }

  /** @internal */
  _slotSectionKeys(slot: MaterialSlot): Key[] {
    if (slot.sequence !== null) return slot.sequence.map((r) => k2(r.mf, r.mt));
    if (!this.freeOrder) {
      return [...this._slotSectionKeysSet(slot)]
        .map(unk)
        .sort((a, b) => a[0] - b[0] || a[1] - b[1])
        .map(([a, b]) => k2(a, b));
    }
    let keys: Key[] = [];
    if (slot.originalPosition !== null) {
      const entry = this.tapeIndex.materials[slot.originalPosition]!;
      keys = entry.sectionList.map(([[mf, mt]]) => k2(mf, mt)).filter((k) => !slot.deleted.has(k));
    }
    const present = new Set(keys);
    for (const k of slot.overlay.keys()) if (!present.has(k)) keys.push(k);
    return keys;
  }

  private repeatedCount(slot: MaterialSlot, mf: number, mt: number): number {
    if (slot.sequence !== null) {
      const n = slot.sequence.filter((r) => r.mf === mf && r.mt === mt).length;
      return n > 1 ? n : 0;
    }
    if (slot.originalPosition === null) return 0;
    const entry = this.tapeIndex.materials[slot.originalPosition]!;
    if (!entry.hasRepeatedSections) return 0;
    const n = entry.sectionList.filter(([[a, b]]) => a === mf && b === mt).length;
    return n > 1 ? n : 0;
  }

  private static sectionHint(mf: number | null, mt: number | null): string {
    return `material.get([${mf}, ${mt}, k]) or ${mf}/${mt}#k`;
  }

  private checkNotRepeated(slot: MaterialSlot, mf: number, mt: number): void {
    if (this.repeatedCount(slot, mf, mt)) {
      const labels = this._slotSectionKeys(slot);
      const positions = labels.flatMap((l, p) => (l === k2(mf, mt) ? [p] : []));
      throw ambiguousSectionError(mf, mt, positions, EndfFile.sectionHint(mf, mt));
    }
  }

  private ensureSequence(slot: MaterialSlot): SectionRef[] {
    if (slot.sequence !== null) return slot.sequence;
    const refs: SectionRef[] = [];
    if (slot.originalPosition !== null) {
      const list = this.tapeIndex.materials[slot.originalPosition]!.sectionList;
      list.forEach(([[mf, mt]], index) => {
        const key = k2(mf, mt);
        if (slot.deleted.has(key)) return;
        refs.push(new SectionRef(mf, mt, index, slot.overlay.has(key) ? slot.overlay.get(key) : null));
      });
      slot.originalLength = list.length;
    }
    const present = new Set(refs.map((r) => k2(r.mf, r.mt)));
    for (const [key, section] of slot.overlay) {
      if (!present.has(key)) {
        const labels = refs.map((r) => [r.mf, r.mt] as [number, number]);
        const [mf, mt] = unk(key);
        refs.splice(insertionIndex(labels, [mf, mt]), 0, new SectionRef(mf, mt, null, section));
      }
    }
    slot.overlay = new Map();
    slot.deleted = new Set();
    slot.sequence = refs;
    return refs;
  }

  private static refsOf(slot: MaterialSlot, mf: number, mt: number): SectionRef[] {
    return slot.sequence!.filter((r) => r.mf === mf && r.mt === mt);
  }

  private ref(slot: MaterialSlot, mf: number, mt: number, k: number | null): SectionRef {
    const refs = EndfFile.refsOf(slot, mf, mt);
    if (refs.length === 0) throw new KeyError(`this material has no MF=${mf}/MT=${mt} section`);
    if (k === null) {
      if (refs.length > 1) this.checkNotRepeated(slot, mf, mt);
      return refs[0]!;
    }
    const r = refs.at(k);
    if (r === undefined) throw new RangeError("list index out of range");
    return r;
  }

  private refSection(slot: MaterialSlot, ref: SectionRef): any {
    if (ref.section !== null) return ref.section;
    return this.originalSection(slot.originalPosition!, ref.index!);
  }

  private originalOccurrence(position: number, index: number): [[number, number], number | null] {
    const list = this.tapeIndex.materials[position]!.sectionList;
    const key = list[index]![0];
    const labels = list.map(([l]) => k2(...l));
    const kk = k2(...key);
    if (labels.filter((l) => l === kk).length === 1) return [key, null];
    return [key, labels.slice(0, index).filter((l) => l === kk).length];
  }

  private originalSection(position: number, index: number): any {
    const [[mf, mt], k] = this.originalOccurrence(position, index);
    if (k === null) return this.getSection(position, mf, mt);
    return this.getRepeatedSection(position, mf, mt, k);
  }

  private originalRaw(position: number, index: number): string {
    const [[mf, mt], k] = this.originalOccurrence(position, index);
    const secEntry = this.tapeIndex.materials[position]!.sectionList[index]![1];
    if (k === null) return this.getRaw(position, mf, mt, secEntry);
    const key = `${position},${mf},${mt},${k}`;
    let raw = this.rawCache.get(key);
    if (raw === undefined) {
      raw = this.readSpan(secEntry.offset, secEntry.length);
      this.rawCache.put(key, raw, secEntry.length);
    }
    return raw;
  }

  private usesSequence(slot: MaterialSlot, mf: number, mt: number, k: number | null, adding = false): boolean {
    if (slot.sequence !== null || k !== null) return true;
    return adding && this.freeOrder && !this._slotSectionKeysSet(slot).has(k2(mf, mt));
  }

  /** @internal */
  _insertSlotSection(slot: MaterialSlot, section: any, position: number | null = null): number {
    this.ensureValid();
    if (isSectionView(section)) section = plain(section);
    if (!isPlainObject(section) && !Array.isArray(section)) throw new TypeError("a section must be a mapping (parsed) or a list of strings (raw)");
    const [mf, mt] = sectionLabelOf(section);
    EndfFile.checkSectionKey(mf, mt);
    if (this.checkEdits === "eager") this.checkSection(mf, mt, section);
    const refs = this.ensureSequence(slot);
    if (position === null) position = insertionIndex(refs.map((r) => [r.mf, r.mt] as [number, number]), [mf, mt]);
    else if (!(Number.isInteger(position) && position >= 0 && position <= refs.length)) {
      const e = new Error(`section position ${position} out of range for an insertion; the material has ${refs.length} sections`);
      e.name = "IndexError";
      throw e;
    }
    refs.splice(position, 0, new SectionRef(mf, mt, null, section));
    return position;
  }

  /** @internal */
  _locateSlotSection(
    slot: MaterialSlot,
    mf: number | null = null,
    mt: number | null = null,
    occurrence: number | null = null,
    position: number | null = null,
  ): [number, number, number | null] {
    if (position === null && occurrence === null && !this.repeatedCount(slot, mf!, mt!)) return [mf!, mt!, null];
    const labels = this._slotSectionKeys(slot);
    if (position === null && !labels.includes(k2(mf!, mt!))) throw new KeyError(`this material has no MF=${mf}/MT=${mt} section`);
    const hint = mf === null ? undefined : EndfFile.sectionHint(mf, mt);
    const p = locateInLabels(labels.map(unk), mf, mt, occurrence, position, hint);
    const l = labels[p]!;
    const [a, b] = unk(l);
    if (labels.filter((x) => x === l).length === 1) return [a, b, null];
    return [a, b, labels.slice(0, p).filter((x) => x === l).length];
  }

  private getLocated(slot: MaterialSlot, mf: number, mt: number, k: number | null): any {
    if (k === null) return this.getSlotSection(slot, mf, mt);
    if (slot.sequence !== null) return this.refSection(slot, this.ref(slot, mf, mt, k));
    return this.getRepeatedSection(slot.originalPosition!, mf, mt, k);
  }

  /** @internal */
  _locatedView(slot: MaterialSlot, mf: number, mt: number, k: number | null, subpath: EndfPath | null = null): any {
    const section = this.getLocated(slot, mf, mt, k);
    let touch: (() => void) | null = null;
    if (this.checkEdits === "deferred" && this.usesSequence(slot, mf, mt, k)) {
      let ref = slot.sequence !== null ? this.ref(slot, mf, mt, k) : null;
      if (ref === null) {
        this.ensureSequence(slot);
        ref = this.ref(slot, mf, mt, k);
      }
      const r = ref;
      touch = () => {
        r.section = section;
      };
    }
    return this.view(slot, mf, mt, section, subpath, touch);
  }

  private getRepeatedSection(position: number, mf: number, mt: number, k: number): any {
    this.ensureValid();
    const key = `${position},${mf},${mt},${k}`;
    const cached = this.sectionCache.get(key);
    if (cached !== undefined) return cached;
    const entry = this.tapeIndex.materials[position]!;
    const secEntry = entry.sectionList.filter(([[a, b]]) => a === mf && b === mt)[k]![1];
    let raw = this.rawCache.get(key);
    if (raw === undefined) {
      raw = this.readSpan(secEntry.offset, secEntry.length);
      this.rawCache.put(key, raw, secEntry.length);
    }
    const section = this.parseSection(entry, mf, mt, raw);
    this.sectionCache.put(key, section, secEntry.length);
    return section;
  }

  private getSlotSection(slot: MaterialSlot, mf: number, mt: number): any {
    this.ensureValid();
    this.checkNotRepeated(slot, mf, mt);
    if (slot.sequence !== null) return this.refSection(slot, this.ref(slot, mf, mt, null));
    const key = k2(mf, mt);
    if (slot.overlay.has(key)) return slot.overlay.get(key);
    if (slot.deleted.has(key)) throw new KeyError(`this material has no MF=${mf}/MT=${mt} section`);
    if (slot.originalPosition === null || !this.tapeIndex.materials[slot.originalPosition]!.sections.has(key)) {
      throw new KeyError(`this material has no MF=${mf}/MT=${mt} section`);
    }
    return this.getSection(slot.originalPosition, mf, mt);
  }

  private static checkSectionKey(mf: number, mt: number): void {
    if (mf < 1 || mt < 1) {
      throw new RangeError(`MF=${mf}/MT=${mt} is not a valid section key; a material section has MF >= 1 and MT >= 1`);
    }
  }

  private static sectionMat(section: any): number | null {
    if (isPlainObject(section)) {
      const mat = section.MAT;
      return mat === undefined || mat === null ? null : Math.trunc(Number(mat));
    }
    if (Array.isArray(section) && section.length > 0) {
      const mat = controlNumbers(section[0])[0];
      return mat > 0 ? mat : null;
    }
    return null;
  }

  /** @internal */
  _setSlotSection(slot: MaterialSlot, mf: number, mt: number, value: any, k: number | null = null): void {
    this.ensureValid();
    EndfFile.checkSectionKey(mf, mt);
    if (k === null) this.checkNotRepeated(slot, mf, mt);
    if (isSectionView(value)) value = plain(value);
    if (!isPlainObject(value) && !Array.isArray(value)) throw new TypeError("a section must be a mapping (parsed) or a list of strings (raw)");
    if (this.checkEdits === "eager") this.checkSection(mf, mt, value);
    if (this.usesSequence(slot, mf, mt, k, true)) {
      const refs = this.ensureSequence(slot);
      if (k === null && EndfFile.refsOf(slot, mf, mt).length === 0) {
        const labels = refs.map((r) => [r.mf, r.mt] as [number, number]);
        refs.splice(insertionIndex(labels, [mf, mt]), 0, new SectionRef(mf, mt, null, value));
      } else this.ref(slot, mf, mt, k).section = value;
      return;
    }
    slot.overlay.set(k2(mf, mt), value);
    slot.deleted.delete(k2(mf, mt));
  }

  private commitSection(slot: MaterialSlot, mf: number, mt: number, k: number | null, section: any): void {
    if (this.usesSequence(slot, mf, mt, k)) {
      this.ensureSequence(slot);
      this.ref(slot, mf, mt, k).section = section;
      return;
    }
    slot.overlay.set(k2(mf, mt), section);
    slot.deleted.delete(k2(mf, mt));
  }

  /** @internal */
  _setSlotField(slot: MaterialSlot, mf: number, mt: number, subpath: EndfPath, value: any, k: number | null = null): void {
    value = ownValue(value);
    const section = this.getLocated(slot, mf, mt, k);
    this.requireMappingSection(section, mf, mt);
    if (this.checkEdits === "eager") {
      const work = plain(section);
      EndfFile.setAt(work, subpath, value);
      this.checkSection(mf, mt, work);
      this.commitSection(slot, mf, mt, k, work);
    } else {
      EndfFile.setAt(section, subpath, value);
      this.commitSection(slot, mf, mt, k, section);
    }
  }

  /** @internal */
  _deleteSlotSection(slot: MaterialSlot, mf: number, mt: number, k: number | null = null): void {
    if (k === null) this.checkNotRepeated(slot, mf, mt);
    this.ensureValid();
    if (!this._slotSectionKeysSet(slot).has(k2(mf, mt))) throw new KeyError(`this material has no MF=${mf}/MT=${mt} section`);
    if (this.usesSequence(slot, mf, mt, k)) {
      this.ensureSequence(slot);
      const r = this.ref(slot, mf, mt, k);
      slot.sequence!.splice(slot.sequence!.indexOf(r), 1);
      return;
    }
    slot.overlay.delete(k2(mf, mt));
    if (slot.originalPosition !== null && this.tapeIndex.materials[slot.originalPosition]!.sections.has(k2(mf, mt))) {
      slot.deleted.add(k2(mf, mt));
    }
  }

  /** @internal */
  _deleteSlotField(slot: MaterialSlot, mf: number, mt: number, subpath: EndfPath, k: number | null = null): void {
    if (this.checkEdits === "eager") {
      throw new RangeError(
        "deleting a section field is rejected in checkEdits: 'eager' mode because the resulting section no longer conforms to its ENDF recipe; open the EndfFile with checkEdits: 'deferred', or assign a whole edited section",
      );
    }
    const section = this.getLocated(slot, mf, mt, k);
    this.requireMappingSection(section, mf, mt);
    const [parent, last] = navigate(section, subpath);
    if (Array.isArray(parent) && typeof last === "number") parent.splice(last, 1);
    else delete parent[last];
    this.commitSection(slot, mf, mt, k, section);
  }

  private requireMappingSection(section: any, mf: number, mt: number): void {
    if (section instanceof FailedSection) {
      throw this.sectionParseError(
        `MF=${mf}/MT=${mt} of the material at position ${section.position} failed to parse`,
        section.position,
        mf,
        mt,
        section.exception,
        section.rawLines,
      );
    }
    if (!isPlainObject(section)) throw new TypeError(`MF=${mf}/MT=${mt} is a recipe-less (raw) section; it has no addressable fields`);
  }

  private static setAt(container: any, subpath: EndfPath, value: any): void {
    const [parent, last] = navigate(container, subpath);
    parent[last] = value;
  }

  private view(slot: MaterialSlot, mf: number, mt: number, section: any, subpath: EndfPath | null, touch: (() => void) | null): any {
    if (section instanceof FailedSection) {
      throw this.sectionParseError(
        `MF=${mf}/MT=${mt} of the material at position ${section.position} failed to parse`,
        section.position,
        mf,
        mt,
        section.exception,
        section.rawLines,
      );
    }
    let view: any;
    if (this.checkEdits === "deferred") {
      if (touch === null) {
        touch = () => {
          if (slot.sequence !== null) {
            this.touchInSequence(slot, mf, mt, section);
            return;
          }
          slot.overlay.set(k2(mf, mt), section);
          slot.deleted.delete(k2(mf, mt));
        };
      }
      view = makeView(section, false, touch);
    } else view = makeView(section, true);
    if (subpath === null) return view;
    return subpath.get(view);
  }

  private touchInSequence(slot: MaterialSlot, mf: number, mt: number, section: any): void {
    const refs = EndfFile.refsOf(slot, mf, mt);
    if (refs.some((r) => r.section === section)) return;
    for (const r of refs) {
      if (r.section === null && r.index !== null && this.originalSection(slot.originalPosition!, r.index) === section) {
        r.section = section;
        return;
      }
    }
    if (refs.length === 1) refs[0]!.section = section;
  }

  private checkSection(mf: number, mt: number, section: any): void {
    if (!isPlainObject(section)) return;
    try {
      this.parserInst.write({ 0: { 0: [this.tpidOrDefault()] }, [mf]: { [mt]: section } } as any);
    } catch (exc) {
      const e = new SectionRenderError(
        `the edited MF=${mf}/MT=${mt} section does not render to valid ENDF-6 text: ${(exc as Error).message ?? String(exc)}`,
      );
      (e as any).cause = exc;
      throw e;
    }
  }

  /** The edited sections that do not render to valid ENDF-6 text: [position, MF, MT, error]. */
  invalidEdits(): [number, number, number, SectionRenderError][] {
    const report: [number, number, number, SectionRenderError][] = [];
    this.materialSlots.forEach((slot, position) => {
      const edited: [Key, any][] =
        slot.sequence !== null
          ? slot.sequence.filter((r) => r.section !== null).map((r) => [k2(r.mf, r.mt), r.section])
          : [...slot.overlay];
      for (const [key, section] of edited) {
        if (!isPlainObject(section)) continue;
        const [mf, mt] = unk(key);
        try {
          this.checkSection(mf, mt, section);
        } catch (exc) {
          if (exc instanceof SectionRenderError) report.push([position, mf, mt, exc]);
          else throw exc;
        }
      }
    });
    return report;
  }

  private tpidOrDefault(): string {
    return this.tapeIndex.tpidLine ?? DEFAULT_TPID_LINE;
  }

  private getRaw(position: number, mf: number, mt: number, secEntry: SectionIndexEntry): string {
    const key = `${position},${mf},${mt}`;
    const cached = this.rawCache.get(key);
    if (cached !== undefined) return cached;
    const raw = this.readSpan(secEntry.offset, secEntry.length);
    this.rawCache.put(key, raw, secEntry.length);
    return raw;
  }

  private getSection(position: number, mf: number, mt: number): any {
    const key = `${position},${mf},${mt}`;
    const cached = this.sectionCache.get(key);
    if (cached !== undefined) return cached;
    const entry = this.tapeIndex.materials[position]!;
    const secEntry = entry.sections.get(k2(mf, mt));
    if (secEntry === undefined) throw new KeyError(`material at position ${position} (MAT=${entry.mat}) has no MF=${mf}/MT=${mt} section`);
    const raw = this.getRaw(position, mf, mt, secEntry);
    const section = this.parseSection(entry, mf, mt, raw);
    this.sectionCache.put(key, section, secEntry.length);
    return section;
  }

  private miniTape(entry: MaterialIndexEntry, raw: string, mf: number): string {
    const tail = (this.ts.fend(mf) ? controlLine(entry.mat, 0, 0) + "\n" : "") + controlLine(0, 0, 0) + "\n" + TEND_LINE;
    if (raw.includes("\r")) return [this.tpidOrDefault(), ...splitLines(raw), tail].join("\n");
    const sep = raw && !raw.endsWith("\n") ? "\n" : "";
    return this.tpidOrDefault() + "\n" + raw + sep + tail;
  }

  private parseSection(entry: MaterialIndexEntry, mf: number, mt: number, raw: string): any {
    let section: any;
    let mismatches: ToleratedMismatch[];
    try {
      const [result, m] = this.parserInst.parseAndCollect(this.miniTape(entry, raw, mf));
      mismatches = m;
      section = sectionOf(result, mf, mt);
    } catch (exc) {
      if (this.onError === "raise") {
        throw this.sectionParseError(
          `failed to parse MF=${mf}/MT=${mt} of the material at position ${entry.position} (MAT=${entry.mat})`,
          entry.position,
          mf,
          mt,
          exc,
          splitLines(raw),
        );
      }
      return new FailedSection(exc, splitLines(raw), entry.position, mf, mt);
    }
    if (mismatches.length > 0) {
      warnToleratedMismatches(this.mismatchesInFileLines(entry.position, mf, mt, mismatches), this.filePath, this.parserInst.onWarning);
    }
    return section;
  }

  private mismatchesInFileLines(position: number, mf: number, mt: number, mismatches: ToleratedMismatch[], first = 2): ToleratedMismatch[] {
    const start = this.sectionFirstLine(position, mf, mt) ?? 1;
    return mismatches.map((m) => ({ ...m, line: start + m.line - first }));
  }

  private sectionParseError(message: string, position: number, mf: number, mt: number, exc: unknown, lines: readonly string[]): SectionParseError {
    const line = this.sectionFirstLine(position, mf, mt);
    let detail = exc instanceof Error ? exc.message : String(exc);
    if (line !== null) detail = messageInFileLines(detail, line, lines);
    const e = new SectionParseError(message, { position, mat: this.tapeIndex.materials[position]!.mat, mf, mt, line, detail });
    (e as any).cause = exc;
    return e;
  }

  private sectionFirstLine(position: number, mf: number, mt: number): number | null {
    const secEntry = this.tapeIndex.materials[position]!.sections.get(k2(mf, mt));
    if (secEntry === undefined) return null;
    if (this.sectionLines === null) {
      const offsets: number[] = [];
      for (const entry of this.tapeIndex) for (const s of entry.sections.values()) offsets.push(s.offset);
      try {
        this.sectionLines = textLineNumbers(fs.readFileSync(this.filePath, "latin1"), offsets);
      } catch {
        return null;
      }
    }
    return this.sectionLines.get(secEntry.offset) ?? null;
  }

  private readSpan(offset: number, length: number): string {
    if (this.verifySource) this.checkSource();
    const fd = fs.openSync(this.filePath, "r");
    try {
      const buf = Buffer.alloc(length);
      let got = 0;
      while (got < length) {
        const n = fs.readSync(fd, buf, got, length - got, offset + got);
        if (n === 0) break;
        got += n;
      }
      return buf.toString("latin1", 0, got);
    } finally {
      fs.closeSync(fd);
    }
  }

  private checkSource(): void {
    const st = fs.statSync(this.filePath, { bigint: true });
    if (Number(st.size) !== this.tapeIndex.sourceSize || st.mtimeNs !== this.tapeIndex.sourceMtimeNs) {
      throw new StaleSourceError(`the source file '${this.filePath}' changed after it was indexed`);
    }
  }

  /** @internal */
  _assemble(slot: MaterialSlot, detach = false, asDict = false, asList = false): Material {
    const tpid = [this.tpidOrDefault()];
    if (asDict) {
      for (const key of this._slotSectionKeysSet(slot)) {
        const [mf, mt] = unk(key);
        const n = this.repeatedCount(slot, mf, mt);
        if (n) {
          throw new TapeStructureError(
            `MF=${mf}/MT=${mt} occurs ${n} times in this material; the nested form {MF: {MT: section}} holds one section per MF/MT; use toTapeList() for the list form`,
          );
        }
      }
    }
    if (slot.sequence !== null) {
      const sections: any[] = [tpid, ...slot.sequence.map((r) => this.assembledRef(slot, r, detach))];
      if (!asDict) return sections;
      const material: any = { 0: { 0: tpid } };
      slot.sequence.forEach((r, i) => {
        (material[r.mf] ??= {})[r.mt] = sections[i + 1];
      });
      return material;
    }
    const entry = slot.originalPosition !== null ? this.tapeIndex.materials[slot.originalPosition]! : null;
    const repeated = entry !== null && entry.hasRepeatedSections;
    if (asList || (!asDict && (this.freeOrder || repeated))) return this.assembleList(slot, entry, tpid, detach);
    const material: any = { 0: { 0: tpid } };
    for (const key of this._slotSectionKeys(slot)) {
      const [mf, mt] = unk(key);
      (material[mf] ??= {})[mt] = this.assembledSection(slot, mf, mt, detach);
    }
    return material;
  }

  private assembledSection(slot: MaterialSlot, mf: number, mt: number, detach: boolean, secEntry: SectionIndexEntry | null = null): any {
    if (secEntry === null && slot.overlay.has(k2(mf, mt))) {
      let section = slot.overlay.get(k2(mf, mt));
      if (Array.isArray(section)) section = stripSend(section);
      if (detach) section = plain(section);
      return section;
    }
    let raw: string;
    if (secEntry === null) {
      const e = this.tapeIndex.materials[slot.originalPosition!]!.sections.get(k2(mf, mt))!;
      raw = this.getRaw(slot.originalPosition!, mf, mt, e);
    } else raw = this.readSpan(secEntry.offset, secEntry.length);
    return stripSend(splitLines(raw));
  }

  private assembledRef(slot: MaterialSlot, ref: SectionRef, detach: boolean): any {
    if (ref.section !== null) {
      let section = ref.section;
      if (Array.isArray(section)) section = stripSend(section);
      if (detach) section = plain(section);
      return section;
    }
    return stripSend(splitLines(this.originalRaw(slot.originalPosition!, ref.index!)));
  }

  private assembleList(slot: MaterialSlot, entry: MaterialIndexEntry | null, tpid: string[], detach: boolean): any[] {
    const sections: any[] = [tpid];
    let added: Key[] | null = null;
    if (entry !== null && entry.hasRepeatedSections) {
      const counts = new Map<Key, number>();
      for (const [[mf, mt]] of entry.sectionList) counts.set(k2(mf, mt), (counts.get(k2(mf, mt)) ?? 0) + 1);
      for (const [[mf, mt], secEntry] of entry.sectionList) {
        const key = k2(mf, mt);
        if (slot.deleted.has(key)) continue;
        const repeated = counts.get(key)! > 1;
        sections.push(this.assembledSection(slot, mf, mt, detach, repeated ? secEntry : null));
      }
      added = [...slot.overlay.keys()].filter((k) => !counts.has(k));
    }
    const keys = added ?? this._slotSectionKeys(slot);
    for (const key of keys) sections.push(this.assembledSection(slot, ...unk(key), detach));
    return sections;
  }

  private checkDeferredEdits(): void {
    if (this.checkEdits !== "deferred") return;
    const report = this.invalidEdits();
    if (report.length > 0) {
      const [position, mf, mt, exc] = report[0]!;
      const e = new SectionRenderError(
        `the edited MF=${mf}/MT=${mt} section of the material at position ${position} does not render to valid ENDF-6 text (${report.length} edited section(s) failed to render); call invalidEdits() for the full report`,
      );
      (e as any).cause = (exc as any).cause;
      throw e;
    }
  }

  private checkMaterialsHaveSections(): void {
    this.materialSlots.forEach((slot, position) => {
      if (this._slotSectionKeysSet(slot).size === 0) {
        throw new TapeStructureError(
          `the material at position ${position} has no sections; a material must have at least one section to be written -- use endfFile.delete(position) to remove a material entirely`,
        );
      }
    });
  }

  private emptyTapeText(): string {
    return this.tpidOrDefault() + "\n" + TEND_LINE + "\n";
  }

  private *outputMaterials(): Generator<Material> {
    for (const slot of this.materialSlots) yield this._assemble(slot);
  }

  /** The text of the (edited) tape. */
  toText(): string {
    this.ensureValid();
    this.checkDeferredEdits();
    this.checkMaterialsHaveSections();
    if (this.materialSlots.length === 0) return this.emptyTapeText();
    return writeTape(this.outputMaterials() as any, { parser: this.parserInst });
  }

  /** Write the (edited) tape to a file. */
  export(target: string, opts: { overwrite?: boolean } = {}): void {
    this.ensureValid();
    this.checkDeferredEdits();
    this.checkMaterialsHaveSections();
    target = String(target);
    if (fs.existsSync(target) && !opts.overwrite) {
      const e = new Error(`file ${target} already exists; pass overwrite: true to replace it`);
      e.name = "FileExistsError";
      throw e;
    }
    const real = (p: string): string => {
      try {
        return fs.realpathSync(p);
      } catch {
        return path.resolve(p);
      }
    };
    const ontoSource = real(target) === real(this.filePath);
    const tmp = target + ".endfparserpy-tmp";
    try {
      if (this.materialSlots.length > 0) writeTapeFile(this.outputMaterials() as any, tmp, { parser: this.parserInst, overwrite: true });
      else fs.writeFileSync(tmp, this.emptyTapeText(), "latin1");
      fs.renameSync(tmp, target);
    } catch (e) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* ignore */
      }
      throw e;
    }
    if (ontoSource) this.invalidated = true;
  }

  /** Drop the cached sections (of the material at `position`, or all). */
  unload(position: number | null = null): void {
    if (position === null) {
      this.rawCache.clear();
      this.sectionCache.clear();
      return;
    }
    const original = this.slotAt(position).originalPosition;
    if (original !== null) {
      this.rawCache.dropMaterial(original);
      this.sectionCache.dropMaterial(original);
    }
  }

  /** Alias of unload() (the context manager exit of Python). */
  close(): void {
    this.unload();
  }

  /** Bytes held by the raw and the parsed section caches. */
  get cacheNbytes(): [number, number] {
    return [this.rawCache.nbytes, this.sectionCache.nbytes];
  }

  get index(): TapeIndex {
    return this.tapeIndex;
  }

  get parser(): EndfParser {
    return this.parserInst;
  }

  get path(): string {
    return this.filePath;
  }

  toString(): string {
    return `<EndfFile '${this.filePath}': ${this.materialSlots.length} materials${this.invalidated ? " (invalidated)" : ""}>`;
  }
}
