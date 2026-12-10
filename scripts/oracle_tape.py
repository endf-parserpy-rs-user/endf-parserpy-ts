"""Expected results of test/unit/tape.test.ts (test/fixtures/expected/tape.json)."""
import hashlib, json, os, sys, tempfile
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from oracle_common import EXPECTED, build_test_tapes
from endf_parserpy import EndfParserPy, TapeIndex, EndfFile, parse_tape_file, write_tape
from endf_parserpy.tape import check_framing


def digest(text):
    return hashlib.sha256(text.encode("latin-1")).hexdigest()[:32]


p = EndfParserPy()
with tempfile.TemporaryDirectory() as tmp:
    two, bad = build_test_tapes(tmp)
    out = {
        "framing_two": [str(x) for x in check_framing(two)],
        "framing_bad": [str(x) for x in check_framing(bad)],
    }
    idx = TapeIndex.from_file(two)
    out["index"] = [
        [m.mat, m.za, m.awr, m.byte_offset, m.byte_length,
         [[list(k), [e.offset, e.length, e.line_count]] for k, e in m.section_list]]
        for m in idx
    ]
    written = write_tape(parse_tape_file(two, parser=p), parser=p)
    out["written"] = digest(written)
    out["writtenLines"] = len(written.split("\n"))
    ef = EndfFile(two, parser=p)
    ef["#1/1/451/AWR"] = 3.5
    ef["128/3/1/AWR"] = 2.25
    del ef["128/33/1"]
    out["edited"] = digest(ef.to_string())
    out["contains"] = ["128/3/2" in ef, "128/33/1" in ef, "#5" in ef]
    out["unedited"] = digest(EndfFile(two, parser=p).to_string())
with open(os.path.join(EXPECTED, "tape.json"), "w") as f:
    json.dump(out, f, indent=1)
