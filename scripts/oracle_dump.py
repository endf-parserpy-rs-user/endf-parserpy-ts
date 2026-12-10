"""Dump endf-parserpy parse/write results of ENDF files as JSON (oracle for the TS port).
Usage: python oracle_dump.py OUTDIR file1.endf [file2.endf ...]
Each file gives OUTDIR/<basename>.json with {"parsed": ..., "written": [...], "mismatches": [...]} or {"error": ...}.
"""
import json, math, os, sys, warnings
from endf_parserpy import EndfParserPy
from endf_parserpy.utils.tolerated_mismatches import parse_and_collect

def enc(x):
    if isinstance(x, dict):
        return {str(k): enc(v) for k, v in x.items()}
    if isinstance(x, (list, tuple)):
        return [enc(v) for v in x]
    if isinstance(x, float):
        if math.isnan(x): return {"__float__": "nan"}
        if math.isinf(x): return {"__float__": "inf" if x > 0 else "-inf"}
        return x
    return x

outdir = sys.argv[1]
os.makedirs(outdir, exist_ok=True)
parser = EndfParserPy()
for fn in sys.argv[2:]:
    out = {}
    try:
        with open(fn, "r", encoding="latin-1") as f:
            lines = f.readlines()
        d, mism = parse_and_collect(parser, lines)
        out["parsed"] = enc(d)
        out["mismatches"] = [list(m) for m in mism]
        try:
            out["written"] = parser.write(d)
        except Exception as e:
            out["write_error"] = f"{type(e).__name__}: {e}"[:2000]
    except Exception as e:
        out["error"] = f"{type(e).__name__}: {e}"[:5000]
    with open(os.path.join(outdir, os.path.basename(fn) + ".json"), "w") as f:
        json.dump(out, f)
    print(fn, "error" if "error" in out else "ok", flush=True)
