# Dump the recipe dictionaries and tape structures of endf-parserpy as JSON.
# Usage: python dump_recipes.py recipes.json   (requires endf-parserpy installed)
import json, sys
from endf_parserpy.endf_recipes import get_recipe_dict, list_endf_flavors, list_endf_build_targets, resolve_endf_flavor
from endf_parserpy.endf_recipes import catalogue as cat

out = {"targets": {}, "aliases": {}, "tape_structures": {}}
for t in list_endf_build_targets():
    rd = get_recipe_dict(t)
    flat = {}
    for mf, v in rd.items():
        if isinstance(v, str):
            flat[f"{mf}"] = v
        else:
            for mt, r in v.items():
                flat[f"{mf}/{mt}"] = r
    out["targets"][t] = flat
    ts = cat._TAPE_STRUCTURE_DICT[t]
    out["tape_structures"][t] = {k: ({f"{kk[0]},{kk[1]}" if isinstance(kk, tuple) else str(kk): vv for kk, vv in v.items()} if isinstance(v, dict) else v) for k, v in ts.items()}
for n in list_endf_flavors():
    if n not in out["targets"]:
        out["aliases"][n] = resolve_endf_flavor(n)
json.dump(out, open(sys.argv[1], "w"), indent=1)
print({t: len(v) for t, v in out["targets"].items()}, out["aliases"])
