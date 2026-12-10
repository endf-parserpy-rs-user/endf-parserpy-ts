"""Expected results of synthetic cases of test/unit/parser.test.ts (test/fixtures/expected/synthetic.json)."""
import json, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from oracle_common import EXPECTED, endf
from endf_parserpy import EndfParserPy
recipe = """
[MAT,1,1/ 0.0, 0.0, 0, 0, N, 0] HEAD
for i=1 to N:
  [MAT,1,1/ 0.0, 0.0, 0, 0, M[i], 0/ {X[i,j]}{j=1 to M[i]} ] LIST
endfor
SEND
"""
def line(c, mat=125, mf=1, mt=1):
    return c.ljust(66)[:66] + f"{mat:>4}{mf:>2}{mt:>3}"
def flt(x): return f"{x:11.4E}".replace("E","")[:11]
lines = [line("", 1, 0, 0),
  line(" 0.000000+0 0.000000+0          0          0          2          0"),
  line(" 0.000000+0 0.000000+0          0          0          0          0"),
  line(" 0.000000+0 0.000000+0          0          0          2          0"),
  line(" 1.000000+0 2.000000+0"),
  line("", 125, 1, 0), line("", 125, 0, 0), line("", 0, 0, 0), line("", -1, 0, 0)]
out = {"lines": lines}
for at in ["dict", "list", "list_slow"]:
    p = EndfParserPy(recipes={1: {1: recipe}}, array_type=at, ignore_missing_tpid=True)
    d = p.parse(lines)
    out[at] = json.loads(json.dumps(d[1][1]))
    out[at + "_written"] = p.write(d)
# an error message
p = EndfParserPy()
bad = open(endf('dec-001_H_003.endf'), encoding='latin-1').read().split('\n')
bad[3] = bad[3][:22] + 'xxxxxxxxxxx' + bad[3][33:]
try:
    p.parse(bad)
except Exception as e:
    out["error_type"] = type(e).__name__
    out["error"] = str(e)
d = p.parse(open(endf('dec-001_H_003.endf'), encoding='latin-1').read())
del d[8][457]['AWR']
try:
    p.write(d)
except Exception as e:
    out["write_error_type"] = type(e).__name__
    out["write_error"] = str(e)
with open(os.path.join(EXPECTED, 'synthetic.json'), 'w') as f:
    json.dump(out, f, indent=1)
