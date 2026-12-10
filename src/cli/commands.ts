/** The commands of endf-cli (port of endf_parserpy/cli/actions/*.py). */
import * as fs from "node:fs";
import { SectionParseError } from "../errors.js";
import type { EndfParser } from "../parser.js";
import { EndfMaterialPath } from "../tape/address.js";
import type { EndfFile, MaterialView } from "../tape/endfFile.js";
import { checkFramingAndIndex } from "../tape/framing.js";
import type { TapeIndex } from "../tape/index.js";
import { parseTapeFile, writeTapeFile, FailedMaterial } from "../tape/operations.js";
import { compareObjects } from "../utils/debugging.js";
import { insertDescription, updateDirectory } from "../utils/endf6Plumbing.js";
import { EndfToleratedMismatchWarning, formatToleratedMismatches, type ToleratedMismatch } from "../utils/tolerated.js";
import { sanitizeFieldnameTypes, showContent } from "../utils/userTools.js";
import { CommandParser } from "./argparse.js";
import { evalTreePrint, parseQuery, QuerySyntaxError, type Node } from "./matching.js";
import {
  addCommonArgs,
  cliMessage,
  exit,
  exportEndfFile,
  failOnParseError,
  formatMaterialTable,
  getEndfParser,
  glob,
  isMaterialQualified,
  isParseError,
  locatedParseError,
  openEndfFile,
  openEndfFileOrExit,
  parseErrorMessage,
  parseFailureDetail,
  parsedMaterialDict,
  print,
  printErr,
  pyErrorStr,
  pyStrRepr,
  materialLine,
  resolveMaterialPath,
  sectionLabelOf,
  sectionNames,
  selectorOf,
  type Args,
  type CliContext,
} from "./utils.js";

export interface Command {
  name: string;
  setup(parser: CommandParser): void;
  epilog?: string;
  run(ctx: CliContext, args: Args): never;
}

function backupOption(p: CommandParser): void {
  p.addOption({ flags: ["-n", "--no-backup"], dest: "no_backup", action: "store_true", help: "disable creation of backup file (suffix .bak)" });
}

function material(endfFile: EndfFile, key: string | number): MaterialView {
  return endfFile.get(key) as MaterialView;
}

function expandFiles(ctx: CliContext, patterns: string[], fail: ((msg: string) => never) | null): string[] {
  const files: string[] = [];
  for (const fp of patterns) {
    const matches = glob(fp);
    if (matches.length === 0) {
      if (fail) fail(`file ${fp} does not exist`);
      files.push(fp);
    } else files.push(...matches);
  }
  void ctx;
  return files;
}

// ---------------------------------------------------------------- list-materials

const listMaterials: Command = {
  name: "list-materials",
  setup(p) {
    addCommonArgs(p);
    p.addPositional({ dest: "file", help: "ENDF file" });
  },
  run(ctx, args) {
    const parser = getEndfParser(ctx, args);
    const endfFile = openEndfFileOrExit(ctx, this.name, args.file, parser);
    const count = endfFile.length;
    print(ctx, `${args.file}: ${count} ${count === 1 ? "material" : "materials"}`);
    print(ctx, formatMaterialTable(endfFile));
    exit(0);
  },
};

// ---------------------------------------------------------------- show

const show: Command = {
  name: "show",
  setup(p) {
    addCommonArgs(p);
    p.addPositional({ dest: "endfpath", help: "EndfPath to section or value to display" });
    p.addPositional({ dest: "file", help: "ENDF file" });
  },
  run(ctx, args) {
    const parser = getEndfParser(ctx, args);
    const endfFile = openEndfFileOrExit(ctx, this.name, args.file, parser);
    const resolved = resolveMaterialPath(ctx, endfFile, args.endfpath);
    const mp = new EndfMaterialPath(resolved);
    if (mp.depth === "mf") {
      const mat = material(endfFile, selectorOf(resolved));
      const keys = mat.sections().filter(([mf]) => mf === mp.mf);
      const names = sectionNames(keys).sort((a, b) => parseInt(a.split("/")[1]!, 10) - parseInt(b.split("/")[1]!, 10));
      const mts = names.map((n) => n.split("/")[1]);
      if (mts.length > 0) print(ctx, `  MF=${mp.mf} sections (MT): ${mts.join(", ")}`);
      else print(ctx, `  no MF=${mp.mf} section in this material`);
      exit(0);
    }
    let cont: any;
    try {
      cont = endfFile.get(resolved);
    } catch (exc) {
      printErr(ctx, `cannot access ${resolved}: ${parseErrorMessage(exc)}`);
      exit(1);
    }
    if (cont !== null && typeof cont === "object" && typeof cont.sections === "function") {
      print(ctx, materialLine(cont));
      print(ctx, "  sections (MF/MT):");
      for (const name of sectionNames(cont.sections())) print(ctx, `    ${name}`);
      exit(0);
    }
    if (cont !== null && typeof cont === "object" && typeof cont.detach === "function") cont = cont.detach();
    showContent(cont, 0, "/", (line) => print(ctx, line));
    exit(0);
  },
};

