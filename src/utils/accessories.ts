/**
 * Convenient access to nested ENDF data by paths such as `"3/1/xstable/E"`
 * or `"1/451/HSUB[2]"` (port of endf_parserpy.utils.accessories).
 *
 * A path on a material in the list form starts with a section selector:
 * `MF/MT`, `MF/MT#k` (k-th occurrence) or `#k` (position).
 */
import { IndexError, KeyError } from "../errors.js";
import * as sections from "./sections.js";
import { isPlainObject, type Material, type Section } from "./tapeStructure.js";

/** Section selector `#k` (position of a section in the material). */
export class PositionToken {
  constructor(readonly k: number) {}
  toString(): string {
    return `#${this.k}`;
  }
}

/** Section selector `MT#k` (k-th occurrence of MF/MT). */
export class OccurrenceToken {
  constructor(
    readonly mt: number,
    readonly k: number,
  ) {}
  toString(): string {
    return `${this.mt}#${this.k}`;
  }
}

export type PathElement = string | number | PositionToken | OccurrenceToken;
export type PathSpec = string | number | readonly PathElement[] | EndfPath;

export function parseSelectorToken(token: string): PositionToken | OccurrenceToken {
  let m = /^#([0-9]+)$/.exec(token);
  if (m) return new PositionToken(parseInt(m[1]!, 10));
  m = /^([0-9]+)#([0-9]+)$/.exec(token);
  if (m) return new OccurrenceToken(parseInt(m[1]!, 10), parseInt(m[2]!, 10));
  throw new RangeError(`invalid section selector '${token}'; expected MF/MT, MF/MT#k or #k with non-negative integers`);
}

function isToken(x: unknown): x is PositionToken | OccurrenceToken {
  return x instanceof PositionToken || x instanceof OccurrenceToken;
}

function pathStr(els: readonly PathElement[]): string {
  return els.map(String).join("/");
}

function checkPlacement(els: readonly PathElement[]): void {
  els.forEach((el, i) => {
    if (el instanceof PositionToken && i !== 0) {
      throw new RangeError(`the section selector '${el}' must be the first element of the path '${pathStr(els)}'`);
    }
    if (el instanceof OccurrenceToken && (i !== 1 || typeof els[0] !== "number")) {
      throw new RangeError(`the occurrence '${el}' must follow the MF at the start of the path '${pathStr(els)}'`);
    }
  });
}

function expandArrayNotation(t: string): string[] {
  if (!t.includes("[")) return [t];
  if (!t.endsWith("]")) throw new RangeError(`invalid path element \`${t}\``);
  const idx = t.indexOf("[");
  return [t.slice(0, idx), ...t.slice(idx + 1, -1).split(",").map((s) => s.trim())];
}

function validate(els: readonly PathElement[]): void {
  for (const el of els) {
    if (typeof el === "number" || isToken(el)) continue;
    if ((!/^[A-Za-z0-9_]+$/.test(el) || /^[0-9]/.test(el) || /^_+$/.test(el)) && el !== "*") {
      throw new RangeError(`invalid path element \`${el}\``);
    }
  }
}

function standardize(spec: readonly unknown[]): [PathElement[], boolean] {
  const res: PathElement[] = [];
  let hasTokens = false;
  for (const x0 of spec) {
    if (isToken(x0)) {
      res.push(x0);
      hasTokens = true;
      continue;
    }
    if (typeof x0 === "number") {
      res.push(x0);
      continue;
    }
    const t = String(x0).trim();
    if (t === "") continue;
    if (t.includes("#")) {
      res.push(parseSelectorToken(t));
      hasTokens = true;
    } else {
      for (const e of expandArrayNotation(t)) res.push(/^[0-9]+$/.test(e) ? parseInt(e, 10) : e);
    }
  }
  validate(res);
  return [res, hasTokens];
}

function isMutable(x: unknown): x is object {
  return x !== null && typeof x === "object";
}

/** A path into nested ENDF data. */
export class EndfPath {
  readonly elements: readonly PathElement[];
  readonly hasTokens: boolean;
  arrayType: "dict" | "list";
  leading: "dict" | "list";

