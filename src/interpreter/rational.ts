/**
 * Exact rational numbers for the evaluation of recipe expressions.
 *
 * Python's endf-parserpy evaluates expressions with integers and
 * `fractions.Fraction` where possible. Here an integral JS number counts as
 * exact, a non-integral exact value is a {@link Rational}; any other
 * (non-integral) number is an inexact float.
 */
import { EndfFloat } from "../utils/endfFloat.js";

export class ZeroDivisionError extends Error {
  constructor(message = "division by zero") {
    super(message);
    this.name = "ZeroDivisionError";
  }
}

/** A non-integral exact rational number n/d (d > 1, gcd(n, d) = 1). */
export class Rational {
  readonly n: bigint;
  readonly d: bigint;
  constructor(n: bigint, d: bigint) {
    this.n = n;
    this.d = d;
  }
  toNumber(): number {
    return ratToFloat(this.n, this.d);
  }
  valueOf(): number {
    return this.toNumber();
  }
  toString(): string {
    return `${this.n}/${this.d}`;
  }
}

export type Num = number | Rational;

function babs(x: bigint): bigint {
  return x < 0n ? -x : x;
}

function gcd(a: bigint, b: bigint): bigint {
  a = babs(a);
  b = babs(b);
  while (b !== 0n) {
    const t = a % b;
    a = b;
    b = t;
  }
  return a;
}

const MAX_EXACT = 2n ** 53n;

function ratToFloat(n: bigint, d: bigint): number {
  if (babs(n) <= MAX_EXACT && d <= MAX_EXACT) return Number(n) / Number(d);
  // scale to keep about 64 significant bits in the quotient
  const neg = n < 0n;
  let a = babs(n);
  let shift = 0;
  const bitsA = a.toString(2).length;
  const bitsD = d.toString(2).length;
  shift = 66 - (bitsA - bitsD);
  if (shift > 0) a <<= BigInt(shift);
  else d <<= BigInt(-shift);
  const q = a / d;
  const v = Number(q) * Math.pow(2, -shift);
  return neg ? -v : v;
}

/** Build a normalized exact value from numerator and denominator. */
export function makeRational(n: bigint, d: bigint): Num {
  if (d === 0n) throw new ZeroDivisionError(`Fraction(${n}, 0)`);
  if (d < 0n) {
    n = -n;
    d = -d;
  }
  const g = gcd(n, d);
  if (g !== 1n) {
    n /= g;
    d /= g;
  }
  if (d === 1n) return Number(n);
  return new Rational(n, d);
}

export function isExact(x: unknown): x is Num {
  return x instanceof Rational || (typeof x === "number" && Number.isInteger(x));
}

/** Numerator/denominator of an exact value. */
function parts(x: Num): [bigint, bigint] {
  if (x instanceof Rational) return [x.n, x.d];
  return [BigInt(x), 1n];
}

export function toFloat(x: unknown): number {
  if (typeof x === "number") return x;
  if (x instanceof Rational) return x.toNumber();
  if (x instanceof EndfFloat) return x.valueOf();
  return Number(x);
}

/** Exact value of a decimal literal like "1", "0.5", "1e-3", "2.5E+2". */
export function parseDecimalExact(s: string): Num {
  const t = s.trim();
  const m = /^([+-]?)([0-9]*)(?:\.([0-9]*))?(?:[eE]([+-]?[0-9]+))?$/.exec(t);
  if (m === null) throw new Error(`invalid literal: ${s}`);
  const sign = m[1] === "-" ? -1n : 1n;
  const intPart = m[2] ?? "";
  const frac = m[3] ?? "";
  const exp = m[4] ? parseInt(m[4], 10) : 0;
  let n = BigInt((intPart + frac) || "0") * sign;
  let d = 1n;
  const e = exp - frac.length;
  if (e >= 0) n *= 10n ** BigInt(e);
  else d = 10n ** BigInt(-e);
  return makeRational(n, d);
}

function plain(x: unknown): Num {
  if (x instanceof EndfFloat) return x.valueOf();
  return x as Num;
}

export type BinOp = "+" | "-" | "*" | "/" | "%";

function floorDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  if ((a % b !== 0n) && ((a < 0n) !== (b < 0n))) return q - 1n;
  return q;
}

/** Python float modulo (result has the sign of the divisor). */
export function pyModFloat(a: number, b: number): number {
  if (b === 0) throw new ZeroDivisionError("float modulo");
  let r = a % b;
  if (r !== 0 && (r < 0) !== (b < 0)) r += b;
  return r;
}

