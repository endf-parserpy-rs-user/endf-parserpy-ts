import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { runCli } from "../../src/cli/main.js";
import { evalExpr, parseQuery, QuerySyntaxError } from "../../src/cli/matching.js";
import { EndfParser } from "../../src/index.js";
import { ENDF_FIXTURES } from "../helpers.js";

/* The expected outputs are those of the endf-cli of endf-parserpy 0.19.0. */

const H2 = "n-001_H_002.endf";
const H3 = "dec-001_H_003.endf";
let dir = "";
let cwd = "";

before(() => {
  dir = mkdtempSync(join(tmpdir(), "endf-cli-"));
  cwd = process.cwd();
  for (const f of [H2, H3]) copyFileSync(join(ENDF_FIXTURES, f), join(dir, f));
  const h2 = readFileSync(join(dir, H2), "latin1").split("\n");
  const h3 = readFileSync(join(dir, H3), "latin1").split("\n");
  const two = [...h2.slice(0, -2), ...h3.slice(1)];
  writeFileSync(join(dir, "two.endf"), two.join("\n"), "latin1");
  const bad = [...two];
  bad.splice(309, 1);
  bad.splice(50, 0, "");
  writeFileSync(join(dir, "bad.endf"), bad.join("\n"), "latin1");
  process.chdir(dir);
  process.env.COLUMNS = "80";
});

after(() => {
  process.chdir(cwd);
  rmSync(dir, { recursive: true, force: true });
});

function cli(args: string[], stdin = ""): { status: number; out: string; err: string } {
  let out = "";
  let err = "";
  const status = runCli(args, { stdout: (t) => (out += t), stderr: (t) => (err += t), readStdin: () => stdin });
  return { status, out, err };
}

const TABLE = "  #0  MAT=128  ZA=1002  AWR=1.9968\n  #1  MAT=4  ZA=1003  AWR=2.99014\n";