// ---------------------------------------------------------------- explain

const explain: Command = {
  name: "explain",
  setup(p) {
    addCommonArgs(p);
    p.addPositional({ dest: "endfpath", help: "EndfPath to the variable that should be explained" });
    p.addPositional({ dest: "file", help: "ENDF file" });
  },
  run(ctx, args) {
    const parser = getEndfParser(ctx, args);
    const endfFile = openEndfFileOrExit(ctx, this.name, args.file, parser);
    const resolved = resolveMaterialPath(ctx, endfFile, args.endfpath);
    const mp = new EndfMaterialPath(resolved);
    if (mp.depth === "material" || mp.depth === "mf") {
      printErr(ctx, "the explain path must address at least a section, e.g. '#0/3/2/AWR' or (single-material file) '3/2/AWR'");
      exit(1);
    }
    const parts = resolved.replace(/^\/+|\/+$/g, "").split("/");
    const nsel = mp.sectionPosition !== null ? 2 : 3;
    const sectionPath = parts.slice(0, nsel).join("/");
    let mf: number;
    let mt: number;
    try {
      endfFile.get(sectionPath);
      [mf, mt] = sectionLabelOf(endfFile, resolved);
    } catch (exc) {
      printErr(ctx, `cannot access section ${sectionPath}: ${parseErrorMessage(exc)}`);
      exit(1);
    }
    const field = mp.subpath === null ? "" : `/${mp.subpath}`;
    const text = parser.explain(`${mf}/${mt}${field}`, false);
    print(ctx, text ?? `No description for \`${mf}/${mt}${field}\` available`);
    exit(0);
  },
};

// ---------------------------------------------------------------- update-directory

const updateDirectoryCmd: Command = {
  name: "update-directory",
  setup(p) {
    addCommonArgs(p);
    backupOption(p);
    p.addPositional({ dest: "file", help: "ENDF file" });
  },
  run(ctx, args) {
    const parser = getEndfParser(ctx, args);
    const file: string = args.file;
    const endfFile = openEndfFileOrExit(ctx, this.name, file, parser);
    for (const mat of [...endfFile]) {
      if (!mat.sections().some(([mf, mt]) => mf === 1 && mt === 451)) continue;
      let matDict: any;
      try {
        matDict = mat.toTapeDict();
        matDict[1][451] = (mat.get([1, 451]) as any).detach();
        updateDirectory(matDict, { parser });
      } catch (exc) {
        if (!isParseError(exc)) throw exc;
        failOnParseError(ctx, this.name, file, locatedParseError(exc, endfFile, [mat.position]));
      }
      endfFile.set(`#${mat.position}/1/451`, matDict[1][451]);
    }
    exportEndfFile(endfFile, file, !args.no_backup);
    exit(0);
  },
};

// ---------------------------------------------------------------- insert-text

const insertText: Command = {
  name: "insert-text",
  setup(p) {
    addCommonArgs(p);
    backupOption(p);
    p.addOption({ flags: ["-l", "--line"], dest: "line", type: "int", default: 0, help: "after which line to insert the text" });
    p.addOption({
      flags: ["-m", "--material"],
      dest: "material",
      default: null,
      help: "material selector (#k, MAT or MAT#k) identifying which material to modify on a multi-material tape",
    });
    p.addPositional({ dest: "file", help: "ENDF file" });
  },
  run(ctx, args) {
    const parser = getEndfParser(ctx, args);
    const file: string = args.file;
    const endfFile = openEndfFileOrExit(ctx, this.name, file, parser);
    let mat: MaterialView;
    if (args.material === null) {
      if (endfFile.length !== 1) {
        printErr(
          ctx,
          `the file holds ${endfFile.length} materials; choose one with -m/--material (#k for tape position k, MAT or MAT#k):\n` +
            formatMaterialTable(endfFile),
        );
        exit(1);
      }
      mat = material(endfFile, 0);
    } else {
      try {
        mat = material(endfFile, args.material);
      } catch (exc) {
        printErr(ctx, `cannot select material ${pyStrRepr(args.material)}: ${pyErrorStr(exc)}`);
        exit(1);
      }
    }
    const text = ctx.io.readStdin();
    let matDict: any;
    try {
      matDict = mat.toTapeDict();
      matDict[1][451] = (mat.get([1, 451]) as any).detach();
      insertDescription(matDict, text, args.line);
      updateDirectory(matDict, { parser });
    } catch (exc) {
      if (!isParseError(exc)) throw exc;
      failOnParseError(ctx, this.name, file, locatedParseError(exc, endfFile, [mat.position]));
    }
    endfFile.set(`#${mat.position}/1/451`, matDict[1][451]);
    exportEndfFile(endfFile, file, !args.no_backup);
    exit(0);
  },
};

// ---------------------------------------------------------------- remove-material

