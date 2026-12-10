# endf-parserpy-ts

A TypeScript port of [endf-parserpy](https://github.com/IAEA-NDS/endf-parserpy)
for Node.js: read, write, check and edit ENDF-6 formatted nuclear data.

Like endf-parserpy, the parser is driven by *ENDF recipes*, formal
descriptions of the ENDF-6 sections in the language of the ENDF-6 formats
manual. The port follows the design of the Rust port (endf-parserpy-rs): the
recipes are parsed into a typed syntax tree that an interpreter runs to read
or write the records. The recipes of endf-parserpy 0.19.0 are built into the
package, and its behaviour is reproduced, including the error messages.

The test suite compares the port with endf-parserpy on every file of
ENDF/B-VIII.1 (5,135 files). For every file, the parsed data, the mismatches
tolerated during parsing and the written ENDF-6 text are identical to those
of endf-parserpy (see [Testing](#testing)).

## Installation

```sh
npm install endf-parserpy-ts
```

You need Node.js 18 or later. The package is an ES module and comes with
type declarations. It has no runtime dependencies.

## Usage

### Reading and writing ENDF-6 files

```ts
import { EndfParser } from "endf-parserpy-ts";

const parser = new EndfParser();
const endfDict = parser.parsefile("n-026_Fe_056.endf");

// sections are addressed by MF and MT numbers
const mf3mt1 = endfDict[3][1];
console.log(mf3mt1.AWR, mf3mt1.xstable.E.slice(0, 5));

// change a value and write the file
mf3mt1.AWR = 55.5;
parser.writefile("modified.endf", endfDict);
```

`parse` takes the text of a file, or an array of its lines. `write` returns
the lines of the ENDF-6 text. Use `include` and `exclude` to parse only some
sections; the other sections stay as arrays of lines and are written back
unchanged:

```ts
const d = parser.parsefile("n-026_Fe_056.endf", { include: [3, [4, 2]] });
```

### Arrays

By default, arrays are objects with 1-based integer keys, as in the ENDF-6
formats manual (`arrayType: "dict"`). `arrayType: "list"` gives JavaScript
arrays instead:

```ts
const listParser = new EndfParser({ arrayType: "list" });
```

### Access by path

```ts
import { EndfDict, EndfPath } from "endf-parserpy-ts";

const d = new EndfDict(endfDict);
d.get("3/1/xstable/E/1");
d.set("3/1/AWR", 55.5);

new EndfPath("3/1/AWR").get(endfDict);
```

### Large files and tapes

`EndfFile` reads a file lazily. It indexes the materials and sections, parses a
section only when you access it, and writes only the edited sections anew:

```ts
import { EndfFile } from "endf-parserpy-ts";

const ef = new EndfFile("tape.endf");
for (const material of ef) console.log(material.position, material.mat, material.za);

const awr = ef.get("2631/3/1/AWR");   // MAT/MF/MT/field; "#0/3/1/AWR" selects by position
ef.set("#0/3/1/AWR", 55.5);
ef.delete("2631/33/1");
ef.export("edited.endf");
```

The tape functions work on whole tapes with many materials:
`parseTape`, `parseTapeFile`, `iterParseTapeFile`, `writeTape`,
`writeTapeFile`, `splitMaterials`, `TapeIndex` and `checkFraming`.

### Other tools

The package also has the utilities of endf-parserpy:

- `updateDirectory` updates the MF1/MT451 directory.
- `getDescription`, `setDescription` and `insertDescription` handle the descriptive text.
- `compareObjects` compares data with tolerances.
- `locate`, `getEndfValues` and `showContent` explore data.
- The section functions (`getSection`, `setSection`, `insertSection`,
  `removeSection`, `iterSections`, ...) work on materials in list form.

### Command line

The package installs `endf-cli`, a port of the command-line tool of endf-parserpy:

```sh
npx endf-cli list-materials tape.endf
npx endf-cli show 3/1 n-026_Fe_056.endf
npx endf-cli validate *.endf
npx endf-cli match -q '/3/1/AWR > 50' *.endf
npx endf-cli compare a.endf b.endf
npx endf-cli convert n-026_Fe_056.endf fe56.json --to json
```

The commands are `compare`, `convert`, `validate`, `replace`, `show`,
`list-materials`, `update-directory`, `insert-text`, `insert-material`,
`remove-material`, `explain` and `match`. `endf-cli <command> --help` lists
the options. The parser options have the same names as in endf-parserpy,
for example `--ignore_blank_lines`.

You can also run the CLI from code:
`import { runCli } from "endf-parserpy-ts/cli"`, then
`runCli(["list-materials", "tape.endf"])` returns the exit status.

## Performance

Parsing the complete ENDF/B-VIII.1 neutron sublibrary (558 files,
1,280 MiB), one file at a time on a single thread:

| Parser | Called from | Time | Speed |
|--------|-------------|-----:|------:|
| endf-parserpy Python interpreter (`endf6-ext`) | Python | ~459 s | 2.8 MiB/s |
| endf-parserpy C++ compiled parser (`endf6-ext`) | Python | 5.0 s | 255 MiB/s |
| endf-parserpy-rs interpreter (`endf6-ext`) | Python | 42.1 s | 30.4 MiB/s |
| endf-parserpy-rs compiled parser (`endf6`) | Python | 21.2 s | 60.4 MiB/s |
| endf-parserpy-rs interpreter (`endf6-ext`) | Rust | 35.4 s | 36.1 MiB/s |
| endf-parserpy-rs compiled parser (`endf6`) | Rust | 14.8 s | 86.4 MiB/s |
| **endf-parserpy-ts interpreter (`endf6-ext`)** | **Node.js** | **48.4 s** | **26.5 MiB/s** |

Times include building the parsed data: Python dicts for the parsers called
from Python, JavaScript objects for endf-parserpy-ts, and Rust data
structures for the pure-Rust runs. All parsers use the same options
(tolerated number, zero and variable-specification mismatches, ignored SEND
records, missing TPID and blank lines). The Python interpreter time is
extrapolated from every third file (186 files, 139 s); all other parsers
were timed on the full sublibrary. All parsers report zero errors.

endf-parserpy-ts interprets the recipes like the interpreters of
endf-parserpy and endf-parserpy-rs. It is about 9.5 times faster than the
Python interpreter and reaches about 87% of the speed of the endf-parserpy-rs
interpreter called from Python (73% of the pure-Rust interpreter). The
compiled parsers, which translate the recipes into native code, are faster
still; the C++ parser of endf-parserpy is the fastest option.

Setup: AMD Ryzen AI 9 HX 370, Linux, Node.js 22.23.4, Python 3.14.10,
endf-parserpy 0.19.0 (wheel from PyPI), endf-parserpy-rs 0.3.0,
endf-parserpy-ts 0.1.2; best of two runs (the Python interpreter ran once).

To reproduce:

```sh
npm run build
node --max-old-space-size=8192 benchmarks/benchmark-parsers.mjs /path/to/neutrons-version.VIII.1

# the other parsers: endf-parserpy from PyPI (its wheels include the C++
# parser) and endf-parserpy-rs built as described in its README
pip install endf-parserpy
python benchmarks/benchmark_parsers.py /path/to/neutrons-version.VIII.1
cargo run --release -p endf-compiled --bin bench_all -- /path/to/neutrons-version.VIII.1   # in endf-parserpy-rs
```

## Differences from endf-parserpy

The API follows endf-parserpy. Names are in camelCase:

| endf-parserpy | endf-parserpy-ts |
| --- | --- |
| `EndfParserPy(ignore_zero_mismatch=True, ...)` | `new EndfParser({ ignoreZeroMismatch: true, ... })` (`EndfParserPy` is an alias) |
| `parser.parsefile(f, exclude=..., include=...)` | `parser.parsefile(f, { exclude, include })` |
| `parser.write(d)` | `parser.write(d)` |
| `EndfFile(...)[key]`, `... = v`, `del ...`, `key in ...` | `ef.get(key)`, `ef.set(key, v)`, `ef.delete(key)`, `ef.has(key)` |
| `EndfFile.to_string()` | `ef.toText()` |
| `update_directory(d, parser)` | `updateDirectory(d, { parser })` |
| `warnings.warn(EndfToleratedMismatchWarning(...))` | the `onWarning` option of `EndfParser` (default: `process.emitWarning`; `null` to ignore) |
| `parse_and_collect(parser, lines)` | `parser.parseAndCollect(lines)` |

Some differences remain:

- **Integers and floats.** JavaScript has only one number type, so the parsed
  data does not show whether a field held an integer or a float. Python
  prints `1002.0` where this port prints `1002`, for example in the output of
  `endf-cli show` and `match`, and in JSON written by `endf-cli convert`. The
  ENDF-6 text that is written does not change: its number formats come from
  the recipes.
- **Arrays.** `arrayType: "numpy"` is not available; use `"list"`.
- **No C++ parser.** `EndfParserCpp` does not exist.
  `EndfParserFactory.create({ select: "cpp" })` throws, and the `--no-cpp`
  option of `endf-cli` is accepted but has no effect.
- **Views.** `EndfFile` returns sections as read-only views. Call
  `.detach()` to get a plain, editable copy.
- **Glob patterns** in the file arguments of `endf-cli` expand to sorted
  file lists; Python returns them in directory order.

## Testing

```sh
npm install
npm test                    # unit tests
```

The unit tests compare the port with results computed by endf-parserpy 0.19.0
for these inputs:

- three ENDF/B-VIII.1 files, in `test/fixtures/endf`;
- 4,000 float formatting cases;
- synthetic recipes, error messages, tape and `EndfFile` operations;
- the outputs of `endf-cli`.

The library test runs the parser on every file of an ENDF library. It parses
each file, writes it, parses the output again, and compares digests of the
data, the tolerated mismatches and the written lines with those of
endf-parserpy. The digests are in
`test/library/fixtures/endf-b-viii.1.digests.json`. To run the test, download
ENDF/B-VIII.1, which has one directory per sublibrary, and set `ENDF_LIB_DIR`:

```sh
ENDF_LIB_DIR=/path/to/ENDF-B-VIII.1 npm run test:endf-library
```

The test reports one result per sublibrary. Other environment variables:

- `ENDF_LIB_FILTER`: a regular expression that selects files by their path
  relative to `ENDF_LIB_DIR`, for example `^neutrons`.
- `ENDF_LIB_WORKERS`: the number of worker threads (default: number of CPUs, at most 8).
- `ENDF_LIB_MEMORY`: a memory budget in MB for the files processed at once.
  The default is 40% of the available memory, at most 6000. The largest
  ENDF/B-VIII.1 files need about 3 GB each.
- `ENDF_LIB_DIGESTS`: another digest file, or `none` to check only that every
  file parses and round-trips. Use `none` for libraries other than ENDF/B-VIII.1.

The whole library takes about 5 minutes with 8 workers.

The scripts `scripts/oracle_*.py` regenerate the expected results with
endf-parserpy (`pip install endf-parserpy==0.19.0`). For example:

```sh
python scripts/oracle_digests.py /path/to/ENDF-B-VIII.1 test/library/fixtures/endf-b-viii.1.digests.json
```

## Releasing

Releases are staged on npm by the GitHub Actions workflow
`.github/workflows/publish.yml`, through npm trusted publishing (no npm token
is stored in GitHub). To release a new version:

```sh
npm version 0.2.0 -m "Release %s"   # sets the version, commits and tags v0.2.0
git push origin main v0.2.0
```

The workflow checks that the tag matches the version in `package.json`, builds
the package, runs the unit tests and stages the release with provenance
(`npm stage publish`). The staged version becomes installable once a
maintainer approves it on npmjs.com.

## License

MIT, like endf-parserpy; see [LICENSE](LICENSE).