/** Scalar arithmetic with exactness propagation (Python int/Fraction/float semantics). */
export function scalarOp(a0: unknown, b0: unknown, op: BinOp): Num {
  const a = plain(a0);
  const b = plain(b0);
  if (isExact(a) && isExact(b)) {
    if (typeof a === "number" && typeof b === "number") {
      switch (op) {
        case "+": {
          const r = a + b;
          if (Number.isSafeInteger(r)) return r;
          break;
        }
        case "-": {
          const r = a - b;
          if (Number.isSafeInteger(r)) return r;
          break;
        }
        case "*": {
          const r = a * b;
          if (Number.isSafeInteger(r)) return r === 0 ? 0 : r;
          break;
        }
        case "/":
          if (b === 0) throw new ZeroDivisionError("division by zero");
          if (a % b === 0 && Number.isSafeInteger(a)) {
            const r = a / b;
            return r === 0 ? 0 : r;
          }
          break;
        case "%":
          if (b === 0) throw new ZeroDivisionError("integer modulo by zero");
          if (Number.isSafeInteger(a) && Number.isSafeInteger(b)) {
            const r = pyModFloat(a, b);
            return r === 0 ? 0 : r;
          }
          break;
      }
    }
    const [an, ad] = parts(a);
    const [bn, bd] = parts(b);
    switch (op) {
      case "+":
        return makeRational(an * bd + bn * ad, ad * bd);
      case "-":
        return makeRational(an * bd - bn * ad, ad * bd);
      case "*":
        return makeRational(an * bn, ad * bd);
      case "/":
        if (bn === 0n) throw new ZeroDivisionError("division by zero");
        return makeRational(an * bd, ad * bn);
      case "%": {
        if (bn === 0n) throw new ZeroDivisionError("modulo by zero");
        // a - b * floor(a / b)
        const q = floorDiv(an * bd, ad * bn);
        return makeRational(an * bd - q * bn * ad, ad * bd);
      }
    }
  }
  const x = toFloat(a);
  const y = toFloat(b);
  switch (op) {
    case "+":
      return x + y;
    case "-":
      return x - y;
    case "*":
      return x * y;
    case "/":
      if (y === 0) throw new ZeroDivisionError("float division by zero");
      return x / y;
    case "%":
      return pyModFloat(x, y);
  }
}

/** Apply a binary operation element-wise if one operand is an array. */
export function numOp(a: unknown, b: unknown, op: BinOp): any {
  const aa = Array.isArray(a);
  const ba = Array.isArray(b);
  if (aa && ba) {
    if (a.length !== b.length) {
      throw new Error(`x and y must be of same length (len(x)=${a.length} vs len(y)=${b.length})`);
    }
    return a.map((v, i) => scalarOp(v, b[i], op));
  }
  if (aa) return a.map((v) => scalarOp(v, b, op));
  if (ba) return b.map((v) => scalarOp(a, v, op));
  return scalarOp(a, b, op);
}

/** Convert an exact value to a plain number (Python `to_plain_number`). */
export function toPlainNumber(x: any): any {
  if (x instanceof Rational) return x.toNumber();
  if (Array.isArray(x) && x.some((z) => z instanceof Rational)) return x.map(toPlainNumber);
  return x;
}

/** Python's `comparable_values` followed by a comparison. */
export function compareValues(x: any, y: any, rel: string): boolean {
  if (Array.isArray(x) || Array.isArray(y)) {
    // Python compares sequences lexicographically; only equality is meaningful here
    const eq = Array.isArray(x) && Array.isArray(y) && x.length === y.length && x.every((v, i) => numEquals(v, y[i]));
    if (rel === "==") return eq;
    if (rel === "!=") return !eq;
    throw new TypeError(`cannot compare arrays with ${rel}`);
  }
  const c = numCompare(x, y);
  switch (rel) {
    case "==":
      return c === 0;
    case "!=":
      return c !== 0;
    case "<":
      return c !== null && c < 0;
    case "<=":
      return c !== null && c <= 0;
    case ">":
      return c !== null && c > 0;
    case ">=":
      return c !== null && c >= 0;
  }
  throw new Error(`unknown relation ${rel}`);
}

/** Compare two scalars; null if unordered (NaN). */
export function numCompare(x0: unknown, y0: unknown): number | null {
  const x = plain(x0);
  const y = plain(y0);
  if (x instanceof Rational || y instanceof Rational) {
    if (isExact(x) && isExact(y)) {
      const [an, ad] = parts(x);
      const [bn, bd] = parts(y);
      const l = an * bd;
      const r = bn * ad;
      return l < r ? -1 : l > r ? 1 : 0;
    }
  }
  const a = toFloat(x);
  const b = toFloat(y);
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return a < b ? -1 : a > b ? 1 : 0;
}

export function numEquals(x: unknown, y: unknown): boolean {
  if (typeof x === "string" || typeof y === "string") return x === y;
  return numCompare(x, y) === 0;
}
