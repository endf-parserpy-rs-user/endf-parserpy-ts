import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import {
  EndfFloat,
  EndfParser,
  EndfParserFactory,
  EndfParserPy,
  EndfToleratedMismatchWarning,
  InvalidIntegerError,
  isListForm,
  listParsedSections,
  listUnparsedSections,
  readLines,
  VariableNotFoundError,
  type ToleratedMismatch,
} from "../../src/index.js";
import { decodePy, diffData, ENDF_FIXTURES, fixture, readJson } from "../helpers.js";

const FILES = ["n-001_H_002.endf", "dec-001_H_003.endf", "atom-001_H_000.endf"];
const tmp = mkdtempSync(join(tmpdir(), "endf-parserpy-ts-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

function quietParser(opts = {}): EndfParser {
  return new EndfParser({ onWarning: null, ...opts });
}

describe("parse and write like endf-parserpy", () => {
  for (const name of FILES) {
    test(name, () => {
      const expected = readJson(fixture("expected", name + ".json"));
      const p = quietParser();
      const d = p.parsefile(join(ENDF_FIXTURES, name));
      assert.deepEqual(diffData(d, decodePy(expected.parsed)), []);
      assert.deepEqual(p.write(d), expected.written);
    });
  }
});

describe("EndfParser", () => {
  const H2 = join(ENDF_FIXTURES, "n-001_H_002.endf");
  const H3 = join(ENDF_FIXTURES, "dec-001_H_003.endf");

  test("parse accepts a string and an array of lines", () => {
    const p = quietParser();
    const text = readFileSync(H3, "latin1");
    const a = p.parse(text);
    const b = p.parse(readLines(text));
    const c = p.parse(text.split("\n"));
    assert.deepEqual(a, b);
    assert.deepEqual(a, c);
    assert.equal((a as any)[8][457].AWR, 2.99014);
  });

  test("aliases", () => {
    assert.equal(EndfParserPy, EndfParser);
    assert.ok(EndfParserFactory.create() instanceof EndfParser);
    assert.throws(() => EndfParserFactory.create({ select: "cpp" }));
  });

  test("exclude and include", () => {
    const p = quietParser();
    let d: any = p.parsefile(H2, { exclude: [3] });
    assert.ok(Array.isArray(d[3][1]));
    assert.ok(!Array.isArray(d[4][2]));
    d = p.parsefile(H2, { include: [[3, 1], 4] });
    assert.ok(!Array.isArray(d[3][1]));
    assert.ok(Array.isArray(d[3][2]));
    assert.ok(!Array.isArray(d[4][2]));
    assert.deepEqual(listUnparsedSections(d).slice(0, 3), [
      [0, 0],
      [1, 451],
      [2, 151],
    ]);
    assert.ok(listParsedSections(d).some(([mf, mt]) => mf === 3 && mt === 1));
    // unparsed sections are written verbatim (here also the TPID, as in endf-parserpy)
    const written = p.write(d);
    assert.equal(written[0], " ENDF/B-VIII.1                                                         0  0    0");
    assert.deepEqual(written.slice(1), p.write(p.parsefile(H2)).slice(1));
    assert.throws(() => p.parse([], { exclude: [["x", 1]] as any }), TypeError);
  });

  test("array types", () => {
    const syn = readJson(fixture("expected", "synthetic.json"));
    const recipe = "\n[MAT,1,1/ 0.0, 0.0, 0, 0, N, 0] HEAD\nfor i=1 to N:\n  [MAT,1,1/ 0.0, 0.0, 0, 0, M[i], 0/ {X[i,j]}{j=1 to M[i]} ] LIST\nendfor\nSEND\n";
    for (const arrayType of ["dict", "list", "list_slow"] as const) {
      const p = quietParser({ recipes: { 1: { 1: recipe } }, arrayType, ignoreMissingTpid: true });
      const d: any = p.parse(syn.lines);
      assert.deepEqual(JSON.parse(JSON.stringify(d[1][1])), syn[arrayType], arrayType);
      assert.deepEqual(p.write(d), syn[arrayType + "_written"], arrayType);
    }
    assert.throws(() => new EndfParser({ arrayType: "numpy" as any }), RangeError);
  });

  test("list form of materials", () => {
    const p = quietParser({ materialForm: "list" });
    const d = p.parsefile(H3);
    assert.ok(isListForm(d));
    assert.deepEqual(p.write(d), quietParser().write(quietParser().parsefile(H3)));
  });

  test("nofail keeps failing sections as lines", () => {
    const lines = readFileSync(H3, "latin1").split("\n");
    lines[3] = lines[3]!.slice(0, 22) + "xxxxxxxxxxx" + lines[3]!.slice(33);
    const p = quietParser();
    const d: any = p.parse(lines, { nofail: true });
    assert.ok(Array.isArray(d[1][451]));
    assert.ok(!Array.isArray(d[8][457]));
  });

  test("error messages like endf-parserpy", () => {
    const syn = readJson(fixture("expected", "synthetic.json"));
    const lines = readFileSync(H3, "latin1").split("\n");
    lines[3] = lines[3]!.slice(0, 22) + "xxxxxxxxxxx" + lines[3]!.slice(33);
    const p = quietParser();
    assert.throws(
      () => p.parse(lines),
      (e: unknown) => e instanceof InvalidIntegerError && e.message === syn.error,
    );
    const d: any = p.parse(readFileSync(H3, "latin1"));
    delete d[8][457].AWR;
    assert.throws(
      () => p.write(d),
      (e: unknown) => e instanceof VariableNotFoundError && e.message === syn.write_error,
    );
  });

  test("missing TPID", () => {
    const p = quietParser();
    const d: any = p.parsefile(H3);
    delete d[0];
    assert.throws(() => p.write(d), /no tape identification \(TPID\) record written/);
    assert.ok(quietParser({ ignoreMissingTpid: true }).write(d).length > 0);
  });

  test("writefile refuses to overwrite", () => {
    const p = quietParser();
    const d = p.parsefile(H3);
    const out = join(tmp, "out.endf");
    p.writefile(out, d);
    assert.ok(existsSync(out));
    assert.throws(() => p.writefile(out, d), (e: Error) => e.name === "FileExistsError");
    p.writefile(out, d, { overwrite: true });
    assert.deepEqual(readFileSync(out, "latin1").split("\n"), p.write(d));
  });

  test("preserveValueStrings keeps the original number strings", () => {
    const p = quietParser({ preserveValueStrings: true });
    const d: any = p.parsefile(H2);
    assert.ok(d[3][1].AWR instanceof EndfFloat);
    const original = readFileSync(H2, "latin1").split("\n").filter((l) => l !== "");
    const written = p.write(d);
    assert.equal(written.length, original.length);
    assert.deepEqual(written.slice(1, 20).map((l) => l.slice(0, 22)), original.slice(1, 20).map((l) => l.slice(0, 22)));
  });

  test("tolerated mismatches are collected and reported once per parse", () => {
    const lines = readFileSync(H3, "latin1").split("\n");
    // a non-zero value in a field given as 0 in the recipe of MF1/MT451 (field L2 of the third record)
    lines[3] = lines[3]!.slice(0, 33) + "          7" + lines[3]!.slice(44);
    const warnings: EndfToleratedMismatchWarning[] = [];
    const p = new EndfParser({ onWarning: (w) => warnings.push(w) });
    const [, mismatches] = p.parseAndCollect(lines);
    assert.equal(mismatches.length, 1);
    const m: ToleratedMismatch = mismatches[0]!;
    assert.equal(m.kind, "zero");
    assert.equal(m.line, 4);
    assert.equal(warnings.length, 0);
    p.parse(lines);
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0] instanceof EndfToleratedMismatchWarning);
    assert.throws(() => new EndfParser({ ignoreZeroMismatch: false, onWarning: null }).parse(lines));
  });

  test("explain gives the descriptions of the recipe comments", () => {
    const p = quietParser();
    p.parsefile(H2);
    const text = p.explain("3/1/AWR", false);
    assert.equal(typeof text, "string");
    assert.equal(p.explain("3/1/NO_SUCH_VARIABLE", false), null);
  });

  test("parsingFuns", () => {
    const p = quietParser({ parsingFuns: { 8: { 457: (text: string) => ({ nlines: text.split("\n").length }) } } });
    const d: any = p.parsefile(H3);
    assert.equal(d[8][457].MT, 457);
    assert.ok(d[8][457].nlines > 3);
  });

  test("CRLF line endings and blank lines", () => {
    const text = readFileSync(H3, "latin1");
    const p = quietParser();
    assert.deepEqual(p.parse(text.replace(/\n/g, "\r\n")), p.parse(text));
    const lines = text.split("\n");
    lines.splice(5, 0, "");
    assert.throws(() => p.parse(lines));
    assert.deepEqual(quietParser({ ignoreBlankLines: true }).parse(lines), p.parse(text));
    writeFileSync(join(tmp, "crlf.endf"), text.replace(/\n/g, "\r\n"), "latin1");
    assert.deepEqual(p.parsefile(join(tmp, "crlf.endf")), p.parse(text));
  });
});
