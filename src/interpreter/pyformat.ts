/**
 * Number formatting and parsing with the exact semantics of Python's
 * `float()`, `'{:.Ne}'.format(x)` and `'{:.Nf}'.format(x)`.
 *
 * JavaScript's `toExponential`/`toFixed` round exact decimal ties away from
 * zero, whereas Python rounds them to even; both work on the exact binary
 * value, so only exact ties have to be corrected.
 */

const F64 = new Float64Array(1);
const U32 = new Uint32Array(F64.buffer);
const LITTLE = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/** Decompose a finite positive double into m * 2^e with integer m. */
function decompose(x: number): [bigint, number] {
  F64[0] = x;
  const lo = U32[LITTLE ? 0 : 1]!;
  const hi = U32[LITTLE ? 1 : 0]!;
  const bexp = (hi >>> 20) & 0x7ff;
  let mant = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo);
  let e: number;
  if (bexp === 0) {
    e = -1074;
  } else {
    mant |= 1n << 52n;
    e = bexp - 1075;
  }
  return [mant, e];
}

const POW10: bigint[] = [];
function pow10(k: number): bigint {
  let v = POW10[k];
  if (v === undefined) {
    v = 10n ** BigInt(k);
    POW10[k] = v;
  }
  return v;
}

/** Whether ax * 10^k lies exactly halfway between two integers (ax > 0). */
function isExactTie(ax: number, k: number): boolean {
  const [m, e] = decompose(ax);
  // ax * 10^k * 2 must be an odd integer
  let num = m * 2n;
  let den = 1n;
  if (k >= 0) num *= pow10(k);
  else den *= pow10(-k);
  if (e >= 0) num <<= BigInt(e);
  else den <<= BigInt(-e);
  if (num % den !== 0n) return false;
  return ((num / den) & 1n) === 1n;
}

function decrementLastDigit(digits: string): string {
  // digits ends with an odd digit, so no borrow is needed
  const last = digits.charCodeAt(digits.length - 1) - 48;
  return digits.slice(0, -1) + String(last - 1);
}

/** Python's `'{:.{prec}e}'.format(x)` for finite x. */
export function pyExp(x: number, prec: number): string {
  const neg = x < 0 || Object.is(x, -0);
  const ax = Math.abs(x);
  let s = ax.toExponential(prec);
  let epos = s.indexOf("e");
  let mant = s.slice(0, epos);
  let exp = parseInt(s.slice(epos + 1), 10);
  if (ax !== 0) {
    const lastDigit = mant.charCodeAt(mant.length - 1) - 48;
    if (lastDigit % 2 === 1 && isExactTie(ax, prec - exp)) {
      mant = decrementLastDigit(mant);
    }
  }
  const expAbs = Math.abs(exp);
  const expStr = (exp < 0 ? "-" : "+") + (expAbs < 10 ? "0" + expAbs : String(expAbs));
  return (neg ? "-" : "") + mant + "e" + expStr;
}

/** Python's `'{:.{prec}f}'.format(x)` for finite x. */
export function pyFixed(x: number, prec: number): string {
  const neg = x < 0 || Object.is(x, -0);
  const ax = Math.abs(x);
  let body: string;
  if (ax >= 1e21) {
    // doubles of this size are integers
    body = BigInt(ax).toString() + (prec > 0 ? "." + "0".repeat(prec) : "");
  } else {
    body = ax.toFixed(prec);
    if (ax !== 0) {
      const lastDigit = body.charCodeAt(body.length - 1) - 48;
      if (lastDigit % 2 === 1 && isExactTie(ax, prec)) {
        body = decrementLastDigit(body);
      }
    }
  }
  return (neg ? "-" : "") + body;
}

const PY_FLOAT_RE = /^[+-]?(?:(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?|inf(?:inity)?|nan)$/i;
const PY_WS = /^[\s\x1c-\x1f\x85]+|[\s\x1c-\x1f\x85]+$/g;

function pyRepr(s: string): string {
  if (s.includes("'") && !s.includes('"')) return `"${s}"`;
  return `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

/** Python's `float(s)`; throws Error with Python's message on failure. */
export function pyFloat(s: string): number {
  const t = s.replace(PY_WS, "");
  if (!PY_FLOAT_RE.test(t)) {
    throw new Error(`could not convert string to float: ${pyRepr(s)}`);
  }
  const lower = t.toLowerCase();
  const sign = lower.startsWith("-") ? -1 : 1;
  const body = lower.replace(/^[+-]/, "");
  if (body === "nan") return NaN;
  if (body === "inf" || body === "infinity") return sign * Infinity;
  return Number(t);
}

/** Python's `str(int)` of a JS integer value of arbitrary magnitude. */
export function intStr(v: number): string {
  if (Number.isSafeInteger(v)) return String(v);
  if (Number.isInteger(v)) return BigInt(v).toString();
  return String(v);
}

/** Python's `repr(float)`. */
export function floatRepr(v: number): string {
  if (Number.isNaN(v)) return "nan";
  if (v === Infinity) return "inf";
  if (v === -Infinity) return "-inf";
  if (Object.is(v, -0)) return "-0.0";
  const a = Math.abs(v);
  if (a !== 0 && (a < 1e-4 || a >= 1e16)) {
    // shortest repr, Python style exponent
    let s = v.toExponential();
    const [m, e] = s.split("e");
    const exp = parseInt(e!, 10);
    const ea = Math.abs(exp);
    s = m + "e" + (exp < 0 ? "-" : "+") + (ea < 10 ? "0" + ea : String(ea));
    return s;
  }
  const s = String(v);
  if (s.includes("e")) {
    // JS uses exponent notation for >= 1e21 only, handled above
    return s;
  }
  return Number.isInteger(v) ? s + ".0" : s;
}
