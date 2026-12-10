/**
 * The summary of the field mismatches tolerated in a parse
 * (`ignoreZeroMismatch`, `ignoreNumberMismatch`, `ignoreVarspecMismatch`).
 */
import { EndfFloat } from "./endfFloat.js";
import { Rational } from "../interpreter/rational.js";
import { floatRepr, intStr } from "../interpreter/pyformat.js";

export type MismatchKind = "zero" | "number" | "varspec";

export const MISMATCH_KINDS: Readonly<Record<MismatchKind, string>> = {
  zero: "ignoreZeroMismatch",
  number: "ignoreNumberMismatch",
  varspec: "ignoreVarspecMismatch",
};

export const FIELD_NAMES = ["C1", "C2", "L1", "L2", "N1", "N2"] as const;
export const BODY_FIELD = "body";
export const MAX_GROUPS = 10;

/** A field mismatch tolerated in a parse. */
export interface ToleratedMismatch {
  mat: number;
  mf: number;
  mt: number;
  /** "C1", ..., "N2" or "body" */
  field: string;
  /** variables of the field (comma separated) or null */
  variable: string | null;
  kind: MismatchKind;
  /** line number in the input (counting from 1) */
  line: number;
  expected: number | number[];
  found: number | number[];
  /** whether `expected`/`found` were integers in the Python sense (for formatting) */
  expectedIsInt?: boolean;
  foundIsInt?: boolean;
}

/** Warning issued once per parse if mismatches were tolerated. */
export class EndfToleratedMismatchWarning extends Error {
  readonly mismatches: readonly ToleratedMismatch[];
  readonly source: string | null;
  constructor(message: string, mismatches: readonly ToleratedMismatch[] = [], source: string | null = null) {
    super(message);
    this.name = "EndfToleratedMismatchWarning";
    this.mismatches = Object.freeze([...mismatches]);
    this.source = source;
  }
}

/** A value of a mismatch as a plain number; returns [value, isInt]. */
export function plainValue(value: unknown, isIntHint: boolean): [number | number[], boolean] {
  if (Array.isArray(value)) return [value.map((v) => plainValue(v, false)[0] as number), false];
  if (value instanceof Rational) return [value.toNumber(), false];
  if (value instanceof EndfFloat) return [value.valueOf(), false];
  if (typeof value === "boolean") return [value ? 1 : 0, true];
  if (typeof value === "number") return [value, isIntHint && Number.isInteger(value)];
  return [Number(value), false];
}

function formatValue(value: number | number[], isInt: boolean): string {
  if (Array.isArray(value)) return "[" + value.map((v) => floatRepr(v)).join(", ") + "]";
  return isInt ? intStr(value) : floatRepr(value);
}

function plural(count: number, word: string, pluralWord?: string): string {
  if (count === 1) return `${count} ${word}`;
  return `${count} ${pluralWord ?? word + "s"}`;
}

type GroupKey = [number, number, number, string, string | null, MismatchKind];

/** Group mismatches by MAT, MF, MT, field, variable and kind (sorted by the line of their example). */
export function groupToleratedMismatches(
  mismatches: readonly ToleratedMismatch[],
): [GroupKey, number, ToleratedMismatch][] {
  const groups = new Map<string, [GroupKey, number, ToleratedMismatch]>();
  for (const m of mismatches) {
    const key: GroupKey = [m.mat, m.mf, m.mt, m.field, m.variable, m.kind];
    const ks = JSON.stringify(key);
    const entry = groups.get(ks);
    if (entry === undefined) groups.set(ks, [key, 1, m]);
    else {
      entry[1] += 1;
      if (m.line < entry[2].line) entry[2] = m;
    }
  }
  const result = [...groups.values()];
  const pyKeyStr = (k: GroupKey): string =>
    `(${k[0]}, ${k[1]}, ${k[2]}, '${k[3]}', ${k[4] === null ? "None" : `'${k[4]}'`}, '${k[5]}')`;
  result.sort((a, b) => a[2].line - b[2].line || (pyKeyStr(a[0]) < pyKeyStr(b[0]) ? -1 : pyKeyStr(a[0]) > pyKeyStr(b[0]) ? 1 : 0));
  return result;
}

export function formatGroup(key: GroupKey, count: number, example: ToleratedMismatch, lineLabel = "line"): string {
  const [mat, mf, mt, field, variable, kind] = key;
  const what = variable === null ? field : `${field} (${variable})`;
  return (
    `MAT ${mat} MF${mf}/MT${mt} ${what}: ${plural(count, kind + " mismatch", kind + " mismatches")}, ` +
    `e.g. ${lineLabel} ${example.line}: expected ${formatValue(example.expected, example.expectedIsInt ?? false)}, ` +
    `found ${formatValue(example.found, example.foundIsInt ?? false)}`
  );
}

export function kindTotals(mismatches: readonly ToleratedMismatch[]): Partial<Record<MismatchKind, number>> {
  const totals: Record<MismatchKind, number> = { zero: 0, number: 0, varspec: 0 };
  for (const m of mismatches) totals[m.kind] += 1;
  const out: Partial<Record<MismatchKind, number>> = {};
  for (const k of Object.keys(MISMATCH_KINDS) as MismatchKind[]) if (totals[k] > 0) out[k] = totals[k];
  return out;
}

/** The text of the summary of tolerated mismatches. */
export function formatToleratedMismatches(
  mismatches: readonly ToleratedMismatch[],
  source: string | null = null,
  maxGroups = MAX_GROUPS,
): string {
  const totals = kindTotals(mismatches);
  const byKind = Object.entries(totals)
    .map(([k, n]) => `${k}: ${n} (${MISMATCH_KINDS[k as MismatchKind]})`)
    .join(", ");
  const groups = groupToleratedMismatches(mismatches);
  const where = source !== null ? ` in ${source}` : "";
  const lines = [
    `${plural(mismatches.length, "field mismatch", "field mismatches")} tolerated${where} ` +
      `(${byKind}), in ${plural(groups.length, "group")}; the values found are not ` +
      "kept, writing the data gives the expected values:",
  ];
  for (const [key, count, example] of groups.slice(0, maxGroups)) lines.push("  " + formatGroup(key, count, example));
  const more = groups.length - maxGroups;
  if (more > 0) lines.push(`  ... and ${plural(more, "more group")}`);
  return lines.join("\n");
}

export type WarningHandler = (warning: EndfToleratedMismatchWarning) => void;

/** Default handler: emit a process warning (Node.js) or console.warn. */
export const defaultWarningHandler: WarningHandler = (w) => {
  const proc = (globalThis as any).process;
  if (proc && typeof proc.emitWarning === "function") proc.emitWarning(w);
  else console.warn(w.message);
};

export function warnToleratedMismatches(
  mismatches: readonly ToleratedMismatch[],
  source: string | null,
  handler: WarningHandler | null,
): void {
  if (mismatches.length === 0 || handler === null) return;
  handler(new EndfToleratedMismatchWarning(formatToleratedMismatches(mismatches, source), mismatches, source));
}
