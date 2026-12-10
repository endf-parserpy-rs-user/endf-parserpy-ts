/** Worker of the library test: parses, writes and re-parses one file per job. */
import { readFileSync } from "node:fs";
import { parentPort } from "node:worker_threads";
import { EndfParser, readLines } from "../../src/index.js";
import { digest, linesDigest } from "./digest.js";

export interface FileResult {
  parsed?: string;
  sections?: number;
  mismatches?: string;
  numMismatches?: number;
  written?: string;
  writtenLines?: number;
  error?: { type: string; message: string };
  writeError?: { type: string; message: string };
  /** problems of the TS-only round-trip checks */
  roundtrip?: string[];
  ms: number;
}

function errorInfo(e: unknown): { type: string; message: string } {
  const err = e instanceof Error ? e : new Error(String(e));
  let msg = err.message;
  const i = msg.lastIndexOf("Error message: ");
  if (i >= 0) msg = msg.slice(i + "Error message: ".length);
  return { type: err.name, message: msg.trim().split("\n")[0]!.slice(0, 300) };
}

const parser = new EndfParser({ onWarning: null });

export function processFile(path: string): FileResult {
  const t0 = Date.now();
  const res: FileResult = { ms: 0 };
  try {
    let lines: string[] | null = readLines(readFileSync(path, "latin1"));
    let [d, mism] = parser.parseAndCollect(lines) as [any, ReturnType<EndfParser["parseAndCollect"]>[1]];
    lines = null;
    res.parsed = digest(d);
    res.sections = Object.values(d as Record<string, object>).reduce((n, v) => n + Object.keys(v).length, 0);
    res.mismatches = digest(mism.map((m) => [m.mat, m.mf, m.mt, m.field, m.variable ?? null, m.kind, m.line]));
    res.numMismatches = mism.length;
    try {
      let w: string[] | null = parser.write(d);
      d = null;
      res.written = linesDigest(w);
      res.writtenLines = w.length;
      // round trip: the written lines parse and write again to the same lines
      const problems: string[] = [];
      try {
        const d2 = parser.parse(w);
        w = null;
        const w2 = parser.write(d2);
        if (linesDigest(w2) !== res.written) problems.push("writing the re-parsed data gives other lines");
      } catch (e) {
        problems.push("re-parsing the written lines failed: " + errorInfo(e).message);
      }
      if (problems.length) res.roundtrip = problems;
    } catch (e) {
      res.writeError = errorInfo(e);
    }
  } catch (e) {
    res.error = errorInfo(e);
  }
  res.ms = Date.now() - t0;
  return res;
}

if (parentPort !== null) {
  const port = parentPort;
  port.on("message", (job: { id: number; path: string }) => {
    port.postMessage({ id: job.id, result: processFile(job.path) });
  });
}
