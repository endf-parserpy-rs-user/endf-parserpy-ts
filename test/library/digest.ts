/**
 * Digests of parse results, identical to those of scripts/oracle_digests.py
 * (see there for the definition).
 */
import { createHash } from "node:crypto";

function pyJsonString(s: string): string {
  return JSON.stringify(s).replace(/[\u007f-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

const buf = new DataView(new ArrayBuffer(8));
function floatHex(x: number): string {
  buf.setFloat64(0, x);
  let s = "";
  for (let i = 0; i < 8; i++) s += buf.getUint8(i).toString(16).padStart(2, "0");
  return s;
}

function canon(x: any, out: string[]): void {
  if (x !== null && typeof x === "object" && !Array.isArray(x) && Object.getPrototypeOf(x) !== Object.prototype) x = x.valueOf();
  if (typeof x === "boolean") out.push(x ? "b1" : "b0");
  else if (typeof x === "number") out.push(Number.isNaN(x) ? "nan" : "n" + floatHex(x));
  else if (typeof x === "string") out.push("s" + pyJsonString(x));
  else if (x === null || x === undefined) out.push("null");
  else if (Array.isArray(x)) {
    out.push("[");
    x.forEach((v, i) => {
      if (i) out.push(",");
      canon(v, out);
    });
    out.push("]");
  } else {
    out.push("{");
    const keys = Object.keys(x).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    keys.forEach((k, i) => {
      if (i) out.push(",");
      out.push(pyJsonString(k) + ":");
      canon(x[k], out);
    });
    out.push("}");
  }
}

export function digest(x: unknown): string {
  const out: string[] = [];
  canon(x, out);
  return createHash("sha256").update(out.join(""), "ascii").digest("hex").slice(0, 32);
}

export function linesDigest(lines: readonly string[]): string {
  return createHash("sha256").update(Buffer.from(lines.join("\n"), "latin1")).digest("hex").slice(0, 32);
}