  constructor(pathspec: PathSpec = "", arrayType: "dict" | "list" = "dict", leading: "dict" | "list" = "dict") {
    if (pathspec instanceof EndfPath) {
      this.elements = pathspec.elements;
      this.hasTokens = pathspec.hasTokens;
      this.arrayType = pathspec.arrayType;
      this.leading = pathspec.leading;
      return;
    }
    let spec: readonly unknown[];
    if (typeof pathspec === "number") spec = [String(pathspec)];
    else if (typeof pathspec === "string") spec = pathspec.split("/");
    else if (Array.isArray(pathspec)) spec = pathspec.map((x) => (typeof x === "number" ? String(x) : x));
    else throw new TypeError("expected pathspec to be sequence or string");
    const [els, hasTokens] = standardize(spec);
    if (hasTokens) checkPlacement(els);
    this.elements = Object.freeze(els);
    this.hasTokens = hasTokens;
    this.arrayType = arrayType;
    this.leading = leading;
  }

  static fromElements(els: readonly PathElement[]): EndfPath {
    const p = new EndfPath("");
    (p as any).elements = Object.freeze([...els]);
    (p as any).hasTokens = els.some(isToken);
    return p;
  }

  get length(): number {
    return this.elements.length;
  }

  at(i: number): EndfPath {
    const n = this.elements.length;
    const el = this.elements[i < 0 ? n + i : i];
    if (el === undefined) throw new IndexError("tuple index out of range");
    return EndfPath.fromElements([el]);
  }

  slice(start?: number, end?: number): EndfPath {
    return EndfPath.fromElements(this.elements.slice(start, end));
  }

  /** Concatenate paths. */
  concat(other: PathSpec): EndfPath {
    const o = other instanceof EndfPath ? other : new EndfPath(other);
    const p = EndfPath.fromElements([...this.elements, ...o.elements]);
    if (p.hasTokens) checkPlacement(p.elements);
    p.arrayType = this.arrayType;
    p.leading = this.leading;
    return p;
  }

  equals(other: unknown): boolean {
    return other instanceof EndfPath && pathStr(other.elements) === pathStr(this.elements);
  }

  toString(): string {
    return pathStr(this.elements);
  }

  /** The integer value of a path of length one. */
  toInt(): number {
    if (this.elements.length !== 1) throw new TypeError("Can only convert an EndfPath of length one to `int`");
    return Number(this.elements[0]);
  }

  private enter(root0: unknown): [Material, number | null, number | null, number | null, number | null, PathElement[]] | null {
    const root: any = root0 instanceof EndfObject ? root0.unwrap() : root0;
    const els = this.elements;
    if (this.hasTokens) checkPlacement(els);
    let inList: boolean;
    if (sections.isSectionList(root)) inList = true;
    else if (this.hasTokens) {
      if (!(isPlainObject(root) && Object.keys(root).every((k) => /^-?\d+$/.test(k)))) {
        throw new RangeError(
          `the path '${this}' starts with a section selector, but the object is not a material (a list of sections or a dict {MF: {MT: section}})`,
        );
      }
      inList = false;
    } else return null;
    if (els.length === 0) return null;
    const first = els[0];
    if (first instanceof PositionToken) return [root, null, null, null, first.k, [...els.slice(1)]];
    const second = els.length > 1 ? els[1] : undefined;
    if (typeof first === "number") {
      if (second instanceof OccurrenceToken) return [root, first, second.mt, second.k, null, [...els.slice(2)]];
      if (inList) {
        if (second === undefined) {
          throw new RangeError(
            `the path '${this}' stops at MF=${first}, which addresses no section of a material in the list form; use MF/MT, MF/MT#k or #k`,
          );
        }
        if (typeof second === "number") return [root, first, second, null, null, [...els.slice(2)]];
      }
    }
    if (inList && els.slice(0, 2).includes("*")) {
      throw new RangeError(`the wildcard '*' in the section selector of '${this}' is not supported for a material in the list form`);
    }
    throw new RangeError(
      `the path '${this}' does not address a section of a material in the list form; a path on such a material starts with MF/MT, MF/MT#k or #k`,
    );
  }

  /** Retrieve the value at this path. Throws KeyError/IndexError if missing. */
  get(obj: unknown): any {
    if (this.hasTokens || Array.isArray(obj) || obj instanceof EndfList) {
      const entered = this.enter(obj);
      if (entered !== null) {
        const [material, mf, mt, occurrence, position, rest] = entered;
        let cur: any = sections.getSection(material, mf, mt, { occurrence, position });
        for (const el of rest) cur = getChild(cur, el);
        return cur;
      }
    }
    let cur: any = obj instanceof EndfObject ? obj.unwrap() : obj;
    for (const el of this.elements) cur = getChild(cur, el);
    return cur;
  }

