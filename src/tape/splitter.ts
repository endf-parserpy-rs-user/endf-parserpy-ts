/** Splitting of a tape into materials (port of endf_parserpy.tape.splitter). */
import { TapeStructureError } from "../errors.js";
import { controlNumbers, TEND_LINE } from "./records.js";

const isBlank = (line: string): boolean => line.replace(/[\s\x1c-\x1f\x85]/g, "") === "";
const rstripNewline = (raw: string): string => raw.replace(/[\r\n]+$/, "");

/**
 * Split the lines of a tape into materials; each material is returned as a
 * tape of its own (TPID, its records, TEND).
 */
export function* splitMaterials(lines: Iterable<string>, keepBlankLines = false): Generator<string[]> {
  for (const [chunk] of splitMaterialsWithLines(lines, keepBlankLines)) yield chunk;
}

/** As {@link splitMaterials}, with the line numbers (from 1) of the lines of each material. */
export function* splitMaterialsWithLines(lines: Iterable<string>, keepBlankLines = false): Generator<[string[], number[]]> {
  const it = lines[Symbol.iterator]();
  let number = 0;
  const next = (): string | null => {
    const r = it.next();
    if (r.done) return null;
    number += 1;
    return r.value;
  };
  let tpid: string | null = null;
  const leading: string[] = [];
  for (let raw = next(); raw !== null; raw = next()) {
    const line = rstripNewline(raw);
    if (isBlank(line)) {
      leading.push(line);
      continue;
    }
    tpid = line;
    break;
  }
  if (tpid === null) throw new TapeStructureError("the tape does not contain any records");
  {
    const [mat, mf, mt] = controlNumbers(tpid);
    if (mat < 0 || mf !== 0 || mt !== 0) {
      throw new TapeStructureError(
        `the tape does not begin with a tape head (TPID) record (found MAT=${mat}, MF=${mf}, MT=${mt}); a multi-material tape must start with a TPID record`,
      );
    }
  }
  let head = keepBlankLines ? [...leading, tpid] : [tpid];
  let current: string[] = [];
  let numbers: number[] = [];
  let records = 0;
  let done: [string[], number[]] | null = null;
  for (let raw = next(); raw !== null; raw = next()) {
    const line = rstripNewline(raw);
    if (isBlank(line)) {
      if (!keepBlankLines) continue;
      if (done !== null) {
        done[0].push(line);
        done[1].push(number);
      } else {
        current.push(line);
        numbers.push(number);
      }
      continue;
    }
    if (done !== null) {
      yield [[...head, ...done[0], TEND_LINE], done[1]];
      head = [tpid];
      done = null;
    }
    const [mat, mf, mt] = controlNumbers(line);
    if (mat === -1) break;
    current.push(line);
    numbers.push(number);
    records += 1;
    if (mat === 0 && mf === 0 && mt === 0) {
      if (records > 1) {
        if (keepBlankLines) done = [current, numbers];
        else {
          yield [[...head, ...current, TEND_LINE], numbers];
          head = [tpid];
        }
      } else if (keepBlankLines && current.length > 1) {
        done = [current, numbers];
      }
      current = [];
      numbers = [];
      records = 0;
    }
  }
  if (done !== null) yield [[...head, ...done[0], TEND_LINE], done[1]];
  if (records) {
    throw new TapeStructureError("the tape ends in the middle of a material; the final MEND or TEND record is missing");
  }
  if (keepBlankLines && current.length > 0) yield [[...head, ...current, TEND_LINE], numbers];
}
