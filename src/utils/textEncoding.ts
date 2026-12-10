/**
 * Mapping between the bytes of ENDF-6 files and JS strings.
 *
 * Every byte of a file is mapped to the character with the same code
 * (Latin-1), so only characters U+0000..U+00FF can be read or written.
 */
import { InvalidCharacterError } from "../errors.js";

export const ENDF_ENCODING = "latin1";

const NON_LATIN1 = /[^\x00-\xff]/u;
const NON_PRINTABLE_ASCII = /[^\x20-\x7e]/u;
const NON_PRINTABLE_ASCII_G = /[^\x20-\x7e]/gu;
const LEADING_INT = /^[ \t\n\v\f\r]*([+-]?[0-9]+)/;

const ESCAPES: Record<string, string> = { "\t": "\\t", "\r": "\\r", "\n": "\\n" };

function hex(n: number, width: number): string {
  return n.toString(16).padStart(width, "0");
}

function escapeChar(char: string): string {
  const e = ESCAPES[char];
  if (e !== undefined) return e;
  const code = char.codePointAt(0)!;
  if (code <= 0xff) return `\\x${hex(code, 2)}`;
  if (code <= 0xffff) return `\\u${hex(code, 4)}`;
  return `\\U${hex(code, 8)}`;
}

/** Describe a character by its code point. */
export function describeChar(char: string): string {
  const code = char.codePointAt(0)!;
  return `U+${hex(code, 4).toUpperCase()}`;
}

/** Make characters outside printable ASCII visible in a message. */
export function escapeText(text: string): string {
  if (!NON_PRINTABLE_ASCII.test(text)) return text;
  return text.replace(NON_PRINTABLE_ASCII_G, (m) => escapeChar(m));
}

/** Return a line without its line ending (LF, CRLF or CR). */
export function lineContent(line: string): string {
  if (line.endsWith("\n")) line = line.slice(0, -1);
  if (line.endsWith("\r")) line = line.slice(0, -1);
  return line;
}

/** A hint for an error message if a line is longer than 80 columns. */
export function longLineHint(line: string, lineno?: number): string {
  const length = lineContent(line).length;
  if (length <= 80) return "";
  const what = lineno === undefined ? "the line" : `line ${lineno}`;
  return (
    `\nHint: ${what} is longer than 80 columns (${length} columns; ` +
    "non-ASCII multi-byte characters or text beyond column 80?)"
  );
}

export function describeByte(code: number): string {
  let what: string;
  if (code === 0x09) what = "TAB";
  else if (code === 0x0d) what = "carriage return";
  else if (code < 0x20 || code === 0x7f) what = "control character";
  else if (code >= 0x80 && code <= 0x9f) what = "likely a Windows-1252 character";
  else what = "non-ASCII, e.g. Latin-1 or part of a UTF-8 multi-byte character";
  return `byte 0x${hex(code, 2)} (${what})`;
}

function lenientInt(text: string): number {
  const m = LEADING_INT.exec(text);
  return m ? parseInt(m[1]!, 10) : 0;
}

export function raiseNonAsciiLineError(
  lineno: number,
  column: number,
  mat: number,
  mf: number,
  mt: number,
  code: number,
): never {
  throw new InvalidCharacterError(
    `line ${lineno}, column ${column} (MAT/MF/MT ${mat}/${mf}/${mt}) ` +
      `contains ${describeByte(code)}, which is not a printable ASCII ` +
      "character (codes 32 to 126) as required by the ENDF-6 format; " +
      "use the option accept_non_ascii=True to accept it",
  );
}

/** Raise an error if a line has a character outside printable ASCII. */
export function checkLineAscii(line: string, lineno: number, width = 11): void {
  const content = lineContent(line);
  const m = NON_PRINTABLE_ASCII.exec(content);
  if (m === null) return;
  const ofs = 6 * width;
  const mat = lenientInt(content.slice(ofs, ofs + 4));
  const mf = lenientInt(content.slice(ofs + 4, ofs + 6));
  const mt = lenientInt(content.slice(ofs + 6, ofs + 9));
  raiseNonAsciiLineError(lineno, m.index + 1, mat, mf, mt, m[0].charCodeAt(0));
}

function raiseInputError(text: string, lineno: number, column: number): never {
  const char = String.fromCodePoint(text.codePointAt(column - 1)!);
  throw new InvalidCharacterError(
    `line ${lineno}, column ${column} of the input contains the character ` +
      `${describeChar(char)}, which does not correspond to a byte of an ` +
      "ENDF-6 file: the parsers map each byte to the character with the " +
      "same code (Latin-1), so only characters up to U+00FF can occur " +
      "(read the file with parsefile or decode it with the Latin-1 encoding)",
  );
}

/** Check that the strings to be parsed only contain characters up to U+00FF. */
export function checkInput(lines: string | readonly string[]): void {
  if (typeof lines === "string") {
    const m = NON_LATIN1.exec(lines);
    if (m === null) return;
    const before = lines.slice(0, m.index);
    const lineno = before.split("\n").length;
    const column = m.index - (before.lastIndexOf("\n") + 1) + 1;
    const lineStart = before.lastIndexOf("\n") + 1;
    raiseInputError(lines.slice(lineStart), lineno, column);
  }
  for (let i = 0; i < lines.length; i++) {
    const m = NON_LATIN1.exec(lines[i]!);
    if (m !== null) raiseInputError(lines[i]!, i + 1, m.index + 1);
  }
}

/** Check that a string can be written to an ENDF-6 file. */
export function checkTextValue(value: string, what: string, acceptNonAscii = true): void {
  let m = NON_LATIN1.exec(value);
  if (m !== null) {
    throw new InvalidCharacterError(
      `${what} contains the character ${describeChar(m[0])} ` +
        `at position ${m.index + 1}, which cannot be written to an ` +
        "ENDF-6 file: each character must correspond to one byte, i.e. " +
        "be in the range U+0000 to U+00FF (Latin-1)",
    );
  }
  if (acceptNonAscii) return;
  m = NON_PRINTABLE_ASCII.exec(value);
  if (m !== null) {
    const char = m[0];
    throw new InvalidCharacterError(
      `${what} contains the character ${escapeChar(char)} ` +
        `(${describeChar(char)}) at position ${m.index + 1}, which is ` +
        "not a printable ASCII character (codes 32 to 126) as required " +
        "by the ENDF-6 format; use the option accept_non_ascii=True to " +
        "write it",
    );
  }
}

export function verbatimLineName(lineno: number, mf: number, mt: number): string {
  return `line ${lineno} of the section MF=${mf}/MT=${mt} given as a list of strings`;
}

/** Check a line of a section given as a list of strings before writing. */
export function checkVerbatimLine(
  line: string,
  lineno: number,
  mf: number,
  mt: number,
  acceptNonAscii = true,
): void {
  const what = verbatimLineName(lineno, mf, mt);
  checkTextValue(line, what);
  if (!acceptNonAscii) checkTextValue(lineContent(line).slice(0, 75), what, false);
}
