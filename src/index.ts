/**
 * endf-parserpy-ts: read, modify and write ENDF-6 formatted nuclear data
 * (a TypeScript port of endf-parserpy).
 */
export { EndfParser, EndfParserPy, arrayDictToList, normalizeSectionSelection, readLines } from "./parser.js";
export type {
  ArrayType,
  EndfParserOptions,
  ParseOptions,
  ParsingFunction,
  ParsingFuns,
  SectionSelection,
  SectionSelector,
  WriteFileOptions,
  WriteOptions,
} from "./parser.js";
export { EndfParserFactory } from "./factory.js";
export type { FactoryOptions } from "./factory.js";

export * from "./errors.js";

export { EndfDict, EndfList, EndfObject, EndfPath, EndfVariable, OccurrenceToken, PositionToken, recursiveEqualityCheck } from "./utils/accessories.js";
export type { PathElement, PathSpec } from "./utils/accessories.js";
export { EndfFloat, mathAllclose, mathIsclose } from "./utils/endfFloat.js";
export {
  ENDF6,
  TapeStructure,
  isListForm,
  sectionLabel,
  toDictForm,
  toListForm,
} from "./utils/tapeStructure.js";
export type { Material, MaterialDict, MaterialList, ParsedSection, RecipeDict, Section, TapeStructureSpec, UnparsedSection } from "./utils/tapeStructure.js";
export {
  getSection,
  insertSection,
  isSection,
  iterSections,
  listParsedSections,
  listUnparsedSections,
  locateSection,
  removeSection,
  sectionPositions,
  setSection,
} from "./utils/sections.js";
export type { SectionEntry, SectionSelectorOptions } from "./utils/sections.js";
export { getEndfValues, locate, sanitizeFieldnameTypes, showContent } from "./utils/userTools.js";
export { getDescription, insertDescription, setDescription, setLibrary, updateDirectory } from "./utils/endf6Plumbing.js";
export { compareObjects } from "./utils/debugging.js";
export type { CompareOptions } from "./utils/debugging.js";
export {
  EndfToleratedMismatchWarning,
  defaultWarningHandler,
  formatToleratedMismatches,
  groupToleratedMismatches,
} from "./utils/tolerated.js";
export type { MismatchKind, ToleratedMismatch, WarningHandler } from "./utils/tolerated.js";

export { getLayoutVersion, getRecipeDict, getTapeStructure, listEndfBuildTargets, listEndfFlavors, resolveEndfFlavor } from "./recipes/catalogue.js";
export { parseRecipe } from "./recipe/parser.js";
export { LogLevel } from "./interpreter/logging.js";
export type { Logger } from "./interpreter/logging.js";

export {
  FailedMaterial,
  iterParseTape,
  iterParseTapeFile,
  parseTape,
  parseTapeFile,
  writeTape,
  writeTapeFile,
} from "./tape/operations.js";
export type { OnError, TapeParseOptions, TapeWriteOptions } from "./tape/operations.js";
export { splitMaterials } from "./tape/splitter.js";
export { MaterialIndexEntry, TapeIndex } from "./tape/index.js";
export type { SectionIndexEntry } from "./tape/index.js";
export { EndfMaterialPath } from "./tape/address.js";
export { EndfFile, FailedSection, MaterialView } from "./tape/endfFile.js";
export type { EndfFileOptions, MaterialKey, SectionKey } from "./tape/endfFile.js";
export { checkFraming, FramingProblem } from "./tape/framing.js";
export type { FramingOptions } from "./tape/framing.js";
export { isSectionView } from "./tape/views.js";

export const VERSION = "0.19.0";
