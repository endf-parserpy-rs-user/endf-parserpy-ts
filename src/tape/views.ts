/**
 * Views of the sections of an EndfFile (port of endf_parserpy.tape.views).
 *
 * In `checkEdits: "eager"` mode sections are returned as frozen views
 * (read-only proxies); in `"deferred"` mode as live views whose writes go
 * through to the section and mark it as edited. Keys may be paths such as
 * `view["xstable/E"]`. `view.detach()` returns an editable deep copy.
 */
import { EndfPath, recursiveEqualityCheck } from "../utils/accessories.js";

const FROZEN_WRITE_MSG =
  "this section was retrieved in checkEdits: 'eager' mode and is read-only; call .detach() for an editable copy and assign it back, " +
  "use the path-based write endfFile.set(path, value), or open the EndfFile with checkEdits: 'deferred' for a live write-through view";
const FROZEN_DELETE_MSG =
  "this section was retrieved in checkEdits: 'eager' mode and is read-only; assign a whole edited section back, or open the EndfFile with checkEdits: 'deferred'";

const TARGETS = new WeakMap<object, object>();

const isObj = (x: unknown): x is object => x !== null && typeof x === "object";

/** Whether an object is a section view. */
export function isSectionView(x: unknown): boolean {
  return isObj(x) && TARGETS.has(x);
}

/** The object behind a view (the object itself if it is not a view). */
export function viewTarget<T>(x: T): T {
  return (isObj(x) && TARGETS.has(x) ? TARGETS.get(x) : x) as T;
}

/** A deep copy of a value with views replaced by their content. */
export function plain(obj: any): any {
  obj = viewTarget(obj);
  if (Array.isArray(obj)) return obj.map(plain);
  if (isObj(obj) && Object.getPrototypeOf(obj) === Object.prototype) {
    const out: any = {};
    for (const [k, v] of Object.entries(obj)) out[k] = plain(v);
    return out;
  }
  return obj;
}

/** A value to store: views are detached. */
export function ownValue(value: any): any {
  return isSectionView(value) ? plain(value) : value;
}

function rawKey(el: unknown): string | number {
  const n = Number(el);
  return typeof el === "number" || (typeof el === "string" && /^-?\d+$/.test(el) && Number.isFinite(n)) ? n : String(el);
}

/** The container and the last key addressed by a key or path in a target. */
export function navigate(target: any, key: string | number | EndfPath): [any, string | number] {
  if (typeof key === "number") return [target, key];
  const p = key instanceof EndfPath ? key : new EndfPath(key);
  if (p.length === 0) throw new Error("an empty path does not address anything");
  const last = p.elements[p.length - 1];
  return [p.slice(0, -1).get(target), rawKey(last)];
}

function isPathKey(prop: string): boolean {
  return prop.includes("/") || prop.includes("[");
}

function wrap(value: any, frozen: boolean, touch: (() => void) | null): any {
  if (isObj(value) && (Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype)) {
    return makeView(value, frozen, touch);
  }
  return value;
}

/** Create a frozen (read-only) or live view of a section or a part of it. */
export function makeView(target: object, frozen: boolean, touch: (() => void) | null = null): any {
  const proxy: any = new Proxy(target, {
    get(t: any, prop, receiver) {
      if (typeof prop === "symbol") return Reflect.get(t, prop, receiver);
      if (!Object.prototype.hasOwnProperty.call(t, prop)) {
        if (prop === "detach") return () => plain(t);
        if (prop === "equals") return (other: unknown) => recursiveEqualityCheck(t, viewTarget(other), new Set());
        if (prop === "isFrozen") return frozen;
        if (isPathKey(prop)) {
          const [cur, last] = navigate(t, prop);
          return wrap(cur[last], frozen, touch);
        }
        return Reflect.get(t, prop, receiver);
      }
      return wrap(t[prop], frozen, touch);
    },
    set(t: any, prop, value) {
      if (frozen) throw new TypeError(FROZEN_WRITE_MSG);
      value = ownValue(value);
      if (typeof prop === "string" && isPathKey(prop)) {
        const [cur, last] = navigate(t, prop);
        cur[last] = value;
      } else t[prop] = value;
      if (!(Array.isArray(t) && prop === "length")) touch?.();
      return true;
    },
    deleteProperty(t: any, prop) {
      if (frozen) throw new TypeError(FROZEN_DELETE_MSG);
      if (typeof prop === "string" && isPathKey(prop)) {
        const [cur, last] = navigate(t, prop);
        if (Array.isArray(cur) && typeof last === "number") cur.splice(last, 1);
        else delete cur[last];
      } else delete t[prop];
      touch?.();
      return true;
    },
    defineProperty(t: any, prop, desc) {
      if (frozen) throw new TypeError(FROZEN_WRITE_MSG);
      const r = Reflect.defineProperty(t, prop, desc);
      touch?.();
      return r;
    },
  });
  TARGETS.set(proxy, target);
  return proxy;
}

/** A frozen view of a value (scalars are returned as they are). */
export function frozenView(value: any): any {
  return wrap(value, true, null);
}