  /** Set the value at this path, creating intermediate containers. */
  set(obj: unknown, value: unknown): void {
    if (value instanceof EndfObject) value = value.unwrap();
    if (this.hasTokens || Array.isArray(obj) || obj instanceof EndfList) {
      const entered = this.enter(obj);
      if (entered !== null) {
        const [material, mf, mt, occurrence, position, rest] = entered;
        if (rest.length === 0) {
          this.setSection(material, mf, mt, occurrence, position, value as Section);
          return;
        }
        const section = sections.getSection(material, mf, mt, { occurrence, position });
        this.setIn(section, rest, value);
        return;
      }
    }
    this.setIn(obj instanceof EndfObject ? obj.unwrap() : obj, this.elements, value);
  }

  private setSection(material: Material, mf: number | null, mt: number | null, occurrence: number | null, position: number | null, section: Section): void {
    if (position !== null) {
      sections.setSection(material, section, null, { position });
      return;
    }
    if (isPlainObject(section)) {
      if (!("MF" in (section as any))) (section as any).MF = mf;
      if (!("MT" in (section as any))) (section as any).MT = mt;
    }
    const l = sections.label(section);
    if (l[0] !== mf || l[1] !== mt) {
      throw new RangeError(`the section has MF=${l[0]}/MT=${l[1]}, but the path '${this}' addresses MF=${mf}/MT=${mt}`);
    }
    sections.setSection(material, section, occurrence);
  }

  private setIn(obj: any, els: readonly PathElement[], value: unknown): void {
    let cur: any = obj;
    let inLeading = true;
    const n = els.length;
    const dictMode = this.arrayType === "dict";
    els.forEach((el, i) => {
      const isInt = typeof el === "number";
      inLeading &&= isInt;
      const key = String(el);
      if (dictMode || (inLeading && this.leading === "dict") || !Array.isArray(cur)) {
        if (i + 1 < n) {
          if (!isMutable(cur[key])) {
            const nextIsInt = typeof els[i + 1] === "number";
            cur[key] = !dictMode && nextIsInt && !(inLeading && this.leading === "dict") ? [] : {};
          }
          cur = cur[key];
        } else cur[key] = value;
      } else {
        if (isInt && (el as number) > cur.length) throw new IndexError("Index out of range");
        if (i + 1 < n) {
          const nextIsInt = typeof els[i + 1] === "number";
          if (isInt) {
            if ((el as number) === cur.length) cur.push(nextIsInt ? [] : {});
            cur = cur[el as number];
          } else {
            if (!isMutable((cur as any)[key])) (cur as any)[key] = nextIsInt ? [] : {};
            cur = (cur as any)[key];
          }
        } else if (isInt) {
          if ((el as number) === cur.length) cur.push(value);
          else cur[el as number] = value;
        } else (cur as any)[key] = value;
      }
    });
  }

  /** Whether the path exists. */
  exists(obj: unknown): boolean {
    try {
      this.get(obj);
      return true;
    } catch (e) {
      if (e instanceof KeyError || e instanceof IndexError || e instanceof TypeError) return false;
      throw e;
    }
  }

  /** Remove the element at this path. */
  remove(obj: unknown): void {
    let els: readonly PathElement[] = this.elements;
    let cur: any = obj instanceof EndfObject ? obj.unwrap() : obj;
    if (this.hasTokens || Array.isArray(obj) || (obj as any) instanceof EndfList) {
      const entered = this.enter(obj);
      if (entered !== null) {
        const [material, mf, mt, occurrence, position, rest] = entered;
        if (rest.length === 0) {
          sections.removeSection(material, mf, mt, { occurrence, position });
          return;
        }
        cur = sections.getSection(material, mf, mt, { occurrence, position });
        els = rest;
      }
    }
    for (const el of els.slice(0, -1)) cur = getChild(cur, el);
    const last = els[els.length - 1]!;
    if (Array.isArray(cur) && typeof last === "number") {
      if (last >= cur.length) throw new IndexError("list assignment index out of range");
      cur.splice(last, 1);
    } else {
      if (!isMutable(cur) || !Object.prototype.hasOwnProperty.call(cur, String(last))) throw new KeyError(String(last));
      delete (cur as any)[String(last)];
    }
  }
}

