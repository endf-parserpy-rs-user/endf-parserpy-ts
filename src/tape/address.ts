/** Addresses of materials, sections and fields of a tape (port of endf_parserpy.tape.address). */
import { AmbiguousMaterialError, IndexError, KeyError } from "../errors.js";
import { EndfPath, OccurrenceToken, parseSelectorToken } from "../utils/accessories.js";

/** What a list of materials needs to resolve a material selector. */
export interface MaterialLookup {
  readonly length: number;
  byMat(mat: number): number[];
}

const pyInt = (s: string): number => {
  const t = s.trim();
  if (!/^[+-]?\d+(_\d+)*$/.test(t)) throw new RangeError("invalid literal for int()");
  return parseInt(t.replace(/_/g, ""), 10);
};

/**
 * A path addressing a material (`MAT`, `MAT#k`, `#k`), optionally followed
 * by a section (`MF/MT`, `MF/MT#k`, `#k`) and a field path, e.g.
 * `"125/3/1/xstable/E"`, `"#0/1/451"` or `"9228#1/3/18"`.
 */
export class EndfMaterialPath {
  readonly spec: string;
  kind!: "position" | "mat";
  position: number | null = null;
  matNumber: number | null = null;
  occurrence: number | null = null;
  mf: number | null = null;
  mt: number | null = null;
  sectionOccurrence: number | null = null;
  sectionPosition: number | null = null;
  subpath: EndfPath | null = null;
  depth: "material" | "mf" | "section" | "field";

  constructor(pathspec: string | EndfMaterialPath) {
    if (pathspec instanceof EndfMaterialPath) {
      Object.assign(this, pathspec);
      this.spec = pathspec.spec;
      this.depth = pathspec.depth;
      return;
    }
    this.spec = String(pathspec).trim();
    const parts = this.spec.replace(/^\/+|\/+$/g, "").split("/");
    if (parts.length === 1 && parts[0] === "") throw new RangeError("an EndfMaterialPath must not be empty");
    this.parseMaterial(parts[0]!);
    const rest = parts.slice(1).map((p) => p.trim());
    let nsel: number;
    if (rest.length > 0 && rest[0]!.startsWith("#")) {
      this.sectionPosition = (parseSelectorToken(rest[0]!) as { k: number }).k;
      nsel = 1;
    } else {
      nsel = Math.min(rest.length, 2);
      let mtToken = rest.length >= 2 ? rest[1]! : null;
      if (mtToken !== null && mtToken.includes("#")) {
        const token = parseSelectorToken(mtToken);
        if (!(token instanceof OccurrenceToken)) {
          throw new RangeError(
            `invalid material path '${this.spec}': the section selector '${mtToken}' must be the first element after the material selector`,
          );
        }
        this.sectionOccurrence = token.k;
        mtToken = String(token.mt);
      }
      try {
        this.mf = rest.length >= 1 ? pyInt(rest[0]!) : null;
        this.mt = mtToken !== null ? pyInt(mtToken) : null;
      } catch {
        throw new RangeError(`invalid material path '${this.spec}': MF and MT must be integers`);
      }
    }
    this.subpath = rest.length > nsel ? new EndfPath(rest.slice(nsel).join("/")) : null;
    if (this.subpath !== null && this.subpath.hasTokens) {
      throw new RangeError(`invalid material path '${this.spec}': a section selector can only follow the material selector`);
    }
    if (rest.length === 0) this.depth = "material";
    else if (this.sectionPosition === null && this.mt === null) this.depth = "mf";
    else if (this.subpath === null) this.depth = "section";
    else this.depth = "field";
  }

  private parseMaterial(token: string): void {
    const invalid = (): RangeError =>
      new RangeError(`invalid material selector '${token}'; expected MAT, MAT#k or #k with non-negative integers`);
    try {
      if (token.startsWith("#")) {
        this.kind = "position";
        this.position = pyInt(token.slice(1));
        if (this.position < 0) throw invalid();
      } else if (token.includes("#")) {
        const i = token.indexOf("#");
        this.kind = "mat";
        this.matNumber = pyInt(token.slice(0, i));
        this.occurrence = pyInt(token.slice(i + 1));
        if (this.occurrence < 0) throw invalid();
      } else {
        this.kind = "mat";
        this.matNumber = pyInt(token);
      }
    } catch {
      throw invalid();
    }
  }

  /** The position of the addressed material. */
  resolveMaterial(index: MaterialLookup): number {
    if (this.kind === "position") {
      if (!(this.position! >= 0 && this.position! < index.length)) {
        throw new IndexError(`material position ${this.position} out of range; the tape has ${index.length} materials`);
      }
      return this.position!;
    }
    const positions = index.byMat(this.matNumber!);
    if (positions.length === 0) throw new KeyError(`no material with MAT=${this.matNumber}`);
    if (this.occurrence === null) {
      if (positions.length > 1) {
        throw new AmbiguousMaterialError(
          `MAT=${this.matNumber} matches ${positions.length} materials at positions [${positions.join(", ")}]; use MAT#k to select one`,
        );
      }
      return positions[0]!;
    }
    if (!(this.occurrence >= 0 && this.occurrence < positions.length)) {
      throw new IndexError(`occurrence ${this.occurrence} out of range; MAT=${this.matNumber} matches ${positions.length} materials`);
    }
    return positions[this.occurrence]!;
  }

  equals(other: unknown): boolean {
    return other instanceof EndfMaterialPath && other.spec === this.spec;
  }

  toString(): string {
    return this.spec;
  }
}

/** Parse a section path `MF/MT[/field...]`. */
export function parseSectionPath(spec: string): [number, number, EndfPath | null] {
  const parts = String(spec).trim().replace(/^\/+|\/+$/g, "").split("/");
  if (parts.length < 2 || parts[0] === "") throw new RangeError(`section path '${spec}' must have at least MF/MT, e.g. '1/451'`);
  let mf: number;
  let mt: number;
  try {
    mf = pyInt(parts[0]!);
    mt = pyInt(parts[1]!);
  } catch {
    throw new RangeError(`section path '${spec}': MF and MT must be integers`);
  }
  return [mf, mt, parts.length > 2 ? new EndfPath(parts.slice(2).join("/")) : null];
}

export function parseIndexSpec(spec: string | readonly string[]): [[number, number, EndfPath | null][], boolean] {
  if (typeof spec === "string") return [[parseSectionPath(spec)], false];
  const paths = [...spec];
  if (paths.length === 0) throw new RangeError("buildIndex needs at least one section path");
  return [paths.map(parseSectionPath), true];
}

export function sectionHas(section: unknown, subpath: EndfPath | null): boolean {
  return subpath === null ? true : subpath.exists(section);
}

export function walkSection(section: unknown, subpath: EndfPath | null): any {
  return subpath === null ? section : subpath.get(section);
}