const removeMaterial: Command = {
  name: "remove-material",
  setup(p) {
    addCommonArgs(p);
    backupOption(p);
    p.addPositional({ dest: "material", help: "material selector (#k or MAT#k) of the material to remove" });
    p.addPositional({ dest: "file", nargs: "+", help: "tape file(s) the material is removed from" });
  },
  run(ctx, args) {
    const fail: (message: string) => never = (message) => {
      printErr(ctx, `remove-material: ${message}`);
      exit(1);
    };
    const parser = getEndfParser(ctx, args);
    const selector: string = args.material;
    for (const file of expandFiles(ctx, args.file, fail)) {
      let endfFile: EndfFile;
      try {
        endfFile = openEndfFile(file, parser);
      } catch (exc) {
        fail(`cannot read ${file}: ${pyErrorStr(exc)}`);
      }
      const resolved = resolveMaterialPath(ctx, endfFile, selector);
      if (new EndfMaterialPath(resolved).depth !== "material") {
        fail(`the selector ${pyStrRepr(selector)} must select a whole material (e.g. '#0' or '2925#0'), not a section`);
      }
      let position = 0;
      let mat: number | null = null;
      try {
        const m = material(endfFile, resolved);
        position = m.position;
        mat = m.mat;
        endfFile.delete(resolved);
      } catch (exc) {
        fail(`cannot remove material ${pyStrRepr(selector)} from ${file}: ${pyErrorStr(exc)}`);
      }
      exportEndfFile(endfFile, file, !args.no_backup);
      print(ctx, `removed material #${position} (MAT ${mat}) from ${file}`);
    }
    exit(0);
  },
};

// ---------------------------------------------------------------- insert-material

const insertMaterial: Command = {
  name: "insert-material",
  setup(p) {
    addCommonArgs(p);
    backupOption(p);
    p.addOption({
      flags: ["--source-path"],
      dest: "source_path",
      required: true,
      help: "required: material selector (#k or MAT#k) of the material to insert from the source file",
    });
    p.addOption({
      flags: ["--after"],
      dest: "after",
      default: null,
      help: "material selector (#k or MAT#k) in the target after which the material is inserted; if omitted, the material is appended at the end of the tape",
    });
    p.addPositional({ dest: "sourcefile", help: "file the material is taken from" });
    p.addPositional({ dest: "destfile", nargs: "+", help: "tape file(s) the material is inserted into" });
  },
  run(ctx, args) {
    const fail: (message: string) => never = (message) => {
      printErr(ctx, `insert-material: ${message}`);
      exit(1);
    };
    const view = (endfFile: EndfFile, spec: string, role: string): MaterialView => {
      const resolved = resolveMaterialPath(ctx, endfFile, spec);
      if (new EndfMaterialPath(resolved).depth !== "material") {
        fail(`the ${role} path ${pyStrRepr(spec)} must select a whole material (e.g. '#0' or '2925#0'), not a section`);
      }
      try {
        return material(endfFile, resolved);
      } catch (exc) {
        fail(`cannot select the ${role} material ${pyStrRepr(spec)}: ${pyErrorStr(exc)}`);
      }
    };
    const parser = getEndfParser(ctx, args);
    const destfiles = expandFiles(ctx, args.destfile, fail);
    let source: EndfFile;
    try {
      source = openEndfFile(args.sourcefile, parser);
    } catch (exc) {
      fail(`cannot read source file ${args.sourcefile}: ${pyErrorStr(exc)}`);
    }
    const sourceMaterial = view(source, args.source_path, "source");
    const materialDict = sourceMaterial.toTapeDict() as any;
    const { mat, za, awr } = sourceMaterial;
    for (const outfile of destfiles) {
      let dest: EndfFile;
      try {
        dest = openEndfFile(outfile, parser);
      } catch (exc) {
        fail(`cannot read target file ${outfile}: ${pyErrorStr(exc)}`);
      }
      let afterPos: number | null = null;
      if (args.after !== null) afterPos = view(dest, args.after, "target").position;
      try {
        dest.appendMaterial(materialDict, { mat: mat!, za, awr });
      } catch (exc) {
        fail(`cannot insert the material into ${outfile}: ${pyErrorStr(exc)}`);
      }
      if (afterPos !== null) {
        const newIndex = dest.length - 1;
        const order = [...Array(afterPos + 1).keys(), newIndex];
        for (let i = afterPos + 1; i < newIndex; i++) order.push(i);
        dest.reorder(order);
      }
      exportEndfFile(dest, outfile, !args.no_backup);
    }
    exit(0);
  },
};

// ---------------------------------------------------------------- replace

type Kind = "material" | "mf" | "section" | "field";

