/** Maintenance of the MF1/MT451 section (port of endf_parserpy.utils.endf6_plumbing). */
import type { ReadOpts } from "../interpreter/fortran.js";
import { splitSections } from "../interpreter/records.js";
import type { EndfParser } from "../parser.js";
import { splitlines } from "../tape/records.js";

type Dict = Record<string, any>;

const LIBRARIES: Record<string, [number, number, number]> = {
  "ENDF/B-VII.0": [0, 7, 0],
  "ENDF/B-VII.1": [0, 7, 1],
  "ENDF/B-VIII.0": [0, 8, 0],
  "FENDL-3.2": [33, 3, 2],
};

/** Set NLIB, NVER, LREL and the library name in the description of MF1/MT451. */
export function setLibrary(endfDic: Dict, libtype: string): void {
  const mt451 = endfDic[1][451];
  const lib = LIBRARIES[libtype];
  if (lib === undefined) throw new TypeError("Unknown library type");
  [mt451.NLIB, mt451.NVER, mt451.LREL] = lib;
  if (!("DESCRIPTION" in mt451)) throw new RangeError("No description in MF1/MT451 found");
  const descr = mt451.DESCRIPTION;
  if (!(3 in descr)) {
    const e = new Error("No third line found in description");
    e.name = "IndexError";
    throw e;
  }
  if (!/^---- *[A-Z][^ ]+/.test(descr[3])) throw new RangeError("Signature of line three is wrong");
  descr[3] = ("----" + libtype).padEnd(22) + descr[3].slice(22);
}


/** The description (the TEXT records of MF1/MT451) as one string. */
export function getDescription(endfDic: Dict): string {
  const d = endfDic[1][451].DESCRIPTION;
  return Object.keys(d)
    .map(Number)
    .sort((a, b) => a - b)
    .map((k) => d[k])
    .join("\n");
}

/** Replace the description of MF1/MT451 (lines of at most 66 characters); updates NWD. */
export function setDescription(endfDic: Dict, text: string): void {
  const lines = splitlines(text);
  lines.forEach((line, i) => {
    if (line.length > 66) {
      throw new RangeError(
        `line ${i + 1} of the description has ${line.length} characters, but a line of the description (a TEXT record) can have at most 66 characters`,
      );
    }
  });
  endfDic[1][451].NWD = lines.length + 5;
  const descr: Dict = {};
  lines.forEach((line, i) => {
    descr[i + 1] = line.padEnd(66);
  });
  endfDic[1][451].DESCRIPTION = descr;
}

/** Insert text into the description after line `afterLine` (0: at the beginning). */
export function insertDescription(endfDic: Dict, text: string, afterLine = 0): void {
  const lines = splitlines(getDescription(endfDic));
  let newlines = [...lines.slice(0, afterLine), ...splitlines(text)];
  if (afterLine < lines.length) newlines = newlines.concat(lines.slice(afterLine));
  setDescription(endfDic, newlines.join("\n"));
}

/**
 * Update the directory of MF1/MT451 (MFx, MTx, NCx, MOD, NXC) to the
 * sections of the material, from the lines written by `parser` or given as `lines`.
 */
export function updateDirectory(
  endfDic: Dict,
  opts: { parser?: EndfParser | null; lines?: readonly string[] | null; readOpts?: ReadOpts | null } = {},
): void {
  let lines = opts.lines ?? null;
  let activeReadOpts: ReadOpts = {};
  if (!lines || lines.length === 0) {
    if (!opts.parser) throw new TypeError("provide either `parser` or `lines` argument");
    lines = opts.parser.write(endfDic);
    activeReadOpts = { ...opts.parser.readOpts };
  }
  activeReadOpts = { ...activeReadOpts, ...(opts.readOpts ?? {}), ignoreMissingTpid: true };
  const mfdic = splitSections(lines, activeReadOpts);
  const countdic = new Map<number, Map<number, number>>();
  let numsecs = 0;
  for (const mf of Object.keys(mfdic).map(Number)) {
    if (mf === 0) continue;
    if (!countdic.has(mf)) countdic.set(mf, new Map());
    for (const mt of Object.keys(mfdic[mf]!).map(Number)) {
      if (mt === 0) continue;
      numsecs += 1;
      countdic.get(mf)!.set(mt, mfdic[mf]![mt]!.length);
    }
  }
  const mt451 = endfDic[1][451];
  countdic.get(1)!.set(451, 4 + mt451.NWD + numsecs);
  const moddic = new Map<string, number>();
  if ("MFx" in mt451) {
    for (const i of Object.keys(mt451.MFx)) moddic.set(`${mt451.MFx[i]},${mt451.MTx[i]}`, mt451.MOD[i]);
  }
  const MFx: Dict = {};
  const MTx: Dict = {};
  const NCx: Dict = {};
  const MOD: Dict = {};
  let i = 0;
  for (const [mf, mfsec] of countdic) {
    for (const [mt, count] of mfsec) {
      i += 1;
      MFx[i] = mf;
      MTx[i] = mt;
      NCx[i] = count;
      MOD[i] = moddic.get(`${mf},${mt}`) ?? 0;
    }
  }
  Object.assign(mt451, { MFx, MTx, NCx, MOD, NXC: numsecs });
}