function getChild(cur: any, el: PathElement): any {
  if (isToken(el)) throw new KeyError(String(el));
  if (Array.isArray(cur)) {
    if (typeof el !== "number") throw new TypeError("list indices must be integers");
    const i = el < 0 ? cur.length + el : el;
    if (i < 0 || i >= cur.length) throw new IndexError("list index out of range");
    return cur[i];
  }
  if (!isMutable(cur)) throw new TypeError(`cannot index ${typeof cur}`);
  const key = String(el);
  if (!Object.prototype.hasOwnProperty.call(cur, key)) throw new KeyError(key);
  return (cur as any)[key];
}

/** Base class of EndfDict and EndfList: path-based access to nested data. */
export abstract class EndfObject {
  protected store: any;
  root: EndfObject;
  path: EndfPath;
  protected readonly arrayType: "dict" | "list";
  protected readonly leading: "dict" | "list";

  protected constructor(obj: any, arrayType: "dict" | "list", leading: "dict" | "list") {
    if (obj instanceof EndfObject) obj = obj.unwrap();
    if (!isMutable(obj)) throw new TypeError("expected `obj` to be an object or array");
    this.store = obj;
    this.root = this;
    this.path = new EndfPath("");
    this.arrayType = arrayType;
    this.leading = leading;
  }

  private toPath(key: PathSpec): EndfPath {
    if (key instanceof EndfPath) return new EndfPath(key, this.arrayType, this.leading);
    if (typeof key === "string" || typeof key === "number") return new EndfPath(key, this.arrayType, this.leading);
    let p = new EndfPath("", this.arrayType, this.leading);
    for (const part of key) p = p.concat(typeof part === "number" ? String(part) : (part as any));
    return p;
  }

  private positional(key: unknown): key is number {
    return typeof key === "number" && this instanceof EndfList && sections.isSectionList(this.store);
  }

  /** Get the value at a path; nested objects and arrays are wrapped. */
  get(key: PathSpec): any {
    let ret: any;
    let p: EndfPath;
    if (this.positional(key)) {
      ret = this.store[key];
      const index = key >= 0 ? key : key + this.store.length;
      p = EndfPath.fromElements([index]);
    } else {
      p = this.toPath(key);
      ret = p.get(this.store);
    }
    if (isPlainObject(ret)) {
      const d = new EndfDict(ret, this.arrayType);
      d.root = this.root;
      d.path = p;
      return d;
    }
    if (Array.isArray(ret)) {
      const l = new EndfList(ret, this.arrayType);
      l.root = this.root;
      l.path = p;
      return l;
    }
    return ret;
  }

  /** Set the value at a path. */
  set(key: PathSpec, value: unknown): void {
    if (value instanceof EndfObject) value = value.unwrap();
    if (this.positional(key)) {
      this.store[key] = value;
      return;
    }
    this.toPath(key).set(this.store, value);
  }

  /** Delete the element at a path. */
  delete(key: PathSpec): void {
    if (this.positional(key)) {
      this.store.splice(key, 1);
      return;
    }
    this.toPath(key).remove(this.store);
  }

  /** Whether a path exists. */
  exists(key: PathSpec): boolean {
    return this.toPath(key).exists(this.store);
  }

  /** Alias of {@link exists}. */
  has(key: PathSpec): boolean {
    return this.exists(key);
  }

  /** The wrapped object (with `recursive`, wrappers stored inside are unwrapped too). */
  unwrap(recursive = false): any {
    if (recursive) this.store = recursiveUnwrap(this.store);
    return this.store;
  }

  equals(other: unknown): boolean {
    return recursiveEqualityCheck(this.store, other instanceof EndfObject ? other.unwrap() : other, new Set());
  }

  get size(): number {
    return Array.isArray(this.store) ? this.store.length : Object.keys(this.store).length;
  }

  toString(): string {
    return JSON.stringify(this.store);
  }
}