describe("endf-cli", () => {
  test("list-materials", () => {
    assert.deepEqual(cli(["list-materials", "two.endf"]), { status: 0, out: "two.endf: 2 materials\n" + TABLE, err: "" });
  });

  test("show", () => {
    const r = cli(["show", "3", "two.endf"]);
    assert.equal(r.status, 1);
    assert.equal(
      r.err,
      "the file holds 2 materials; prefix the path with a material selector (#k for the material at tape position k, or MAT#k for the k-th material with that MAT number):\n" +
        TABLE,
    );
    assert.deepEqual(cli(["show", "#0/3", "two.endf"]), { status: 0, out: "  MF=3 sections (MT): 1, 2, 3, 16, 102\n", err: "" });
    const v = cli(["show", "3/1/AWR", H2]);
    assert.deepEqual(v, { status: 0, out: "1.9968\n", err: "" });
  });

  test("explain", () => {
    assert.deepEqual(cli(["explain", "3/1/AWR", H2]), { status: 0, out: "ratio of the mass of the material to that of the neutron\n", err: "" });
  });

  test("compare", () => {
    assert.equal(cli(["compare", H2, H2]).status, 0);
    assert.deepEqual(cli(["compare", "two.endf", H2]), {
      status: 1,
      out: "=== comparing #0 (MAT 128) <-> #0 (MAT 128) ===\nunpaired: #1 (MAT 4) only in two.endf\n",
      err: "",
    });
  });

  test("match", () => {
    const r = cli(["match", "-q", "/3/1/AWR > 1", H2, H3]);
    assert.deepEqual(r, { status: 0, out: `match: ${H2}\n  3/1/AWR = 1.9968\n`, err: "" });
    assert.equal(cli(["match", "-q", "/3/1/AWR < 1", H2]).status, 1);
    assert.deepEqual(cli(["match", "-q", "/3/1/AWR>", H2]), {
      status: 2,
      out: "",
      err: "match: invalid query '/3/1/AWR>': unexpected end of the query\n  /3/1/AWR>\n           ^\n",
    });
  });

  test("validate", () => {
    const r = cli(["validate", "bad.endf", H3]);
    assert.equal(r.status, 1);
    assert.equal(
      r.out,
      "\n" +
        "=".repeat(80) +
        "\n  Validation of bad.endf failed for the following reason:\n\n" +
        "framing records (SEND/FEND/MEND/TEND):\n" +
        "line 51: blank line\n" +
        "line 311: expected a record of section MF=3/MT=1 of MAT 128 or its SEND record (MAT/MF/MT 128/3/0), found a record of section MF=3/MT=2 of MAT 128; the SEND record of section MF=3/MT=1 is missing\n\n" +
        "material #0 (MAT 128), section MF=1/MT=451:\n" +
        "The section starts at line 2 of the file.\n" +
        "Line 51 is a blank line. Remove it, or use the option --ignore_blank_lines to skip blank lines.\n\n" +
        "========== VALIDATION SUMMARY ==========\n" +
        "failed - bad.endf\n" +
        "ok - dec-001_H_003.endf\n",
    );
  });

  test("convert to JSON and back", () => {
    assert.equal(cli(["convert", H3, "h3.json", "--to", "json"]).status, 0);
    assert.equal(cli(["convert", H3, "h3.json", "--to", "json"]).out, "The destination file h3.json already exists. Aborting.\n");
    assert.equal(cli(["convert", "h3.json", "h3.endf", "--to", "endf"]).status, 0);
    const p = new EndfParser({ onWarning: null });
    assert.deepEqual(p.parsefile("h3.endf"), p.parsefile(H3));
  });

  test("editing commands keep backups", () => {
    copyFileSync("two.endf", "edit.endf");
    const r = cli(["remove-material", "#0", "edit.endf"]);
    assert.deepEqual(r, { status: 0, out: "removed material #0 (MAT 128) from edit.endf\n", err: "" });
    assert.ok(existsSync("edit.endf.bak"));
    assert.equal(cli(["list-materials", "edit.endf"]).out, "edit.endf: 1 material\n  #0  MAT=4  ZA=1003  AWR=2.99014\n");
    assert.equal(cli(["insert-material", "-n", "--source-path", "#0", "--after", "#0", H2, "edit.endf"]).status, 0);
    assert.equal(cli(["list-materials", "edit.endf"]).out, "edit.endf: 2 materials\n  #0  MAT=4  ZA=1003  AWR=2.99014\n  #1  MAT=128  ZA=1002  AWR=1.9968\n");
    // in two.endf, material #1 has no MF3
    assert.equal(cli(["replace", "-n", "#1/3/1/AWR", "two.endf", "edit.endf"]).err, "replace: cannot read #1/3/1/AWR from two.endf: 'this material has no MF=3/MT=1 section'\n");
    assert.equal(cli(["replace", "-n", "--source-path", "#0/3/1/AWR", "#1/3/1/AWR", "two.endf", "edit.endf"]).status, 0);
    assert.equal(cli(["insert-text", "-n", "-m", "#0", "edit.endf"], "a new line\n").status, 0);
    assert.match(cli(["show", "#0/1/451", "edit.endf"]).out, /\/NWD: +\d+/);
    assert.equal(cli(["update-directory", "-n", "edit.endf"]).status, 0);
    assert.equal(cli(["validate", "edit.endf"]).status, 0);
  });

  test("argument errors", () => {
    const r = cli(["nosuchcommand"]);
    assert.equal(r.status, 2);
    assert.match(r.err, /^usage: endf-cli \[-h\]\n {16}\{compare,convert,/);
    assert.match(r.err, /endf-cli: error: argument subcommand: invalid choice: 'nosuchcommand'/);
    const s = cli(["show"]);
    assert.equal(s.status, 2);
    assert.match(s.err, /endf-cli show: error: the following arguments are required: endfpath, file\n$/);
  });
});

describe("match expressions", () => {
  const data = { 3: { 1: { AWR: 2, xs: [1, 5, 3] }, 2: { AWR: 3 } } };
  const quiet = { print: "never" as const };

  test("relations, logic and wildcards", () => {
    assert.equal(evalExpr("/3/1/AWR == 2", data, quiet), true);
    assert.equal(evalExpr("/3/1/AWR == 2 & /3/2/AWR < 3", data, quiet), false);
    assert.equal(evalExpr("/3/1/AWR == 2 & /3/2/AWR < 3 | /3/2/AWR >= 3", data, quiet), true);
    assert.equal(evalExpr("!(/3/1/AWR != 2)", data, quiet), true);
    assert.equal(evalExpr("/3/*/AWR > 2.5", data, quiet), true);
    assert.equal(evalExpr("/3/1/xs/* > 4", data, quiet), true);
    assert.equal(evalExpr("/3/*( /AWR == 3 )", data, quiet), true);
    assert.equal(evalExpr("exists(/3/2/AWR) & !exists(/3/3)", data, quiet), true);
    assert.equal(evalExpr("/3/1/xs > 1", data, quiet), false);
  });

  test("printing of the paths of a match", () => {
    const lines: string[] = [];
    evalExpr("/3/*/AWR > 2.5", data, { filename: "f", out: (l) => lines.push(l) });
    assert.deepEqual(lines, ["match: f", "  3/2/AWR = 3"]);
  });

  test("syntax errors", () => {
    assert.throws(() => parseQuery("/3/1/AWR >"), (e: unknown) => e instanceof QuerySyntaxError && e.token?.type === "$END");
    assert.throws(() => parseQuery("/3/1/AWR > 1 $"), (e: unknown) => e instanceof QuerySyntaxError && e.char === "$" && e.column === 14);
    assert.throws(() => parseQuery("/3/1/AWR 1"), (e: unknown) => e instanceof QuerySyntaxError && e.token?.value === "1" && e.column === 10);
  });
});