const replace: Command = {
  name: "replace",
  setup(p) {
    addCommonArgs(p);
    backupOption(p);
    p.addOption({
      flags: ["--source-path"],
      dest: "source_path",
      default: null,
      help: "path to the object in the source file, when it differs from the target path (e.g. a different material selector); defaults to the target path",
    });
    p.addPositional({ dest: "endfpath", help: "path to the object in the target file; also used for the source file unless --source-path is given" });
    p.addPositional({ dest: "sourcefile", help: "file from which object should be retrieved" });
    p.addPositional({ dest: "destfile", nargs: "+", help: "file(s) in which information should be inserted/replaced" });
  },
  run(ctx, args) {
    const fail: (message: string) => never = (message) => {
      printErr(ctx, `replace: ${message}`);
      exit(1);
    };
    const isFieldPath = (raw: string): boolean => {
      let r = String(raw).trim().replace(/^\/+|\/+$/g, "");
      try {
        if (!isMaterialQualified(r)) r = `#0/${r}`;
        return new EndfMaterialPath(r).depth === "field";
      } catch {
        return false;
      }
    };
    const kindOf = (p: string): Kind => new EndfMaterialPath(p).depth as Kind;
    const location = (mf: number | null, mt: number | null): string => (mt === null ? `MF=${mf}` : `MF=${mf}/MT=${mt}`);
    const labelOf = (endfFile: EndfFile, resolved: string, kind: Kind): [number | null, number | null] => {
      if (kind === "section" || kind === "field") return sectionLabelOf(endfFile, resolved);
      const mp = new EndfMaterialPath(resolved);
      return [mp.mf, mp.mt];
    };
    const open = (file: string, parser: EndfParser, role: string): EndfFile => {
      try {
        return openEndfFile(file, parser);
      } catch (exc) {
        fail(`cannot read ${role} file ${file}: ${parseErrorMessage(exc)}`);
      }
    };
    const extract = (endfFile: EndfFile, resolved: string, kind: Kind): any => {
      if (kind === "material" || kind === "mf") {
        const mat = material(endfFile, selectorOf(resolved));
        const scope = new EndfMaterialPath(resolved).mf;
        const sections = mat
          .sections()
          .map(([mf, mt], position) => [mf, mt, position] as const)
          .filter(([mf]) => scope === null || mf === scope)
          .map(([mf, mt, position]) => [mf, mt, (mat.get(`#${position}`) as any).detach()]);
        if (kind === "mf" && sections.length === 0) fail(`the source has no MF=${scope} section to copy`);
        return sections;
      }
      let obj = endfFile.get(resolved);
      if (obj !== null && typeof obj === "object" && typeof obj.detach === "function") obj = obj.detach();
      return obj;
    };
    const hasRepeats = (labels: [number, number][]): boolean => new Set(labels.map((l) => l.join("/"))).size !== labels.length;
    const install = (endfFile: EndfFile, resolved: string, kind: Kind, obj: any): void => {
      if (kind === "section" || kind === "field") {
        endfFile.set(resolved, obj);
        return;
      }
      const mat = material(endfFile, selectorOf(resolved));
      const scope = new EndfMaterialPath(resolved).mf;
      const keys = mat.sections();
      const covered = keys.map((k, position) => [k, position] as const).filter(([[mf]]) => scope === null || mf === scope).map(([, position]) => position);
      const sourceLabels: [number, number][] = obj.map(([mf, mt]: [number, number]) => [mf, mt]);
      const targetLabels = covered.map((position) => keys[position]!);
      if (!(hasRepeats(sourceLabels) || hasRepeats(targetLabels))) {
        for (const [mf, mt, section] of obj) mat.set([mf, mt], section);
        const src = new Set(sourceLabels.map((l) => l.join("/")));
        for (const [mf, mt] of targetLabels) if (!src.has(`${mf}/${mt}`)) mat.delete([mf, mt]);
        return;
      }
      const first = covered.length > 0 ? covered[0]! : null;
      for (const position of [...covered].reverse()) mat.delete(`#${position}`);
      obj.forEach(([, , section]: [number, number, any], i: number) => mat.insertSection(section, first === null ? null : first + i));
    };
    const checkSameMat = (source: EndfFile, srcResolved: string, dest: EndfFile, dstResolved: string, outfile: string): void => {
      let srcMat: number | null;
      let dstMat: number | null;
      try {
        srcMat = material(source, selectorOf(srcResolved)).mat;
        dstMat = material(dest, selectorOf(dstResolved)).mat;
      } catch {
        return;
      }
      if (srcMat !== dstMat) {
        fail(
          `the source material has MAT=${srcMat} but the target material in ${outfile} has MAT=${dstMat}; the copied sections keep their MAT number and all sections of a material must have the same MAT number, so sections can only be replaced between materials with the same MAT number`,
        );
      }
    };

    const targetPath: string = args.endfpath;
    const sourcePath: string = args.source_path ?? targetPath;
    const override: Args = { ignore_zero_mismatch: args.ignore_zero_mismatch ?? false, ignore_send_records: true, ignore_missing_tpid: true };
    if (isFieldPath(targetPath) || isFieldPath(sourcePath)) override.preserve_value_strings = true;
    const parser = getEndfParser(ctx, args, override);
    const destfiles = expandFiles(ctx, args.destfile, fail);

    const source = open(args.sourcefile, parser, "source");
    const srcResolved = resolveMaterialPath(ctx, source, sourcePath);
    let sourceKind: Kind;
    let obj: any;
    try {
      sourceKind = kindOf(srcResolved);
      obj = extract(source, srcResolved, sourceKind);
    } catch (exc) {
      fail(`cannot read ${srcResolved} from ${args.sourcefile}: ` + parseErrorMessage(exc));
    }
    for (const outfile of destfiles) {
      const dest = open(outfile, parser, "target");
      const dstResolved = resolveMaterialPath(ctx, dest, targetPath);
      let targetKind: Kind;
      try {
        targetKind = kindOf(dstResolved);
      } catch (exc) {
        fail(`invalid target path ${dstResolved}: ${pyErrorStr(exc)}`);
      }
      if (targetKind !== sourceKind) {
        fail(`the source path addresses a ${sourceKind} but the target path addresses a ${targetKind}; both must address the same kind of object`);
      }
      let srcLabel: [number | null, number | null];
      let dstLabel: [number | null, number | null];
      try {
        srcLabel = labelOf(source, srcResolved, sourceKind);
        dstLabel = labelOf(dest, dstResolved, targetKind);
      } catch (exc) {
        fail(`cannot resolve the sections the paths address: ${pyErrorStr(exc)}`);
      }
      if (srcLabel[0] !== dstLabel[0] || srcLabel[1] !== dstLabel[1]) {
        fail(
          `the source addresses ${location(...srcLabel)} but the target addresses ${location(...dstLabel)}; a section or MF file must be copied to the same MF/MT, since it carries its own MF/MT in its records`,
        );
      }
      if (sourceKind !== "field") checkSameMat(source, srcResolved, dest, dstResolved, outfile);
      try {
        install(dest, dstResolved, targetKind, obj);
      } catch (exc) {
        fail(`cannot write ${dstResolved} in ${outfile}: ` + parseErrorMessage(exc));
      }
      try {
        exportEndfFile(dest, outfile, !args.no_backup);
      } catch (exc) {
        if (exc instanceof Error && /ValueError|SectionRenderError/.test(exc.name)) fail(`cannot write ${outfile}: ${exc.message}`);
        throw exc;
      }
    }
    exit(0);
  },
};

