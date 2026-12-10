#!/usr/bin/env node
/**
 * Benchmark the parser of endf-parserpy-ts on a directory of ENDF files,
 * with the options, file list and procedure of benchmark_parsers.py
 * (which times endf-parserpy and endf-parserpy-rs): parse one file at a
 * time on a single thread, after one warm-up parse of the first file.
 *
 * Usage (after `npm run build`):
 *   node --max-old-space-size=8192 benchmarks/benchmark-parsers.mjs <endf-directory> [--stride N]
 *
 * With --stride N, only every N-th file is parsed and the time is
 * extrapolated to the whole directory.
 */
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { EndfParser, VERSION } from "../dist/index.js";

const PARSER_OPTS = {
  ignoreNumberMismatch: true,
  ignoreZeroMismatch: true,
  ignoreVarspecMismatch: true,
  ignoreSendRecords: true,
  ignoreMissingTpid: true,
  ignoreBlankLines: true,
  // the tolerated mismatches are not reported (like warnings.simplefilter("ignore"))
  onWarning: null,
};

const args = process.argv.slice(2);
const dir = args.find((a) => !a.startsWith("--"));
const strideIdx = args.indexOf("--stride");
const stride = strideIdx >= 0 ? Number(args[strideIdx + 1]) : 1;
if (!dir) {
  console.error("usage: benchmark-parsers.mjs <endf-directory> [--stride N]");
  process.exit(1);
}

const mib = (files) => files.reduce((n, f) => n + statSync(f).size, 0) / 1024 / 1024;

// sorted like Python's sorted(glob(...)): by code point
const files = readdirSync(dir)
  .filter((f) => f.endsWith(".endf"))
  .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  .map((f) => join(dir, f));
const total = mib(files);
console.log(`Files: ${files.length}, total: ${total.toFixed(1)} MiB (endf-parserpy-ts ${VERSION}, Node ${process.version})\n`);

function benchmark(name, parser, sample) {
  parser.parsefile(sample[0]);
  let errors = 0;
  const t0 = performance.now();
  for (const f of sample) {
    try {
      parser.parsefile(f);
    } catch {
      errors += 1;
    }
  }
  const elapsed = (performance.now() - t0) / 1000;
  const sampleMib = mib(sample);
  const full = (elapsed * total) / sampleMib;
  const note = sample.length === files.length ? "" : `  (extrapolated from ${sample.length} files, ${elapsed.toFixed(0)}s)`;
  console.log(`  ${name.padEnd(40)} ${full.toFixed(1).padStart(7)}s ${(total / full).toFixed(2).padStart(7)} MiB/s  errors=${errors}${note}`);
}

benchmark(
  "endf-parserpy-ts interpreter (endf6-ext)",
  new EndfParser({ endfFormat: "endf6-ext", ...PARSER_OPTS }),
  files.filter((_, i) => i % stride === 0),
);
console.log();
