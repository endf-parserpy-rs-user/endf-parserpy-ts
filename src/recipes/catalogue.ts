/**
 * Catalogue of the ENDF flavors and their recipes and tape structures.
 */
import type { RecipeDict } from "../utils/tapeStructure.js";
import { TapeStructure } from "../utils/tapeStructure.js";
import { FLAVOR_ALIASES, RECIPE_TEXTS, TAPE_STRUCTURE_SPECS, TARGET_RECIPES } from "./data.js";

const RECIPE_DICTS = new Map<string, RecipeDict>();
const TAPE_STRUCTURES = new Map<string, TapeStructure>();

/** Resolve an alias (e.g. `endf6-ext@0.19`) to the name of a build target. */
export function resolveEndfFlavor(formatSpec: string): string {
  if (formatSpec in TARGET_RECIPES) return formatSpec;
  let cur = formatSpec;
  const chain = new Set<string>();
  while (cur in FLAVOR_ALIASES && !chain.has(cur)) {
    chain.add(cur);
    cur = FLAVOR_ALIASES[cur]!;
    if (cur in TARGET_RECIPES) return cur;
  }
  throw new TypeError(`There isn't any format specification associated with the name \`${formatSpec}\``);
}

/** Names of all flavors (build targets and aliases). */
export function listEndfFlavors(): string[] {
  return [...Object.keys(TARGET_RECIPES), ...Object.keys(FLAVOR_ALIASES)];
}

/** Names of the build targets. */
export function listEndfBuildTargets(): string[] {
  return Object.keys(TARGET_RECIPES);
}

/** The layout version (`flavor@release`) of a flavor, or null. */
export function getLayoutVersion(formatSpec: string): string | null {
  const target = resolveEndfFlavor(formatSpec);
  if (/^[^@]+@(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(formatSpec)) return formatSpec;
  let best: [number[], string] | null = null;
  for (const name of Object.keys(FLAVOR_ALIASES)) {
    const m = /^([^@]+)@((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))$/.exec(name);
    if (m === null || m[1] !== formatSpec || resolveEndfFlavor(name) !== target) continue;
    const key = m[2]!.split(".").map(Number);
    if (best === null || key[0]! > best[0][0]! || (key[0] === best[0][0] && key[1]! > best[0][1]!)) best = [key, name];
  }
  return best === null ? null : best[1];
}

/**
 * The recipe dictionary of a flavor: `{MF: recipe}` or `{MF: {MT: recipe}}`
 * (MT `-1` for a recipe of all sections of an MF not listed).
 */
export function getRecipeDict(formatSpec = "endf6-ext"): RecipeDict {
  const target = resolveEndfFlavor(formatSpec);
  let d = RECIPE_DICTS.get(target);
  if (d === undefined) {
    d = {};
    for (const [key, i] of Object.entries(TARGET_RECIPES[target]!)) {
      const text = RECIPE_TEXTS[i]!;
      const parts = key.split("/");
      const mf = Number(parts[0]);
      if (parts.length === 1) d[mf] = text;
      else {
        const entry = (d[mf] ??= {}) as Record<number, string>;
        entry[Number(parts[1])] = text;
      }
    }
    RECIPE_DICTS.set(target, d);
  }
  // return a copy so that callers may modify it
  const copy: RecipeDict = {};
  for (const [mf, v] of Object.entries(d)) copy[Number(mf)] = typeof v === "string" ? v : { ...v };
  return copy;
}

/** The tape structure of a flavor. */
export function getTapeStructure(formatSpec = "endf6-ext"): TapeStructure {
  const target = resolveEndfFlavor(formatSpec);
  let ts = TAPE_STRUCTURES.get(target);
  if (ts === undefined) {
    ts = TapeStructure.fromSpec(TAPE_STRUCTURE_SPECS[target]);
    TAPE_STRUCTURES.set(target, ts);
  }
  return ts;
}
