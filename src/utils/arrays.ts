/** Array helpers that work for arrays of any length (no argument spreading). */

/** Append the elements of `src` to `target`. */
export function extend<T>(target: T[], src: Iterable<T>): T[] {
  for (const x of src) target.push(x);
  return target;
}

/** The largest number (-Infinity for none). */
export function maxOf(values: Iterable<number>): number {
  let m = -Infinity;
  for (const v of values) if (v > m) m = v;
  return m;
}

/** The smallest number (Infinity for none). */
export function minOf(values: Iterable<number>): number {
  let m = Infinity;
  for (const v of values) if (v < m) m = v;
  return m;
}
