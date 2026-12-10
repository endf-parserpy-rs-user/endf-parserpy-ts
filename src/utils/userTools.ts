/** Convenience functions for nested ENDF data (port of endf_parserpy.utils.user_tools). */
import { isPlainObject } from "./tapeStructure.js";
import { maxOf } from "./arrays.js";

export { listParsedSections, listUnparsedSections } from "./sections.js";

/** The paths (arrays of keys) of all occurrences of a variable name in nested data. */
export function locate(dic: Record<string, any>, varname: string, asString?: false): (string | number)[][];
export function locate(dic: Record<string, any>, varname: string, asString: true): string[];
export function locate(dic: Record<string, any>, varname: string, asString = false): (string | number)[][] | string[] {
  const path: (string | number)[] = [];
  const locations: (string | number)[][] = [];
  const key = (k: string): string | number => (/^-?\d+$/.test(k) ? Number(k) : k);
  const recfun = (d: Record<string, any>): void => {
    if (Object.prototype.hasOwnProperty.call(d, varname)) {
      locations.push([...path, varname]);
      return;
    }
    for (const [k, item] of Object.entries(d)) {
      if (isPlainObject(item)) {
        path.push(key(k));
        recfun(item);
        path.pop();
      }
    }
  };
  recfun(dic);
  if (asString) return locations.map((loc) => loc.map(String).join("/"));
  return locations;
}

/** The values at the given locations (as returned by {@link locate}). */
export function getEndfValues(dic: Record<string, any>, locations: readonly (readonly (string | number)[])[]): any[] {
  return locations.map((loc) => {
    let cur: any = dic;
    for (const part of loc.slice(0, -1)) cur = cur[part];
    return cur[loc[loc.length - 1]!];
  });
}

/**
 * Convert the keys of nested data (e.g. loaded from JSON) that are integers
 * written as strings. JS objects store all keys as strings, so this only
 * normalizes keys such as "01" or " 3" to their canonical form "1", "3".
 */
export function sanitizeFieldnameTypes(dic: Record<string, any>): void {
  if (!isPlainObject(dic)) throw new TypeError("please provide dictionary");
  for (const key of Object.keys(dic)) {
    const t = key.trim();
    if (/^[+-]?\d+$/.test(t)) {
      const canonical = String(parseInt(t, 10));
      if (canonical !== key) {
        if (Object.prototype.hasOwnProperty.call(dic, canonical)) {
          const e = new Error("integer version of key already exists, something wrong");
          e.name = "IndexError";
          throw e;
        }
        dic[canonical] = dic[key];
        delete dic[key];
      }
    }
  }
  for (const key of Object.keys(dic)) if (isPlainObject(dic[key])) sanitizeFieldnameTypes(dic[key]);
}

/** Print the content of nested data down to `maxlevel` levels (to `out`, default console.log). */
export function showContent(endfDic: any, maxlevel = 0, prefix = "/", out: (line: string) => void = console.log): void {
  if (typeof endfDic === "number" || typeof endfDic === "string") {
    out(String(endfDic));
    return;
  }
  let keys: (string | number)[];
  let values: any[];
  if (Array.isArray(endfDic)) {
    keys = endfDic.map((_, i) => i);
    values = endfDic;
  } else if (endfDic !== null && typeof endfDic === "object") {
    keys = Object.keys(endfDic);
    values = Object.values(endfDic);
  } else throw new Error("Problem in code logic, contact developer");
  const maxlen = maxOf(keys.map((k) => (prefix + String(k)).length));
  keys.forEach((k, i) => {
    const v = values[i];
    if (v !== null && typeof v === "object" && (Array.isArray(v) || isPlainObject(v))) {
      if (maxlevel > 0) showContent(v, maxlevel - 1, prefix + String(k) + "/", out);
      else out((prefix + String(k) + ":").padEnd(maxlen + 2) + "subsection or array");
    } else {
      out((prefix + String(k) + ":").padEnd(maxlen + 2) + String(v));
    }
  });
}
