import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  compareObjects,
  EndfDict,
  EndfParser,
  EndfPath,
  getDescription,
  getEndfValues,
  getSection,
  insertDescription,
  insertSection,
  iterSections,
  locate,
  locateSection,
  removeSection,
  setDescription,
  setLibrary,
  updateDirectory,
} from "../../src/index.js";
import { decodePy, diffData, ENDF_FIXTURES, fixture, readJson } from "../helpers.js";

const PY = decodePy(readJson(fixture("expected", "utils.json")));
const H2 = join(ENDF_FIXTURES, "n-001_H_002.endf");
const H3 = join(ENDF_FIXTURES, "dec-001_H_003.endf");
const parser = new EndfParser({ onWarning: null });

describe("ENDF-6 plumbing (expectations computed by endf-parserpy)", () => {
  test("updateDirectory and descriptions", () => {
    const d: any = parser.parsefile(H2);
    delete d[33];
    d[1][451].NXC = 0;
    updateDirectory(d, { parser });
    const mt451 = d[1][451];
    assert.deepEqual(diffData({ NXC: mt451.NXC, MFx: mt451.MFx, MTx: mt451.MTx, NCx: mt451.NCx, MOD: mt451.MOD }, PY.directory), []);
    assert.equal(getDescription(d), PY.description);
    setDescription(d, "line one\nline two");
    assert.equal(mt451.NWD, PY.set_description_NWD);
    insertDescription(d, "inserted", 1);
    assert.equal(getDescription(d), PY.insert_description);
  });

  test("setLibrary", () => {
    const d: any = parser.parsefile(H2);
    assert.throws(() => setLibrary(d, "FENDL-3.2"), (e: Error) => e.message === PY.set_library_error);
    assert.throws(() => setLibrary(d, "ENDF/B-IX"), (e: Error) => e instanceof TypeError && e.message === PY.set_library_type_error);
    assert.deepEqual(parser.write(d).slice(0, 20), PY.written_after_edit);
  });
});

describe("user tools", () => {
  test("locate and getEndfValues", () => {
    const d: any = parser.parsefile(H2);
    const awr = locate(d, "AWR");
    assert.deepEqual(diffData(awr, PY.locate_AWR), []);
    assert.deepEqual(diffData(locate(d, "E").slice(0, 10), PY.locate_E), []);
    assert.deepEqual(getEndfValues(d, awr), PY.values_AWR);
    assert.ok(locate(d, "AWR", true).every((s) => s.endsWith("/AWR")));
  });

  test("EndfPath and EndfDict", () => {
    const d: any = parser.parsefile(H2);
    const ed = new EndfDict(d);
    assert.equal(ed.get("3/1/xstable/E/3"), PY.path_get);
    ed.set("3/1/xstable/E/3", 7.5);
    assert.equal(d[3][1].xstable.E[3], PY.path_set);
    assert.deepEqual([ed.has("3/1/xstable/E/3"), ed.has("3/1/nope"), ed.has("3/99")], PY.path_exists);
    assert.equal(String(new EndfPath("3/1/xstable/E").concat("5")), PY.path_str);
    const p = new EndfPath("3/1/AWR");
    assert.equal(p.get(d), 1.9968);
    p.set(d, 2);
    assert.equal(d[3][1].AWR, 2);
    assert.ok(p.exists(d));
    p.remove(d);
    assert.ok(!p.exists(d));
    assert.equal(String(new EndfPath([3, 1, "xstable"]).at(-1)), "xstable");
  });

  test("compareObjects", () => {
    const d1: any = parser.parsefile(H3);
    const d2: any = parser.parsefile(H3);
    const msgs: string[] = [];
    const opts = { failOnDiff: false, print: (m: string) => msgs.push(m) };
    d2[8][457].AWR *= 1 + 1e-9;
    assert.equal(compareObjects(d1, d2, opts), PY.compare_close);
    d2[8][457].AWR *= 1.1;
    assert.equal(compareObjects(d1, d2, opts), PY.compare_far);
    assert.equal(msgs.length, 1);
    assert.match(msgs[0]!, /^Value mismatch at \/8\/457\/AWR/);
    assert.throws(() => compareObjects(d1, d2));
  });
});

describe("sections", () => {
  test("iterate, locate, get, remove and insert", () => {
    const d: any = parser.parsefile(H2);
    const labels = [...iterSections(d)].map((e: any) => (Array.isArray(e) ? e.slice(0, 2) : [e.mf, e.mt]));
    assert.ok(labels.length > 10);
    const pos = locateSection(d, 3, 2);
    assert.equal(typeof pos, "number");
    const sec: any = getSection(d, 3, 2);
    assert.equal(sec.MT, 2);
    const removed: any = removeSection(d, 3, 2);
    assert.equal(removed.MT, 2);
    assert.throws(() => getSection(d, 3, 2));
    insertSection(d, removed);
    assert.equal((getSection(d, 3, 2) as any).MT, 2);
    assert.deepEqual(parser.write(d), parser.write(parser.parsefile(H2)));
  });
});
