"""Compute digests of the results of endf-parserpy for ENDF files.

The TS test suite (test/library) compares its own results with these
digests, which makes it possible to check the TS port against the Python
reference implementation on every file of a library without storing the
parsed data.

Usage: python oracle_digests.py LIBRARY_DIR OUTPUT.json [--workers N]

Digest of a value (see test/library/digest.ts for the TS twin):
  numbers (int and float alike) -> 'n' + 16 hex digits of the IEEE-754
  double (NaN -> 'nan'); strings -> 's' + JSON string; lists -> '[' + items
  joined by ',' + ']'; dicts -> '{' + 'key:value' sorted by key + '}';
  None -> 'null'.  The SHA-256 of this text is stored.
"""
import hashlib, json, math, os, struct, sys, time
from multiprocessing import Pool

def canon(x, out):
    t = type(x)
    if t is bool:
        out.append("b1" if x else "b0")
    elif t is int or t is float:
        f = float(x)
        out.append("nan" if math.isnan(f) else "n" + struct.pack(">d", f).hex())
    elif t is str:
        out.append("s" + json.dumps(x, ensure_ascii=True))
    elif x is None:
        out.append("null")
    elif isinstance(x, (list, tuple)):
        out.append("[")
        for i, v in enumerate(x):
            if i:
                out.append(",")
            canon(v, out)
        out.append("]")
    elif isinstance(x, dict):
        out.append("{")
        for i, k in enumerate(sorted(x, key=str)):
            if i:
                out.append(",")
            out.append(json.dumps(str(k), ensure_ascii=True) + ":")
            canon(x[k], out)
        out.append("}")
    else:
        raise TypeError(f"unexpected type {t}")

def digest(x):
    out = []
    canon(x, out)
    return hashlib.sha256("".join(out).encode("ascii")).hexdigest()[:32]

def error_info(e):
    msg = str(e)
    if "Error message: " in msg:
        msg = msg.rsplit("Error message: ", 1)[1]
    return {"type": type(e).__name__, "message": msg.strip().split("\n")[0][:300]}

_parser = None

def work(path):
    global _parser
    from endf_parserpy import EndfParserPy
    from endf_parserpy.utils.tolerated_mismatches import parse_and_collect
    if _parser is None:
        _parser = EndfParserPy()
    t0 = time.time()
    res = {}
    try:
        with open(path, "r", encoding="latin-1") as f:
            lines = f.readlines()
        d, mism = parse_and_collect(_parser, lines)
        res["parsed"] = digest(d)
        res["sections"] = sum(len(v) for v in d.values())
        res["mismatches"] = digest([list(m)[:7] for m in mism])
        res["numMismatches"] = len(mism)
        try:
            w = _parser.write(d)
            res["written"] = hashlib.sha256("\n".join(w).encode("latin-1")).hexdigest()[:32]
            res["writtenLines"] = len(w)
        except Exception as e:
            res["writeError"] = error_info(e)
    except Exception as e:
        res["error"] = error_info(e)
    res["seconds"] = round(time.time() - t0, 2)
    return path, res

def main():
    libdir, outfile = sys.argv[1], sys.argv[2]
    workers = int(sys.argv[sys.argv.index("--workers") + 1]) if "--workers" in sys.argv else os.cpu_count()
    files = []
    for root, _, names in os.walk(libdir):
        files += [os.path.join(root, n) for n in names if n.endswith(".endf")]
    files.sort(key=os.path.getsize, reverse=True)
    results = {}
    with Pool(workers, maxtasksperchild=50) as pool:
        for i, (path, res) in enumerate(pool.imap_unordered(work, files, chunksize=1)):
            results[os.path.relpath(path, libdir)] = res
            if i % 100 == 0:
                print(f"{i}/{len(files)} {path} {res.get('seconds')}", flush=True)
    import endf_parserpy
    out = {"generator": "endf-parserpy " + getattr(endf_parserpy, "__version__", "?"),
           "files": dict(sorted(results.items()))}
    with open(outfile, "w") as f:
        json.dump(out, f, indent=0, sort_keys=False)
    print("done", len(results))

if __name__ == "__main__":
    main()
