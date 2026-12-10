/** Shared helpers of the tests. */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The root of the repository (tests run from build-test/test/...). */
export const ROOT = (() => {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      if (pkg.name === "endf-parserpy-ts") return dir;
    } catch {
      /* not here */
    }
    dir = resolve(dir, "..");
  }
  throw new Error("cannot find the repository root");
})();

export const FIXTURES = join(ROOT, "test", "fixtures");
export const ENDF_FIXTURES = join(FIXTURES, "endf");

export function fixture(...parts: string[]): string {
  return join(FIXTURES, ...parts);
}

export function readJson(path: string): any {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** Decode the JSON of Python results ({"__float__": "nan"} etc.). */
export function decodePy(x: any): any {
  if (Array.isArray(x)) return x.map(decodePy);
  if (x !== null && typeof x === "object") {
    if ("__float__" in x && Object.keys(x).length === 1) {
      return x.__float__ === "nan" ? NaN : x.__float__ === "inf" ? Infinity : -Infinity;
    }
    const out: any = {};
    for (const [k, v] of Object.entries(x)) out[k] = decodePy(v);
    return out;
  }
  return x;
}

/** Deep comparison of TS data with Python data; returns the first differences. */
export function diffData(ts: any, py: any, path = "", out: string[] = [], max = 10): string[] {
  if (out.length >= max) return out;
  if (typeof py === "number" || typeof ts === "number") {
    const a = ts !== null && typeof ts === "object" ? ts.valueOf() : ts;
    if (!(a === py || (Number.isNaN(a) && Number.isNaN(py)))) out.push(`${path}: ${a} !== ${py}`);
    return out;
  }
  if (Array.isArray(py)) {
    if (!Array.isArray(ts)) return out.push(`${path}: not an array`), out;
    if (ts.length !== py.length) out.push(`${path}: length ${ts.length} !== ${py.length}`);
    for (let i = 0; i < Math.min(ts.length, py.length); i++) diffData(ts[i], py[i], `${path}[${i}]`, out, max);
    return out;
  }
  if (py !== null && typeof py === "object") {
    if (ts === null || typeof ts !== "object") return out.push(`${path}: not an object`), out;
    const kt = Object.keys(ts).sort().join(",");
    const kp = Object.keys(py).sort().join(",");
    if (kt !== kp) out.push(`${path}: keys ${kt} !== ${kp}`);
    for (const k of Object.keys(py)) if (k in ts) diffData(ts[k], py[k], `${path}/${k}`, out, max);
    return out;
  }
  if (ts !== py) out.push(`${path}: ${JSON.stringify(ts)} !== ${JSON.stringify(py)}`);
  return out;
}