function recursiveUnwrap(el: any): any {
  if (el instanceof EndfObject) el = el.unwrap();
  if (Array.isArray(el)) for (let i = 0; i < el.length; i++) el[i] = recursiveUnwrap(el[i]);
  else if (isPlainObject(el)) for (const k of Object.keys(el)) el[k] = recursiveUnwrap(el[k]);
  return el;
}

/** Recursive equality of nested data (cycles raise an IndexError). */
export function recursiveEqualityCheck(a: any, b: any, ids: Set<object>): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    if (ids.has(a)) throw new IndexError("there is a cycle in the nested data structure");
    ids.add(a);
    return a.every((x, i) => recursiveEqualityCheck(x, b[i], ids));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    if (!ka.every((k) => Object.prototype.hasOwnProperty.call(b, k))) return false;
    if (ids.has(a)) throw new IndexError("there is a cycle in the nested data structure");
    ids.add(a);
    return ka.every((k) => recursiveEqualityCheck(a[k], b[k], ids));
  }
  if (typeof a === "object" && a !== null && typeof a.valueOf === "function" && typeof b === "number") return a.valueOf() === b;
  if (typeof b === "object" && b !== null && typeof b.valueOf === "function" && typeof a === "number") return b.valueOf() === a;
  return false;
}

/** Path-based access to a nested object, e.g. `d.get("3/1/xstable/E")`. */
export class EndfDict extends EndfObject {
  constructor(obj: Record<string, any> | null = null, arrayType: "dict" | "list" = "dict") {
    if (obj === null) obj = {};
    else if (!isPlainObject(obj) && !((obj as any) instanceof EndfDict)) throw new TypeError("Expected a dict-like object");
    super(obj, arrayType, "dict");
  }
  keys(): string[] {
    return Object.keys(this.store);
  }
  values(): any[] {
    return Object.values(this.store);
  }
  entries(): [string, any][] {
    return Object.entries(this.store);
  }
  [Symbol.iterator](): Iterator<string> {
    return Object.keys(this.store)[Symbol.iterator]();
  }
}

/** Path-based access to an array (e.g. a material in the list form). */
export class EndfList extends EndfObject {
  constructor(obj: any[] | null = null, arrayType: "dict" | "list" = "list") {
    if (obj === null) obj = [];
    else if (!Array.isArray(obj) && !((obj as any) instanceof EndfList)) throw new TypeError("Expected a list-like object");
    super(obj, arrayType, "list");
  }
  get length(): number {
    return this.store.length;
  }
  insert(idx: number, value: unknown): void {
    if (value instanceof EndfObject) value = value.unwrap();
    this.store.splice(idx, 0, value);
  }
  push(value: unknown): void {
    if (value instanceof EndfObject) value = value.unwrap();
    this.store.push(value);
  }
  [Symbol.iterator](): Iterator<any> {
    return this.store[Symbol.iterator]();
  }
}

/** A handle to a variable in nested ENDF data. */
export class EndfVariable {
  private readonly endfDict: any;
  readonly path: EndfPath;
  private readonly varname: EndfPath;
  private readonly parent: any;

  constructor(endfPath: PathSpec, endfDict: any, value: unknown = undefined) {
    if (endfDict instanceof EndfObject) endfDict = endfDict.unwrap();
    const p = endfPath instanceof EndfPath ? endfPath : new EndfPath(endfPath);
    const els = p.elements;
    const selectorLen = els.length > 0 && els[0] instanceof PositionToken ? 1 : 2;
    if (els.length <= selectorLen && (p.hasTokens || sections.isSectionList(endfDict))) {
      throw new RangeError(
        `EndfVariable needs a field path in a material in the list form or with a section selector, not the section path '${p}'`,
      );
    }
    if (!p.exists(endfDict)) {
      if (value === undefined || value === null) throw new KeyError(`variable \`${p}\` does not exist`);
      p.set(endfDict, value);
    }
    this.endfDict = endfDict;
    this.path = p;
    this.varname = p.at(-1);
    this.parent = p.slice(0, -1).get(endfDict);
  }

  get name(): EndfPath {
    return this.varname;
  }
  get value(): any {
    return this.varname.get(this.parent);
  }
  set value(v: any) {
    this.varname.set(this.parent, v);
  }
  get parentDict(): any {
    return this.parent;
  }
  get data(): any {
    return this.endfDict;
  }
  toString(): string {
    return `EndfVariable('${this.path}', value=${JSON.stringify(this.value)})`;
  }
}
