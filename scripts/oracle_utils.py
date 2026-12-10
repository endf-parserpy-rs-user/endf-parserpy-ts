"""Expected results of test/unit/utils.test.ts (test/fixtures/expected/utils.json)."""
import contextlib, io, json, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from oracle_common import ENDF, EXPECTED
F = ENDF + os.sep
from endf_parserpy import EndfParserPy, EndfPath, EndfDict, update_directory
from endf_parserpy.utils.user_tools import locate, get_endf_values
from endf_parserpy.utils.endf6_plumbing import get_description, set_description, insert_description, set_library
from endf_parserpy.utils.debugging_utils import compare_objects
p = EndfParserPy()
out = {}
d = p.parsefile(F + 'n-001_H_002.endf')
# update_directory after removing a section and changing the description
del d[33]
d[1][451]['NXC'] = 0
update_directory(d, p)
out['directory'] = {k: d[1][451][k] for k in ('NXC', 'MFx', 'MTx', 'NCx', 'MOD')}
out['description'] = get_description(d)
set_description(d, 'line one\nline two')
out['set_description_NWD'] = d[1][451]['NWD']
insert_description(d, 'inserted', after_line=1)
out['insert_description'] = get_description(d)
d = p.parsefile(F + 'n-001_H_002.endf')
try:
    set_library(d, 'FENDL-3.2')
except ValueError as e:
    out['set_library_error'] = str(e)
try:
    set_library(d, 'ENDF/B-IX')
except TypeError as e:
    out['set_library_type_error'] = str(e)
out['written_after_edit'] = p.write(d)[:20]
d = p.parsefile(F + 'n-001_H_002.endf')
out['locate_AWR'] = [list(x) for x in locate(d, 'AWR')]
out['locate_E'] = [list(x) for x in locate(d, 'E')][:10]
out['values_AWR'] = get_endf_values(d, locate(d, 'AWR'))
ed = EndfDict(d)
out['path_get'] = ed['3/1/xstable/E/3']
ed['3/1/xstable/E/3'] = 7.5
out['path_set'] = d[3][1]['xstable']['E'][3]
out['path_exists'] = ['3/1/xstable/E/3' in ed, '3/1/nope' in ed, '3/99' in ed]
out['path_str'] = str(EndfPath('3/1/xstable/E') + '5')
d1 = p.parsefile(F + 'dec-001_H_003.endf'); d2 = p.parsefile(F + 'dec-001_H_003.endf')
d2[8][457]['AWR'] *= 1 + 1e-9
with contextlib.redirect_stdout(io.StringIO()):
    out['compare_close'] = compare_objects(d1, d2, fail_on_diff=False)
d2[8][457]['AWR'] *= 1.1
with contextlib.redirect_stdout(io.StringIO()):
    out['compare_far'] = compare_objects(d1, d2, fail_on_diff=False)
with open(os.path.join(EXPECTED, 'utils.json'), 'w') as f:
    json.dump(out, f)
