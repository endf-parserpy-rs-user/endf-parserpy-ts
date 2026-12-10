/**
 * Exception hierarchy of endf-parserpy-ts, mirroring endf-parserpy.
 *
 * Every error defined by the library derives from {@link EndfParserpyError}.
 */

export class EndfParserpyError extends Error {
  constructor(message = "") {
    super(message);
    this.name = new.target.name;
  }
}

export class ParserException extends EndfParserpyError {}
export class StopException extends ParserException {}
export class UnexpectedControlRecordError extends ParserException {}
export class BlankLineError extends ParserException {}
export class InconsistentVariableAssignmentError extends ParserException {}
export class LoopVariableError extends ParserException {}
export class NumberMismatchError extends ParserException {}
export class MoreListElementsExpectedError extends ParserException {}
export class UnconsumedListElementsError extends ParserException {}
export class NotSectionEndError extends ParserException {}
export class UnexpectedEndOfInputError extends ParserException {}
export class InvalidIntegerError extends ParserException {}
export class InvalidFloatError extends ParserException {}
export class InconsistentSectionBracketsError extends ParserException {}
/** A character that cannot be read or written (above U+00FF, or non-ASCII when not accepted). */
export class InvalidCharacterError extends ParserException {}

export class VariableNotFoundError extends ParserException {
  varname: string;
  constructor(message = "", varname = "") {
    super(message);
    this.varname = varname;
  }
  toIndexError(): IndexVariableNotFoundError {
    return new IndexVariableNotFoundError(this.message, this.varname);
  }
}
export class IndexVariableNotFoundError extends VariableNotFoundError {}
export class UnavailableIndexError extends ParserException {}
export class VariableInDenominatorError extends ParserException {}
export class SeveralUnboundVariablesError extends ParserException {}
export class AbbreviationNameCollisionError extends ParserException {}
export class SizeMismatchError extends ParserException {}

export class MissingSectionError extends ParserException {
  sectionName: string;
  sectionType: string;
  constructor(message = "", sectionName = "", sectionType = "") {
    super(message);
    this.sectionName = sectionName;
    this.sectionType = sectionType;
  }
}

/** Error in the syntax of an ENDF recipe. */
export class RecipeSyntaxError extends EndfParserpyError {
  line: number;
  column: number;
  constructor(message: string, line = 0, column = 0) {
    super(message);
    this.line = line;
    this.column = column;
  }
}

/** Raised when an equation in a recipe cannot be solved. */
export class EquationSolveError extends EndfParserpyError {}

// ---------------------------------------------------------------- tape errors

/** Base class for all errors raised by the tape interface. */
export class TapeError extends EndfParserpyError {}
/** Raised when the structure of an ENDF tape is malformed. */
export class TapeStructureError extends TapeError {}
/** Raised when a MAT number matches several materials. */
export class AmbiguousMaterialError extends TapeError {}

/** Raised when the MF and MT numbers of a section match several sections. */
export class AmbiguousSectionError extends TapeError {
  mf: number | null;
  mt: number | null;
  positions: number[];
  constructor(
    message = "",
    opts: { mf?: number | null; mt?: number | null; positions?: number[] | null } = {},
  ) {
    super(message);
    this.mf = opts.mf ?? null;
    this.mt = opts.mt ?? null;
    this.positions = opts.positions ? [...opts.positions] : [];
  }
}

/** Raised when a section fails to parse and `onError="raise"`. */
export class SectionParseError extends TapeError {
  position: number | null;
  mat: number | null;
  mf: number | null;
  mt: number | null;
  line: number | null;
  detail: string | null;
  constructor(
    message = "",
    opts: {
      position?: number | null;
      mat?: number | null;
      mf?: number | null;
      mt?: number | null;
      line?: number | null;
      detail?: string | null;
    } = {},
  ) {
    super(message);
    this.position = opts.position ?? null;
    this.mat = opts.mat ?? null;
    this.mf = opts.mf ?? null;
    this.mt = opts.mt ?? null;
    this.line = opts.line ?? null;
    this.detail = opts.detail ?? null;
  }
}
/** Raised when an edited section fails to render to ENDF-6 text. */
export class SectionRenderError extends TapeError {}
/** Raised when the source file changed after its index was built. */
export class StaleSourceError extends TapeError {}

/** Python-like KeyError (missing key or section). */
export class KeyError extends Error {
  constructor(message = "") {
    super(message);
    this.name = "KeyError";
  }
}
/** Python-like IndexError. */
export class IndexError extends Error {
  constructor(message = "") {
    super(message);
    this.name = "IndexError";
  }
}
/** Python-like ValueError. */
export class ValueError extends Error {
  constructor(message = "") {
    super(message);
    this.name = "ValueError";
  }
}
