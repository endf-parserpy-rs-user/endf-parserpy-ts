/** Control numbers and end records of tape lines (port of endf_parserpy.tape.records). */

export const MAT_COLS: [number, number] = [66, 70];
export const MF_COLS: [number, number] = [70, 72];
export const MT_COLS: [number, number] = [72, 75];
export const CTRL_COLS: [number, number] = [66, 75];

const PY_INT_RE = /^[\s\x1c-\x1f\x85]*([+-]?\d+(?:_\d+)*)[\s\x1c-\x1f\x85]*$/;

/** The integer of a control field as Python's `int()` reads it, 0 if invalid. */
export function controlInt(field: string): number {
  const m = PY_INT_RE.exec(field);
  if (m === null) return 0;
  return parseInt(m[1]!.replace(/_/g, ""), 10);
}

/** MAT, MF and MT of a line (0 for invalid fields). */
export function controlNumbers(line: string): [number, number, number] {
  return [
    controlInt(line.slice(MAT_COLS[0], MAT_COLS[1])),
    controlInt(line.slice(MF_COLS[0], MF_COLS[1])),
    controlInt(line.slice(MT_COLS[0], MT_COLS[1])),
  ];
}

/** A line with blank fields and the given control numbers. */
export function controlLine(mat: number, mf: number, mt: number): string {
  return " ".repeat(66) + String(mat).padStart(4) + String(mf).padStart(2) + String(mt).padStart(3);
}

export const TEND_LINE = controlLine(-1, 0, 0);
export const DEFAULT_TPID_LINE = controlLine(1, 0, 0);

/** Remove a trailing SEND record from the lines of a section. */
export function stripSend(lines: readonly string[]): string[] {
  if (lines.length > 0) {
    const [, mf, mt] = controlNumbers(lines[lines.length - 1]!);
    if (mf > 0 && mt === 0) return lines.slice(0, -1);
  }
  return [...lines];
}

/** Split off a leading TPID record. */
export function stripLeadingTpid(lines: string[]): [string[], string | null] {
  if (lines.length > 0) {
    const [, mf, mt] = controlNumbers(lines[0]!);
    if (mf === 0 && mt === 0) return [lines.slice(1), lines[0]!];
  }
  return [lines, null];
}

/** Split off a trailing TEND record. */
export function stripTrailingTend(lines: string[]): [string[], string | null] {
  if (lines.length > 0) {
    const [mat] = controlNumbers(lines[lines.length - 1]!);
    if (mat === -1) return [lines.slice(0, -1), lines[lines.length - 1]!];
  }
  return [lines, null];
}

/** Split text into lines like Python's `str.splitlines()`. */
export function splitlines(text: string): string[] {
  const parts = text.split(/\r\n|[\n\r\x0b\x0c\x1c\x1d\x1e\x85\u2028\u2029]/);
  if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  return parts;
}
