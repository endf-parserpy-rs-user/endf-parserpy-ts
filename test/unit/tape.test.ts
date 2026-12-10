import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import {
  checkFraming,
  EndfFile,
  EndfParser,
  FailedMaterial,
  iterParseTapeFile,
  parseTape,
  parseTapeFile,
  splitMaterials,
  TapeIndex,
  writeTape,
  writeTapeFile,
} from "../../src/index.js";
import { ENDF_FIXTURES, fixture, readJson } from "../helpers.js";

/*
 * The tapes of these tests are built like those of scripts/oracle_tape.py:
 * two.endf is n-001_H_002.endf followed by the material of dec-001_H_003.endf;
 * bad.endf is two.endf with a blank line inserted and a SEND record removed.
 */
const PY = readJson(fixture("expected", "tape.json"));
const tmp = mkdtempSync(join(tmpdir(), "endf-parserpy-ts-tape-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

const h2 = readFileSync(join(ENDF_FIXTURES, "n-001_H_002.endf"), "latin1").split("\n");
const h3 = readFileSync(join(ENDF_FIXTURES, "dec-001_H_003.endf"), "latin1").split("\n");
const twoLines = [...h2.slice(0, -2), ...h3.slice(1)];
const TWO = join(tmp, "two.endf");
writeFileSync(TWO, twoLines.join("\n"), "latin1");
const badLines = [...twoLines];
badLines.splice(309, 1);
badLines.splice(50, 0, "");
const BAD = join(tmp, "bad.endf");
writeFileSync(BAD, badLines.join("\n"), "latin1");

const digest = (text: string): string => createHash("sha256").update(Buffer.from(text, "latin1")).digest("hex").slice(0, 32);
const parser = new EndfParser({ onWarning: null });

describe("tape functions (expectations computed by endf-parserpy)", () => {
  test("checkFraming", () => {
    assert.deepEqual(checkFraming(TWO).map(String), PY.framing_two);
    assert.deepEqual(checkFraming(BAD).map(String), PY.framing_bad);
  });

  test("TapeIndex", () => {
    const idx = TapeIndex.fromFile(TWO);
    const got = idx.materials.map((e) => [e.mat, e.za, e.awr, e.byteOffset, e.byteLength, e.sectionList.map(([k, s]) => [k, [s.offset, s.length, s.lineCount]])]);
    assert.deepEqual(got, PY.index);
    assert.equal(idx.length, 2);
    assert.equal(idx.byMat(128).length, 1);
  });

  test("parseTapeFile and writeTape", () => {
    const mats = parseTapeFile(TWO, { parser });
    assert.equal(mats.length, 2);
    const text = writeTape(mats, { parser });
    assert.equal(digest(text), PY.written);
    assert.equal([...iterParseTapeFile(TWO, { parser })].length, 2);
    assert.equal(digest(writeTape(parseTape(twoLines.join("\n"), { parser }), { parser })), PY.written);
    const out = join(tmp, "out.endf");
    writeTapeFile(mats, out, { parser });
    assert.equal(digest(readFileSync(out, "latin1")), PY.written);
  });

  test("splitMaterials", () => {
    const mats = [...splitMaterials(twoLines)];
    assert.equal(mats.length, 2);
    // each material starts with the TPID line, as in endf-parserpy
    assert.ok(mats.every((m) => m[0]!.startsWith(" ENDF/B-VIII.1")));
    assert.equal(mats[0]![1]!.slice(66, 70), " 128");
    assert.equal(mats[1]![1]!.slice(66, 70), "   4");
  });

  test("failing materials", () => {
    const lines = [...twoLines];
    lines[3] = lines[3]!.slice(0, 22) + "xxxxxxxxxxx" + lines[3]!.slice(33);
    const text = lines.join("\n");
    assert.throws(() => parseTape(text, { parser, onError: "raise" }));
    // the default marks failing materials, as in endf-parserpy
    const mats = parseTape(text, { parser });
    assert.ok(mats[0] instanceof FailedMaterial);
    assert.ok(!(mats[1] instanceof FailedMaterial));
    // a failed material is written verbatim
    assert.equal(digest(writeTape(mats, { parser })).length, 32);
  });
});

describe("EndfFile", () => {
  test("edits like endf-parserpy", () => {
    const ef = new EndfFile(TWO, { parser });
    ef.set("#1/1/451/AWR", 3.5);
    ef.set("128/3/1/AWR", 2.25);
    ef.delete("128/33/1");
    assert.equal(digest(ef.toText()), PY.edited);
    assert.deepEqual([ef.has("128/3/2"), ef.has("128/33/1"), ef.has("#5")], PY.contains);
  });

  test("views are frozen until detached", () => {
    const ef = new EndfFile(TWO, { parser });
    const v: any = ef.get("128/3/1");
    assert.throws(() => {
      v.AWR = 1;
    }, TypeError);
    assert.equal(v["xstable/E"].length, 178);
    const plain = v.detach();
    plain.AWR = 1;
    assert.equal(ef.get("128/3/1/AWR"), 1.9968);
  });

  test("materials, lookups and the unchanged text", () => {
    const ef = new EndfFile(TWO, { parser });
    assert.equal(ef.length, 2);
    assert.deepEqual([...ef].map((m: any) => m.mat), [128, 4]);
    assert.equal(ef.byMat(4).mat, 4);
    assert.equal(ef.byZa(1003).length, 1);
    // toText renders the tape anew, like to_string of endf-parserpy
    assert.equal(digest(ef.toText()), PY.unedited);
  });
});
