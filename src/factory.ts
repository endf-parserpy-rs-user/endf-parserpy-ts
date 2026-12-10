/**
 * Creation of parsers (port of `EndfParserFactory`). endf-parserpy offers
 * a Python and a compiled C++ parser; this package has one parser,
 * {@link EndfParser}, which `create` returns for `select: "fastest"` and
 * `select: "python"`.
 */
import { EndfParser, type EndfParserOptions } from "./parser.js";

export interface FactoryOptions extends EndfParserOptions {
  /** "fastest" (default), "python" or "cpp" (not available in this package) */
  select?: "fastest" | "python" | "cpp";
  /** only supported by the C++ parser of endf-parserpy; must be false */
  validateControlRecords?: boolean;
  /** accepted for compatibility, without effect */
  warnSlow?: boolean;
  /** accepted for compatibility, without effect */
  requireCompat?: boolean;
}

export class EndfParserFactory {
  static create(options: FactoryOptions = {}): EndfParser {
    const { select = "fastest", validateControlRecords = false, warnSlow: _w, requireCompat: _r, ...parserOptions } = options;
    if (!["fastest", "python", "cpp"].includes(select)) {
      throw new RangeError("value of `select` argument must be one of `python`, `cpp`, `fastest`");
    }
    if (select === "cpp") {
      throw new Error("the C++ parser of endf-parserpy is not available in endf-parserpy-ts; use select: \"fastest\" or \"python\"");
    }
    if (validateControlRecords) {
      throw new RangeError(
        "`validateControlRecords` expected to be false for Python parser but received validateControlRecords=true.",
      );
    }
    return new EndfParser(parserOptions);
  }
}
