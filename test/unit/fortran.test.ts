import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { fortstr2float, float2fortstr, readFortInt } from "../../src/interpreter/fortran.js";
import { EndfFloat } from "../../src/index.js";
import { fixture, readJson } from "../helpers.js";

const CASES = readJson(fixture("fortran-format-cases.json")) as {
  fmt: [string, Record<string, unknown>, string][];
  read: [string, string][];
};

const OPTION_NAMES: Record<string, string> = {
  prefer_noexp: "preferNoexp",
  abuse_signpos: "abuseSignpos",
  skip_intzero: "skipIntzero",
  keep_E: "keepE",
  standard_form_on_tie: "standardFormOnTie",
  width: "width",
};

const num = (s: string): number => (s === "nan" ? NaN : s === "inf" ? Infinity : s === "-inf" ? -Infinity : Number(s));

describe("float formatting (cases computed by endf-parserpy)", () => {
  test(`${CASES.fmt.length} values with 10 option sets give the same fields`, () => {
    const bad: string[] = [];
    for (const [v, opts, expected] of CASES.fmt) {
      const w: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(opts)) w[OPTION_NAMES[k]!] = x;
      const got = float2fortstr(num(v), w);
      if (got !== expected) bad.push(`${v} ${JSON.stringify(opts)}: ${JSON.stringify(got)} !== ${JSON.stringify(expected)}`);
    }
    assert.deepEqual(bad.slice(0, 10), []);
  });

  test("reading fields", () => {
    for (const [field, expected] of CASES.read) {
      if (expected.startsWith("ERR ")) {
        assert.throws(() => fortstr2float(field, { width: 11 }), (e: Error) => e.message === expected.slice(4), field);
      } else {
        const got = Number(fortstr2float(field, { width: 11 }));
        assert.ok(Object.is(got, num(expected)) || got === num(expected), `${field}: ${got} vs ${expected}`);
      }
    }
  });

  test("EndfFloat keeps the original string", () => {
    const v = fortstr2float(" 1.234500+3", { preserveValueStrings: true });
    assert.ok(v instanceof EndfFloat);
    assert.equal(v.valueOf(), 1234.5);
    assert.equal(v.getOriginalString(), " 1.234500+3");
    assert.equal(float2fortstr(v), " 1.234500+3");
  });

  test("integers", () => {
    assert.equal(readFortInt("        123"), 123);
    assert.equal(readFortInt("       -12 "), -12);
    assert.equal(readFortInt("           "), 0);
    assert.throws(() => readFortInt("     1.5   "));
  });
});