// ---------------------------------------------------------------- convert

/** JSON with the layout of Python's json.dump (separators ", " and ": " without indent). */
export function pyJsonDump(value: unknown, indent: number | null): string {
  const enc = (v: any, level: number): string => {
    if (v !== null && typeof v === "object" && !Array.isArray(v) && typeof v.valueOf === "function" && typeof v.valueOf() === "number") v = v.valueOf();
    if (v === null || v === undefined) return "null";
    if (typeof v === "boolean") return v ? "true" : "false";
    if (typeof v === "number") return Number.isNaN(v) ? "NaN" : v === Infinity ? "Infinity" : v === -Infinity ? "-Infinity" : String(v);
    if (typeof v === "string") return JSON.stringify(v).replace(/[\u007f-￿]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
    const items: string[] = Array.isArray(v) ? v.map((x) => enc(x, level + 1)) : Object.entries(v).map(([k, x]) => `${enc(k, level + 1)}: ${enc(x, level + 1)}`);
    const [open, close] = Array.isArray(v) ? ["[", "]"] : ["{", "}"];
    if (items.length === 0) return open + close;
    if (indent === null) return open + items.join(", ") + close;
    const pad = "\n" + " ".repeat(indent * (level + 1));
    return open + pad + items.join("," + pad) + "\n" + " ".repeat(indent * level) + close;
  };
  return enc(value, 0);
}

const convert: Command = {
  name: "convert",
  setup(p) {
    addCommonArgs(p);
    p.addPositional({ dest: "sourcefile", help: "file that should be converted" });
    p.addPositional({ dest: "destfile", help: "new file with the desired format" });
    p.addOption({ flags: ["--indent"], dest: "indent", type: "int", nargs: "?", help: "Indent used for JSON output formatting" });
    p.addOption({ flags: ["--to"], dest: "to", choices: ["endf", "json"], required: true, help: "Destination file format" });
  },
  run(ctx, args) {
    const parser = getEndfParser(ctx, args);
    const sourcefile: string = args.sourcefile;
    const destfile: string = args.destfile;
    if (!fs.existsSync(sourcefile) || !fs.statSync(sourcefile).isFile()) {
      print(ctx, `File ${sourcefile} does not exist`);
      exit(1);
    }
    if (fs.existsSync(destfile) && fs.statSync(destfile).isFile()) {
      print(ctx, `The destination file ${destfile} already exists. Aborting.`);
      exit(1);
    }
    if (args.to === "endf") {
      const data = JSON.parse(fs.readFileSync(sourcefile, "utf8").replace(/\bNaN\b/g, "null"));
      const materials = Array.isArray(data) ? data : [data];
      for (const m of materials) {
        if (Array.isArray(m)) {
          for (const section of m) if (section !== null && typeof section === "object" && !Array.isArray(section)) sanitizeFieldnameTypes(section);
        } else sanitizeFieldnameTypes(m);
      }
      writeTapeFile(materials, destfile, { parser });
      exit(0);
    }
    let materials: any[];
    try {
      materials = parseTapeFile(sourcefile, { parser, onError: "raise" });
    } catch (exc) {
      let located: unknown = exc;
      try {
        located = locatedParseError(exc, openEndfFile(sourcefile, parser));
      } catch {
        /* keep the error */
      }
      failOnParseError(ctx, this.name, sourcefile, located);
    }
    const payload = materials.length === 1 && !Array.isArray(materials[0]) && !(materials[0] instanceof FailedMaterial) ? materials[0] : materials;
    fs.writeFileSync(destfile, pyJsonDump(payload, args.indent ?? null), "utf8");
    exit(0);
  },
};

// ---------------------------------------------------------------- compare

const compare: Command = {
  name: "compare",
  epilog: "exit status: 0 if the files are equal, 1 if they differ, 2 if a file cannot be read or parsed",
  setup(p) {
    addCommonArgs(p);
    p.addOption({ flags: ["--atol"], dest: "atol", type: "float", default: 1e-8, help: "absolute tolerance" });
    p.addOption({ flags: ["--rtol"], dest: "rtol", type: "float", default: 1e-6, help: "relative tolerance" });
    p.addPositional({ dest: "files", nargs: 2, help: "files for comparison" });
  },
  run(ctx, args) {
    const EXIT_ERROR = 2;
    const parser = getEndfParser(ctx, args);
    const files: string[] = args.files;
    const atol: number = args.atol;
    const rtol: number = args.rtol;
    const out = (line: string): void => print(ctx, line);
    const parsed = <T>(get: () => T, file: string): T => {
      try {
        return get();
      } catch (exc) {
        if (!isParseError(exc)) throw exc;
        failOnParseError(ctx, "compare", file, exc, EXIT_ERROR);
      }
    };
    const sectionKeys = (m: MaterialView): [number, number, number][] => {
      const seen = new Map<string, number>();
      return m.sections().map(([mf, mt]) => {
        const k = seen.get(`${mf}/${mt}`) ?? 0;
        seen.set(`${mf}/${mt}`, k + 1);
        return [mf, mt, k];
      });
    };
    const compareMaterials = (m1: MaterialView, m2: MaterialView): boolean => {
      const keys1 = sectionKeys(m1);
      const keys2 = sectionKeys(m2);
      const repeated = new Set([...keys1, ...keys2].filter(([, , k]) => k > 0).map(([mf, mt]) => `${mf}/${mt}`));
      const id = (k: [number, number, number]): string => k.join("/");
      const set1 = new Set(keys1.map(id));
      const set2 = new Set(keys2.map(id));
      const name = ([mf, mt, k]: [number, number, number]): string => (repeated.has(`${mf}/${mt}`) ? `${mf}/${mt}#${k}` : `${mf}/${mt}`);
      let isEqual = true;
      if (repeated.size === 0) {
        isEqual = compareObjects(
          parsed(() => parsedMaterialDict(m1), files[0]!),
          parsed(() => parsedMaterialDict(m2), files[1]!),
          { atol, rtol, failOnDiff: false, print: out },
        );
      } else {
        for (const key of keys1) {
          if (!set2.has(id(key))) {
            print(ctx, `unpaired: section ${name(key)} only in ${files[0]}`);
            isEqual = false;
            continue;
          }
          const same = compareObjects(
            parsed(() => (m1.get(key) as any).detach(), files[0]!),
            parsed(() => (m2.get(key) as any).detach(), files[1]!),
            { atol, rtol, failOnDiff: false, print: out, curpath: `/${name(key)}` },
          );
          isEqual = isEqual && same;
        }
        for (const key of keys2) {
          if (!set1.has(id(key))) {
            print(ctx, `unpaired: section ${name(key)} only in ${files[1]}`);
            isEqual = false;
          }
        }
      }
      const order1 = keys1.filter((k) => set2.has(id(k)));
      const order2 = keys2.filter((k) => set1.has(id(k)));
      if (order1.map(id).join(",") !== order2.map(id).join(",")) {
        print(ctx, `section order differs: ${files[0]} has ${order1.map(name).join(", ")}; ${files[1]} has ${order2.map(name).join(", ")}`);
        isEqual = false;
      }
      return isEqual;
    };
    const f1 = openEndfFileOrExit(ctx, this.name, files[0]!, parser, EXIT_ERROR, { onError: "raise" });
    const f2 = openEndfFileOrExit(ctx, this.name, files[1]!, parser, EXIT_ERROR, { onError: "raise" });
    // pair the materials by MAT number and occurrence
    const byMat = (f: EndfFile): Map<number | null, MaterialView[]> => {
      const m = new Map<number | null, MaterialView[]>();
      for (const v of f) {
        if (!m.has(v.mat)) m.set(v.mat, []);
        m.get(v.mat)!.push(v);
      }
      return m;
    };
    const b1 = byMat(f1);
    const b2 = byMat(f2);
    const pairs: [MaterialView, MaterialView][] = [];
    const unpaired1: MaterialView[] = [];
    const unpaired2: MaterialView[] = [];
    for (const [mat, ms1] of b1) {
      const ms2 = b2.get(mat) ?? [];
      const n = Math.min(ms1.length, ms2.length);
      for (let k = 0; k < n; k++) pairs.push([ms1[k]!, ms2[k]!]);
      unpaired1.push(...ms1.slice(n));
      unpaired2.push(...ms2.slice(n));
    }
    for (const [mat, ms2] of b2) if (!b1.has(mat)) unpaired2.push(...ms2);
    const annotate = f1.length > 1 || f2.length > 1;
    let allEqual = true;
    for (const [m1, m2] of pairs) {
      if (annotate) print(ctx, `=== comparing #${m1.position} (MAT ${m1.mat}) <-> #${m2.position} (MAT ${m2.mat}) ===`);
      if (!compareMaterials(m1, m2)) allEqual = false;
    }
    for (const m of unpaired1) print(ctx, `unpaired: #${m.position} (MAT ${m.mat}) only in ${files[0]}`);
    for (const m of unpaired2) print(ctx, `unpaired: #${m.position} (MAT ${m.mat}) only in ${files[1]}`);
    exit(allEqual && unpaired1.length === 0 && unpaired2.length === 0 ? 0 : 1);
  },
};

// ---------------------------------------------------------------- match

const PATH_WITHOUT_SLASH = /(?:^|[\s(!&|<>=])[A-Za-z0-9_*]+\//;

function queryError(expr: string, exc: unknown): string {
  let what: string;
  let column: number | null = null;
  let tokenType: string | null = null;
  if (exc instanceof QuerySyntaxError) {
    column = exc.column;
    tokenType = exc.token?.type ?? null;
    if (exc.token !== null && exc.token.type === "$END") {
      what = "unexpected end of the query";
      column = expr.trimEnd().length + 1;
    } else if (exc.token !== null) what = `unexpected ${pyStrRepr(exc.token.value)} at column ${column}`;
    else what = `unexpected character ${pyStrRepr(exc.char ?? "")} at column ${column}`;
  } else what = (exc instanceof Error ? exc.message : String(exc)).trim().split("\n")[0]!;
  const lines = [`invalid query ${pyStrRepr(expr)}: ${what}`];
  if (column !== null && column > 0 && !expr.includes("\n")) {
    lines.push(`  ${expr}`);
    lines.push("  " + " ".repeat(column - 1) + "^");
  }
  if (PATH_WITHOUT_SLASH.test(expr) || tokenType === "PATH_ELEMENT") {
    lines.push("the EndfPaths in a query must start with /, e.g. /3/1/ZA instead of 3/1/ZA");
  }
  return lines.join("\n");
}

const match: Command = {
  name: "match",
  epilog: "exit status: 0 if at least one material matched, 1 if none did, 2 if the query is invalid or a file or material could not be parsed",
  setup(p) {
    addCommonArgs(p);
    p.addPositional({ dest: "files", nargs: "+", help: "files to match" });
    p.addOption({ flags: ["--query", "-q"], dest: "query", help: "search expression, e.g. '/3/1/ZA >= 26056'; the EndfPaths in it start with /" });
  },
  run(ctx, args) {
    const EXIT_ERROR = 2;
    const expr: string | null = args.query;
    if (expr === null) {
      printErr(ctx, "match: no query given; use --query, e.g. --query '/3/1/ZA >= 26056'");
      exit(EXIT_ERROR);
    }
    let tree: Node;
    try {
      tree = parseQuery(expr);
    } catch (exc) {
      printErr(ctx, `match: ${queryError(expr, exc)}`);
      exit(EXIT_ERROR);
    }
    const parser = getEndfParser(ctx, args);
    let anyFailed = false;
    let anyMatch = false;
    for (const file of expandFiles(ctx, args.files, null)) {
      let endfFile: EndfFile;
      try {
        endfFile = openEndfFile(file, parser, { onError: "raise" });
      } catch (exc) {
        anyFailed = true;
        printErr(ctx, `parsing failed: ${file}: ${parseErrorMessage(exc)}`);
        continue;
      }
      const multi = endfFile.length > 1;
      for (const m of endfFile) {
        const label = multi ? `${file} (material #${m.position}, MAT ${m.mat})` : file;
        let data: any;
        try {
          data = parsedMaterialDict(m);
        } catch (exc) {
          anyFailed = true;
          printErr(ctx, `parsing failed: ${label}: ${parseErrorMessage(exc)}`);
          continue;
        }
        if (evalTreePrint(tree, data, { filename: label, print: "match", out: (l) => print(ctx, l) })) anyMatch = true;
      }
    }
    exit(anyFailed ? EXIT_ERROR : anyMatch ? 0 : 1);
  },
};

// ---------------------------------------------------------------- validate

const STRICT_DEFAULT_ARGS: Args = {
  ignore_number_mismatch: false,
  ignore_zero_mismatch: false,
  ignore_varspec_mismatch: false,
  accept_spaces: false,
  ignore_blank_lines: false,
  ignore_send_records: false,
  ignore_missing_tpid: false,
  accept_nan_inf: false,
  accept_d_exponent: false,
  accept_non_ascii: false,
};

const MAX_FRAMING_PROBLEMS = 10;

const validate: Command = {
  name: "validate",
  setup(p) {
    addCommonArgs(p, STRICT_DEFAULT_ARGS);
    p.addPositional({ dest: "files", nargs: "+", help: "files for validation" });
  },
  run(ctx, args) {
    // the tolerated mismatches of the section being parsed go to `sink`
    let sink: ToleratedMismatch[] | null = null;
    const vctx: CliContext = {
      io: ctx.io,
      onWarning: (w) => {
        if (sink !== null) sink.push(...w.mismatches);
        else ctx.onWarning(w);
      },
    };
    const parser = getEndfParser(vctx, args);
    const files = expandFiles(ctx, args.files, null);

    const framingDetail = (file: string): [string | null, TapeIndex | null] => {
      const o = parser.readOpts;
      let problems;
      let index: TapeIndex | null;
      try {
        [problems, index] = checkFramingAndIndex(file, {
          ignoreSendRecords: Boolean(o.ignoreSendRecords),
          ignoreBlankLines: Boolean(o.ignoreBlankLines),
          ignoreMissingTpid: Boolean(o.ignoreMissingTpid),
          acceptNonAscii: Boolean(o.acceptNonAscii),
          acceptSpaces: Boolean(o.acceptSpaces),
          acceptDExponent: Boolean(o.acceptDExponent),
          tapeStructure: parser.tapeStructure,
        });
      } catch (exc) {
        if ((exc as NodeJS.ErrnoException)?.code !== undefined) return [null, null];
        throw exc;
      }
      if (problems.length === 0) return [null, index];
      const lines = problems.slice(0, MAX_FRAMING_PROBLEMS).map(String);
      const more = problems.length - MAX_FRAMING_PROBLEMS;
      if (more > 0) lines.push(`... and ${more} more`);
      return ["framing records (SEND/FEND/MEND/TEND):\n" + lines.join("\n"), index];
    };

    const validateSections = (file: string, index: TapeIndex | null, tolerated: Map<string, [number[], ToleratedMismatch[]]>): [boolean, string | null] => {
      let endfFile: EndfFile;
      try {
        endfFile = openEndfFile(file, parser, { onError: "raise", ...(index !== null ? { index } : {}) });
      } catch (exc) {
        return [false, pyErrorStr(exc)];
      }
      const multi = endfFile.length > 1;
      for (const m of endfFile) {
        const keys = m.sections();
        for (let k = 0; k < keys.length; k++) {
          const [mf, mt] = keys[k]!;
          const caught: ToleratedMismatch[] = [];
          sink = caught;
          try {
            m.get(`#${k}`);
          } catch (exc) {
            const prefix = multi ? `material #${m.position} (MAT ${m.mat}), ` : "";
            return [false, `${prefix}section MF=${mf}/MT=${mt}:\n${parseFailureDetail(exc)}`];
          } finally {
            sink = null;
          }
          if (caught.length > 0) tolerated.set(`${m.position}/${mf}/${mt}`, [[m.position, mf, mt], caught]);
        }
      }
      return [true, null];
    };

    let anyFailed = false;
    const statusList: [string, string][] = [];
    for (const file of files) {
      const tolerated = new Map<string, [number[], ToleratedMismatch[]]>();
      const [framing, index] = framingDetail(file);
      let [ok, detail] = validateSections(file, index, tolerated);
      if (framing !== null) {
        detail = detail === null ? framing : framing + "\n\n" + detail;
        ok = false;
      }
      let status = ok ? "ok" : "failed";
      if (!ok) {
        anyFailed = true;
        print(ctx, "\n" + "=".repeat(80));
        print(ctx, `  Validation of ${file} failed for the following reason:\n`);
        print(ctx, cliMessage(detail ?? ""));
      } else {
        const entries = [...tolerated.values()].sort(([a], [b]) => a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!);
        const mismatches = entries.flatMap(([, ms]) => ms);
        if (mismatches.length > 0) {
          print(ctx, "\n" + "=".repeat(80));
          print(ctx, `  Validation of ${file} passed with mismatches tolerated by the options:\n`);
          print(ctx, formatToleratedMismatches(mismatches));
          status += ` (${mismatches.length} tolerated mismatch${mismatches.length !== 1 ? "es" : ""})`;
        }
      }
      statusList.push([file, status]);
    }
    print(ctx, "\n========== VALIDATION SUMMARY ==========");
    for (const [file, status] of statusList) print(ctx, `${status} - ${file}`);
    exit(anyFailed ? 1 : 0);
  },
};

export const COMMANDS: readonly Command[] = [
  compare,
  convert,
  validate,
  replace,
  show,
  listMaterials,
  updateDirectoryCmd,
  insertText,
  insertMaterial,
  removeMaterial,
  explain,
  match,
];

export { EndfToleratedMismatchWarning, SectionParseError };
