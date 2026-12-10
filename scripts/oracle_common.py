"""Shared paths of the oracle scripts, which compute the expected results of
the tests with endf-parserpy (the Python reference implementation).

Run them from the repository root with endf-parserpy installed, e.g.
    python scripts/oracle_tape.py
"""
import os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FIXTURES = os.path.join(ROOT, "test", "fixtures")
ENDF = os.path.join(FIXTURES, "endf")
EXPECTED = os.path.join(FIXTURES, "expected")


def endf(name):
    return os.path.join(ENDF, name)


def build_test_tapes(directory):
    """Write two.endf and bad.endf as test/unit/tape.test.ts builds them:
    two.endf is n-001_H_002.endf followed by the material of dec-001_H_003.endf;
    bad.endf is two.endf with a blank line inserted and a SEND record removed."""
    h2 = open(endf("n-001_H_002.endf"), encoding="latin-1").read().split("\n")
    h3 = open(endf("dec-001_H_003.endf"), encoding="latin-1").read().split("\n")
    two = h2[:-2] + h3[1:]
    bad = list(two)
    del bad[309]
    bad.insert(50, "")
    paths = []
    for name, lines in (("two.endf", two), ("bad.endf", bad)):
        path = os.path.join(directory, name)
        with open(path, "w", encoding="latin-1", newline="") as f:
            f.write("\n".join(lines))
        paths.append(path)
    return paths
