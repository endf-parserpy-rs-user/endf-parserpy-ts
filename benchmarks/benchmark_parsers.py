#!/usr/bin/env python3
"""Benchmark the endf-parserpy reference parsers and endf-parserpy-rs.

Taken from endf-parserpy-rs (benchmarks/benchmark_parsers.py), for the
comparison with endf-parserpy-ts, which benchmark-parsers.mjs times with the
same options, files and procedure.

All parsers are called through their Python APIs with the same options and
file list, so times include the conversion to Python dicts.

Usage:
    python3 benchmark_parsers.py <endf-directory> [--py-stride N]

The pure-Python reference interpreter is slow; it parses every N-th file
(default 3) and its time is extrapolated to the whole directory.
"""

import argparse
import glob
import os
import time
import warnings

PARSER_OPTS = dict(
    ignore_number_mismatch=True,
    ignore_zero_mismatch=True,
    ignore_varspec_mismatch=True,
    ignore_send_records=True,
    ignore_missing_tpid=True,
    ignore_blank_lines=True,
)

# endf-parserpy warns about every tolerated mismatch; printing those would
# be timed along with the parsing.
warnings.simplefilter("ignore")


def mib(files):
    return sum(os.path.getsize(f) for f in files) / 1024 / 1024


def benchmark(name, parser, files, total_mib):
    """Warm up, then time parsing `files`. The time is scaled to `total_mib`
    when `files` is a sample."""
    parser.parsefile(files[0])
    errors = 0
    t0 = time.perf_counter()
    for f in files:
        try:
            parser.parsefile(f)
        except Exception:
            errors += 1
    elapsed = time.perf_counter() - t0
    sample_mib = mib(files)
    full = elapsed * total_mib / sample_mib
    note = "" if sample_mib == total_mib else f"  (extrapolated from {len(files)} files, {elapsed:.0f}s)"
    print(f"  {name:40s} {full:7.1f}s {total_mib / full:7.2f} MiB/s  errors={errors}{note}", flush=True)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("directory")
    ap.add_argument("--py-stride", type=int, default=3, help="sample every N-th file for the Python interpreter")
    ap.add_argument("--only", choices=["cpp", "py", "rs"], help="time only one group of parsers")
    args = ap.parse_args()

    files = sorted(glob.glob(os.path.join(args.directory, "*.endf")))
    total = mib(files)
    print(f"Files: {len(files)}, total: {total:.1f} MiB\n")

    parsers = []
    try:
        from endf_parserpy import EndfParserCpp, EndfParserPy
        if args.only in (None, "cpp"):
            parsers.append(("endf-parserpy C++ (endf6-ext)", EndfParserCpp(endf_format="endf6-ext", **PARSER_OPTS), 1))
        if args.only in (None, "py"):
            parsers.append(("endf-parserpy Python (endf6-ext)", EndfParserPy(endf_format="endf6-ext", **PARSER_OPTS), args.py_stride))
    except ImportError:
        print("  endf-parserpy: not installed")
    try:
        from endf_parserpy_rs import CompiledParser, EndfParser
        if args.only in (None, "rs"):
            parsers.append(("endf-parserpy-rs interpreter (endf6-ext)", EndfParser(endf_format="endf6-ext", **PARSER_OPTS), 1))
            parsers.append(("endf-parserpy-rs compiled (endf6)", CompiledParser(**PARSER_OPTS), 1))
    except ImportError:
        print("  endf-parserpy-rs: not installed")

    for name, parser, stride in parsers:
        benchmark(name, parser, files[::stride], total)
    print()


if __name__ == "__main__":
    main()
