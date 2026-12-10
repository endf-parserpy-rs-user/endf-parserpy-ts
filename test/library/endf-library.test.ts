/**
 * Test of the parser on all files of an ENDF library, by default ENDF/B-VIII.1.
 *
 * Each file is parsed, written and re-parsed. The digests of the parsed
 * data, of the tolerated mismatches and of the written lines are compared
 * with those of endf-parserpy (the Python reference implementation) in
 * test/library/fixtures/endf-b-viii.1.digests.json, which
 * scripts/oracle_digests.py generates.
 *
 * Environment variables:
 *   ENDF_LIB_DIR      directory of the library (required; the test is skipped without it),
 *                     with the sublibraries as subdirectories, e.g. neutrons-version.VIII.1
 *   ENDF_LIB_DIGESTS  digests to compare with (default: the ENDF/B-VIII.1 fixture);
 *                     "none" checks only that every file parses and round-trips
 *   ENDF_LIB_FILTER   regular expression selecting files by their path relative to ENDF_LIB_DIR
 *   ENDF_LIB_WORKERS  number of worker threads (default: number of CPUs, at most 8)
 *   ENDF_LIB_MEMORY   memory budget in MB for the files processed at the same time
 *                     (default: 40% of the available memory, at most 6000); a file is estimated to need
 *                     150 MB plus 32 times its size during the round trip
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { availableParallelism, freemem, totalmem } from "node:os";
import { join, relative, sep } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { ROOT } from "../helpers.js";
import type { FileResult } from "./worker.js";

const LIB_DIR = process.env.ENDF_LIB_DIR;
const DIGESTS = process.env.ENDF_LIB_DIGESTS ?? join(ROOT, "test", "library", "fixtures", "endf-b-viii.1.digests.json");
const FILTER = process.env.ENDF_LIB_FILTER ? new RegExp(process.env.ENDF_LIB_FILTER) : null;
const NUM_WORKERS = Math.max(1, Number(process.env.ENDF_LIB_WORKERS) || Math.min(8, availableParallelism()));
const MEMORY_BUDGET = (Number(process.env.ENDF_LIB_MEMORY) || Math.min(6000, (Math.min(freemem(), totalmem() * 0.8) * 0.4) / 1e6)) * 1e6;
const memoryNeed = (size: number): number => 150e6 + 32 * size;

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(p));
    else if (entry.isFile() && entry.name.endsWith(".endf")) out.push(p);
  }
  return out;
}

type Expected = Omit<FileResult, "ms" | "roundtrip">;

const FIELDS = ["parsed", "sections", "mismatches", "numMismatches", "written", "writtenLines"] as const;

function compare(rel: string, got: FileResult, expected: Expected | undefined): string[] {
  const problems: string[] = [];
  if (got.error) problems.push(`parse error ${got.error.type}: ${got.error.message}`);
  if (got.writeError) problems.push(`write error ${got.writeError.type}: ${got.writeError.message}`);
  for (const p of got.roundtrip ?? []) problems.push(p);
  if (expected === undefined) return problems.map((p) => `${rel}: ${p}`);
  if (expected.error) {
    if (!got.error || got.error.type !== expected.error.type || got.error.message !== expected.error.message) {
      problems.push(`endf-parserpy fails with ${expected.error.type}: ${expected.error.message}`);
    } else problems.splice(problems.indexOf(`parse error ${got.error.type}: ${got.error.message}`), 1);
    return problems.map((p) => `${rel}: ${p}`);
  }
  if (!got.error) {
    for (const f of FIELDS) {
      if (expected[f] !== undefined && got[f] !== expected[f]) {
        problems.push(`${f} differs from endf-parserpy (${String(got[f])} vs ${String(expected[f])})`);
      }
    }
  }
  return problems.map((p) => `${rel}: ${p}`);
}

const skip = LIB_DIR === undefined ? "set ENDF_LIB_DIR to the directory of the ENDF library to run this test" : false;

describe("ENDF library", { skip }, () => {
  const libDir = LIB_DIR!;
  let expected: Record<string, Expected> | null = null;
  const results = new Map<string, Promise<FileResult>>();
  const workers: Worker[] = [];
  let files: string[] = [];
  const t0 = Date.now();

  before(() => {
    assert.ok(existsSync(libDir), `ENDF_LIB_DIR ${libDir} does not exist`);
    if (DIGESTS !== "none") expected = JSON.parse(readFileSync(DIGESTS, "utf8")).files;
    files = listFiles(libDir)
      .filter((f) => FILTER === null || FILTER.test(relative(libDir, f)))
      .sort((a, b) => statSync(b).size - statSync(a).size);
    assert.ok(files.length > 0, `no *.endf files found in ${libDir}`);
    const workerPath = fileURLToPath(new URL("./worker.js", import.meta.url));
    // one promise per file, created up front so that the tests can await them
    const resolvers = new Map<string, (r: FileResult) => void>();
    for (const f of files) results.set(f, new Promise((resolve) => resolvers.set(f, resolve)));
    const queue = files.map((f) => ({ path: f, size: statSync(f).size, need: memoryNeed(statSync(f).size) }));
    const inFlight = new Map<number, { path: string; size: number; need: number }>();
    const idle: Worker[] = [];
    let inUse = 0;
    let nextId = 0;
    // start the largest file that fits into the memory budget (or any file if nothing runs)
    const schedule = (): void => {
      while (idle.length > 0 && queue.length > 0) {
        const k = inFlight.size === 0 ? 0 : queue.findIndex((j) => inUse + j.need <= MEMORY_BUDGET);
        if (k < 0) return;
        const [job] = queue.splice(k, 1);
        const w = idle.pop()!;
        const id = nextId++;
        inFlight.set(id, job!);
        current.set(w, id);
        inUse += job!.need;
        w.postMessage({ id, path: job!.path });
      }
    };
    // the old generation of V8 needs about 27 times the file size for the largest files
    const maxHeapMb = Math.max(1024, Math.ceil((28 * (queue[0]?.size ?? 0)) / 2 ** 20) + 512);
    const current = new Map<Worker, number>();
    const startWorker = (): void => {
      const w = new Worker(workerPath, { resourceLimits: { maxOldGenerationSizeMb: maxHeapMb } });
      workers.push(w);
      w.on("message", (msg: { id: number; result: FileResult }) => {
        const job = inFlight.get(msg.id)!;
        inFlight.delete(msg.id);
        current.delete(w);
        inUse -= job.need;
        resolvers.get(job.path)!(msg.result);
        idle.push(w);
        schedule();
      });
      w.on("error", (e) => {
        // the file of this worker fails; the others go on in a new worker
        const id = current.get(w);
        current.delete(w);
        workers.splice(workers.indexOf(w), 1);
        if (id !== undefined) {
          const job = inFlight.get(id)!;
          inFlight.delete(id);
          inUse -= job.need;
          resolvers.get(job.path)!({ error: { type: "WorkerError", message: String(e) }, ms: 0 });
        }
        startWorker();
        schedule();
      });
      idle.push(w);
    };
    for (let i = 0; i < Math.min(NUM_WORKERS, files.length); i++) startWorker();
    schedule();
  });

  after(async () => {
    await Promise.all(workers.map((w) => w.terminate()));
  });

  const sublibs = LIB_DIR !== undefined && existsSync(LIB_DIR)
    ? readdirSync(LIB_DIR, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort()
    : [];
  const groups = sublibs.length > 0 ? sublibs : ["."];

  for (const sublib of groups) {
    test(sublib, async (t) => {
      const mine = files.filter((f) => (sublib === "." ? true : relative(libDir, f).split(sep)[0] === sublib));
      if (mine.length === 0) {
        t.skip("no files selected");
        return;
      }
      const problems: string[] = [];
      let compared = 0;
      let ms = 0;
      for (const f of mine) {
        const rel = relative(libDir, f).split(sep).join("/");
        const got = await results.get(f)!;
        ms += got.ms;
        const exp = expected?.[rel];
        if (exp !== undefined) compared += 1;
        problems.push(...compare(rel, got, exp));
      }
      t.diagnostic(`${mine.length} files, ${compared} compared with endf-parserpy, ${(ms / 1000).toFixed(1)} s of worker time`);
      assert.deepEqual(problems.slice(0, 50), [], `${problems.length} problems in ${sublib}`);
    });
  }

  test("summary", async (t) => {
    await Promise.all([...results.values()]);
    if (expected !== null && FILTER === null) {
      const missing = Object.keys(expected).filter((rel) => !existsSync(join(libDir, rel)));
      t.diagnostic(`${missing.length} files of the digest fixture are not in ENDF_LIB_DIR`);
    }
    t.diagnostic(`${files.length} files in ${((Date.now() - t0) / 1000).toFixed(1)} s with ${Math.min(NUM_WORKERS, files.length)} workers`);
  });
});
