/**
 * A float number that keeps track of its original string representation.
 *
 * Instances are produced by the parser with `preserveValueStrings: true`.
 * When written back, the original string is used verbatim (if its length
 * equals the field width). Relational comparisons with numbers work via
 * `valueOf()`; use `Number(x)` to obtain the value explicitly.
 */
export class EndfFloat {
  private readonly _value: number;
  private readonly _origStr: string;

  constructor(value: number | string, origStr: string) {
    this._value = typeof value === "number" ? value : Number(value);
    this._origStr = origStr;
  }

  /** Return the string representation of the float value. */
  getOriginalString(): string {
    return this._origStr;
  }

  valueOf(): number {
    return this._value;
  }

  toString(): string {
    return String(this._value);
  }

  toJSON(): number {
    return this._value;
  }

  [Symbol.toPrimitive](hint: string): number | string {
    return hint === "string" ? String(this._value) : this._value;
  }

  equals(other: unknown): boolean {
    return this._value === toNumber(other);
  }
}

/** Convert a number, EndfFloat, bigint or numeric value to a JS number. */
export function toNumber(x: unknown): number {
  if (typeof x === "number") return x;
  if (x instanceof EndfFloat) return x.valueOf();
  if (typeof x === "bigint") return Number(x);
  if (typeof x === "boolean") return x ? 1 : 0;
  return Number(x);
}

/** Whether two numbers are close: |x - y| <= atol + rtol * |y|. */
export function mathIsclose(x: number | EndfFloat, y: number | EndfFloat, rtol = 1e-5, atol = 1e-8): boolean {
  const a = toNumber(x);
  const b = toNumber(y);
  return Math.abs(a - b) <= atol + rtol * Math.abs(b);
}

/** Whether all values (scalars or arrays) are close. */
export function mathAllclose(x: unknown, y: unknown, rtol = 1e-5, atol = 1e-8): boolean {
  const xa = Array.isArray(x);
  const ya = Array.isArray(y);
  if (xa && ya) {
    if ((x as unknown[]).length !== (y as unknown[]).length) {
      throw new Error(
        `x and y must be of same length (len(x)=${(x as unknown[]).length} vs len(y)=${(y as unknown[]).length})`,
      );
    }
    return (x as unknown[]).every((v, i) => mathIsclose(v as number, (y as unknown[])[i] as number, rtol, atol));
  }
  if (xa) return (x as unknown[]).every((v) => mathIsclose(v as number, y as number, rtol, atol));
  if (ya) return (y as unknown[]).every((v) => mathIsclose(x as number, v as number, rtol, atol));
  return mathIsclose(x as number, y as number, rtol, atol);
}
