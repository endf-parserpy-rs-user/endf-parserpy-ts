/**
 * Recursive-descent parser of the ENDF recipe language (port of
 * endf_parserpy.recipe_parser.parser, which follows the Lark grammar of
 * endf-parserpy, including its ambiguity resolution).
 */
import { RecipeSyntaxError } from "../errors.js";
import { parseDecimalExact } from "../interpreter/rational.js";
import type {
  BoolExpr,
  CtrlSpec,
  Expr,
  FieldExpr,
  IfBranch,
  ListItem,
  Recipe,
  RecordNode,
  Stmt,
  TextPlaceholder,
  VarRef,
} from "./ast.js";
import { extend } from "../utils/arrays.js";

const NUMBER_SRC =
  "(?:(?:[0-9]+[eE][+-]?[0-9]+|(?:[0-9]+\\.(?:[0-9]+)?|\\.[0-9]+)(?:[eE][+-]?[0-9]+)?)|[0-9]+)";
const NUMBER_RE = new RegExp(NUMBER_SRC, "y");
const DESIRED_NUMBER_RE = new RegExp(NUMBER_SRC + "\\?", "y");
const NEWLINE_RE = /(?:\r?\n)+/y;
const COMMENT_RE = /(?: *#[^\n]*\r?\n)+/y;
const STOP_MESSAGE_RE = /[^"]+/y;
const TEXTLENGTH_RE = /[0-9]+/y;
const CONT_SUBTYPE_RE = /(?:CONT|HEAD)/y;
const IF_RELATION_RE = /(?:!=|==|>=|<=|>|<)/y;
const VARNAME_RE = /[A-Za-z][A-Za-z0-9_]*/y;
const MAT_SPEC_RE = /(?:[0-9]+|MAT)/y;
const MF_SPEC_RE = /(?:[0-9]+|MF)/y;
const MT_SPEC_RE = /(?:[0-9]+|MT)/y;
const FOUND_RE = /[A-Za-z0-9_.]+|\r?\n|[\s\S]/y;

const TERMINALS: Record<string, RegExp> = {
  NUMBER: NUMBER_RE,
  DESIRED_NUMBER: DESIRED_NUMBER_RE,
  NEWLINE: NEWLINE_RE,
  COMMENT: COMMENT_RE,
  STOP_MESSAGE: STOP_MESSAGE_RE,
  TEXTLENGTH: TEXTLENGTH_RE,
  CONT_SUBTYPE: CONT_SUBTYPE_RE,
  IF_RELATION: IF_RELATION_RE,
  VARNAME: VARNAME_RE,
  MAT_SPEC: MAT_SPEC_RE,
  MF_SPEC: MF_SPEC_RE,
  MT_SPEC: MT_SPEC_RE,
};

const NUMBER_START = new Set(".0123456789");
const EXPR_START = new Set("-(.0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz");

class Backtrack {}
const BACKTRACK = new Backtrack();

function match(re: RegExp, text: string, pos: number): string | null {
  re.lastIndex = pos;
  const m = re.exec(text);
  return m === null ? null : m[0];
}

/** Python's repr() of a str. */
function pyRepr(s: string): string {
  const quote = s.includes("'") && !s.includes('"') ? '"' : "'";
  let out = "";
  for (const c of s) {
    if (c === "\\") out += "\\\\";
    else if (c === "\n") out += "\\n";
    else if (c === "\r") out += "\\r";
    else if (c === "\t") out += "\\t";
    else if (c === quote) out += "\\" + c;
    else out += c;
  }
  return quote + out + quote;
}

function isSingleVar(e: Expr): boolean {
  while (e.k === "paren") e = e.e;
  return e.k === "var" || e.k === "inconsistent";
}

function annotate(expr: Expr): FieldExpr {
  let hasVar = false;
  let hasDesired = false;
  let hasInconsistent = false;
  const walk = (e: Expr): void => {
    switch (e.k) {
      case "var":
        hasVar = true;
        if (e.indices) e.indices.forEach(walk);
        break;
      case "num":
        if (e.desired) hasDesired = true;
        break;
      case "inconsistent":
        hasInconsistent = true;
        walk(e.v);
        break;
      case "neg":
      case "paren":
        walk(e.e);
        break;
      case "bin":
        walk(e.l);
        walk(e.r);
        break;
    }
  };
  walk(expr);
  return { expr, hasVar, hasDesired, hasInconsistent, singleVar: isSingleVar(expr), text: expr.text };
}

class Parser {
  private readonly text: string;
  private readonly n: number;
  private pos = 0;
  private failPos = -1;
  private failExpected = new Set<string>();
  /** tokens for the reconstruction of source texts */
  private toks: string[] = [];
  private exprNops = 0;
  private fieldsMemo: { start: number; limit: number | null; fields: FieldExpr[]; nops: number; end: number; toks: string[] } | null =
    null;

  constructor(text: string) {
    this.text = text;
    this.n = text.length;
  }

  private mark(): [number, number] {
    return [this.pos, this.toks.length];
  }
  private reset(m: [number, number]): void {
    this.pos = m[0];
    this.toks.length = m[1];
  }
  private recon(fromTok: number): string {
    return this.toks.slice(fromTok).join(" ");
  }

  private skip(pos: number): number {
    const t = this.text;
    while (pos < this.n && t.charCodeAt(pos) === 32) pos++;
    return pos;
  }

  private expect(pos: number, what: string): void {
    if (pos > this.failPos) {
      this.failPos = pos;
      this.failExpected = new Set([what]);
    } else if (pos === this.failPos) {
      this.failExpected.add(what);
    }
  }

  private peek(lit: string): boolean {
    const p = this.skip(this.pos);
    if (this.text.startsWith(lit, p)) return true;
    this.expect(p, pyRepr(lit));
    return false;
  }

  private lit(lit: string): string {
    const p = this.skip(this.pos);
    if (this.text.startsWith(lit, p)) {
      this.pos = p + lit.length;
      this.toks.push(lit);
      return lit;
    }
    this.expect(p, pyRepr(lit));
    throw BACKTRACK;
  }

  private re(ttype: string, noskip = false): string {
    const p = noskip ? this.pos : this.skip(this.pos);
    const m = match(TERMINALS[ttype]!, this.text, p);
    if (m === null) {
      this.expect(p, ttype);
      throw BACKTRACK;
    }
    this.pos = p + m.length;
    this.toks.push(m);
    return m;
  }

  private optNewline(): string | null {
    const p = this.skip(this.pos);
    const m = match(NEWLINE_RE, this.text, p);
    if (m === null) {
      this.expect(p, "NEWLINE");
      return null;
    }
    this.pos = p + m.length;
    this.toks.push(m);
    return m;
  }

  private newline(): string {
    const nl = this.optNewline();
    if (nl === null) throw BACKTRACK;
    return nl;
  }

  parse(): Recipe {
    const body = this.statements();
    const p = this.skip(this.pos);
    if (p !== this.n) {
      this.expect(p, "end of input");
      this.raiseError();
    }
    return { body, source: this.text };
  }

  private statements(): Stmt[] {
    const out: Stmt[] = [];
    for (;;) {
      if (this.optNewline() !== null) continue;
      const m = this.mark();
      try {
        const node = this.codeToken();
        if (node !== null) out.push(node);
      } catch (e) {
        if (e !== BACKTRACK) throw e;
        this.reset(m);
        break;
      }
    }
    return out;
  }

  private codeToken(): Stmt {
    const text = this.text;
    const cm = match(COMMENT_RE, text, this.pos);
    if (cm !== null) {
      this.pos += cm.length;
      this.toks.push(cm);
      return { k: "comment", comment: cm };
    }
    const p = this.skip(this.pos);
    this.expect(p, "COMMENT");
    if (text.startsWith("[", p)) {
      const node = this.recordLine();
      this.newline();
      return node;
    }
    const vm = match(VARNAME_RE, text, p);
    if (vm !== null) {
      const q = this.skip(p + vm.length);
      if (text.startsWith(":=", q)) return this.abbreviation();
    } else {
      this.expect(p, "VARNAME");
    }
    if (text.startsWith("for", p)) return this.forLoop();
    if (text.startsWith("if", p)) return this.ifClause();
    if (text.startsWith("repeat", p)) return this.repeatLoop();
    if (text.startsWith("stop", p)) {
      const node = this.stopLine();
      this.newline();
      return node;
    }
    if (text.startsWith("SEND", p)) {
      this.lit("SEND");
      this.newline();
      return { k: "send", text: "SEND" };
    }
    if (text.startsWith("(", p)) return this.section();
    for (const what of ["'['", "'for'", "'if'", "'repeat'", "'stop'", "'SEND'", "'('"]) this.expect(p, what);
    throw BACKTRACK;
  }

  private abbreviation(): Stmt {
    const t0 = this.toks.length;
    const name = this.re("VARNAME");
    this.lit(":=");
    const expr = this.expr();
    const text = this.recon(t0);
    this.newline();
    return { k: "abbrev", name, expr, text };
  }

  private section(): Stmt {
    const t0 = this.toks.length;
    this.lit("(");
    const name = this.extvarname();
    this.lit(")");
    const headText = this.recon(t0);
    this.newline();
    const body = this.statements();
    this.lit("(/");
    const tailName = this.extvarname();
    this.lit(")");
    this.newline();
    return { k: "section", name, tailName, body, headText };
  }

  private forLoop(): Stmt {
    const t0 = this.toks.length;
    this.lit("for");
    const v = this.re("VARNAME");
    this.lit("=");
    const start = this.expr();
    this.lit("to");
    const stop = this.expr();
    this.lit(":");
    const headText = this.recon(t0);
    const body = this.statements();
    this.lit("endfor");
    this.newline();
    return { k: "for", v, start, stop, body, headText };
  }

  private repeatLoop(): Stmt {
    const t0 = this.toks.length;
    this.lit("repeat");
    let v: string | null = null;
    let start: Expr | null = null;
    if (this.peek("[")) {
      this.lit("[");
      v = this.re("VARNAME");
      this.lit("=");
      start = this.expr();
      this.lit("]");
    }
    this.lit(":");
    const headText = this.recon(t0);
    const body = this.statements();
    this.lit("until");
    const until = this.disjunction();
    this.newline();
    return { k: "repeat", v, start, body, until, headText };
  }

  private ifClause(): Stmt {
    const branches: IfBranch[] = [this.ifStatement("if")];
    while (this.peek("elif")) branches.push(this.ifStatement("elif"));
    let elseBody: Stmt[] | null = null;
    if (this.peek("else:")) {
      this.lit("else:");
      elseBody = this.statements();
    }
    this.lit("endif");
    return { k: "if", branches, elseBody };
  }

  private ifStatement(keyword: string): IfBranch {
    const t0 = this.toks.length;
    this.lit(keyword);
    const t1 = this.toks.length;
    const cond = this.disjunction();
    const headText = this.recon(t1);
    void t0;
    let lookahead: Expr | null = null;
    if (this.peek("[")) {
      this.lit("[");
      this.lit("lookahead");
      this.lit("=");
      lookahead = this.expr();
      this.lit("]");
    }
    this.lit(":");
    const body = this.statements();
    return { cond, lookahead, body, headText };
  }

  private stopLine(): Stmt {
    const t0 = this.toks.length;
    this.lit("stop");
    this.lit("(");
    let message: string | null = null;
    if (this.peek('"')) {
      this.lit('"');
      message = this.re("STOP_MESSAGE", true);
      this.lit('"');
    }
    this.lit(")");
    return { k: "stop", message, text: this.recon(t0) };
  }

  private disjunction(): BoolExpr {
    const t0 = this.toks.length;
    let node = this.conjunction();
    while (this.peek("or")) {
      const save = this.mark();
      this.lit("or");
      let rhs: BoolExpr;
      try {
        rhs = this.conjunction();
      } catch (e) {
        if (e !== BACKTRACK) throw e;
        this.reset(save);
        break;
      }
      node = { k: "or", l: node, r: rhs, text: this.recon(t0) };
    }
    return node;
  }

  private conjunction(): BoolExpr {
    const t0 = this.toks.length;
    let node = this.comparison();
    while (this.peek("and")) {
      const save = this.mark();
      this.lit("and");
      let rhs: BoolExpr;
      try {
        rhs = this.comparison();
      } catch (e) {
        if (e !== BACKTRACK) throw e;
        this.reset(save);
        break;
      }
      node = { k: "and", l: node, r: rhs, text: this.recon(t0) };
    }
    return node;
  }

  private comparison(): BoolExpr {
    const start = this.mark();
    try {
      const t0 = this.toks.length;
      const l = this.expr();
      const op = this.re("IF_RELATION");
      const r = this.expr();
      return { k: "cmp", l, op, r, text: this.recon(t0) };
    } catch (e) {
      if (e !== BACKTRACK) throw e;
      this.reset(start);
    }
    this.lit("(");
    const d = this.disjunction();
    this.lit(")");
    return d;
  }

  /** Expression; `limit` bounds the number of binary operators (for record fields). */
  private expr(limit: number | null = null): Expr {
    const t0 = this.toks.length;
    const count: [number, number | null] = [0, limit];
    let node = this.addpart(count);
    const text = this.text;
    while (limit === null || count[0] < limit) {
      const p = this.skip(this.pos);
      const c = text[p];
      if (c !== "+" && c !== "-") {
        this.expect(p, "operator");
        break;
      }
      const save = this.mark();
      this.pos = p + 1;
      this.toks.push(c);
      count[0] += 1;
      let rhs: Expr;
      try {
        rhs = this.addpart(count);
      } catch (e) {
        if (e !== BACKTRACK) throw e;
        count[0] -= 1;
        this.reset(save);
        break;
      }
      node = { k: "bin", op: c, l: node, r: rhs, text: this.recon(t0) };
    }
    this.exprNops = count[0];
    return node;
  }

  private addpart(count: [number, number | null]): Expr {
    const t0 = this.toks.length;
    let node = this.mulpart();
    const text = this.text;
    const limit = count[1];
    while (limit === null || count[0] < limit) {
      const p = this.skip(this.pos);
      const c = text[p];
      if (c !== "*" && c !== "/" && c !== "%") {
        this.expect(p, "operator");
        break;
      }
      const save = this.mark();
      this.pos = p + 1;
      this.toks.push(c);
      let rhs: Expr;
      try {
        rhs = this.mulpart();
      } catch (e) {
        if (e !== BACKTRACK) throw e;
        this.reset(save);
        break;
      }
      count[0] += 1;
      node = { k: "bin", op: c, l: node, r: rhs, text: this.recon(t0) };
    }
    return node;
  }

  private mulpart(): Expr {
    const text = this.text;
    const p = this.skip(this.pos);
    const c = text[p] ?? "";
    const t0 = this.toks.length;
    if (c === "-") {
      this.lit("-");
      const e = this.mulpart();
      return { k: "neg", e, text: this.recon(t0) };
    }
    if (c === "(") {
      this.lit("(");
      const e = this.expr();
      this.lit(")");
      return { k: "paren", e, text: this.recon(t0) };
    }
    if (c !== "" && NUMBER_START.has(c)) {
      const m = match(DESIRED_NUMBER_RE, text, p) ?? match(NUMBER_RE, text, p);
      if (m === null) {
        this.expect(p, "NUMBER");
        throw BACKTRACK;
      }
      this.pos = p + m.length;
      this.toks.push(m);
      const desired = m.endsWith("?");
      const raw = desired ? m.slice(0, -1) : m;
      return {
        k: "num",
        raw,
        value: Number(raw),
        exact: parseDecimalExact(raw),
        desired,
        text: m,
      };
    }
    if (c !== "" && EXPR_START.has(c)) {
      const v = this.extvarname();
      if (this.peek("?")) {
        this.lit("?");
        return { k: "inconsistent", v, text: this.recon(t0) };
      }
      return v;
    }
    for (const what of ["NUMBER", "VARNAME", "'-'", "'('"]) this.expect(p, what);
    throw BACKTRACK;
  }

  private extvarname(): VarRef {
    const t0 = this.toks.length;
    const name = this.re("VARNAME");
    if (this.peek("[")) {
      const save = this.mark();
      try {
        this.lit("[");
        const indices = [this.expr()];
        while (this.peek(",")) {
          this.lit(",");
          indices.push(this.expr());
        }
        this.lit("]");
        return { k: "var", name, indices, text: this.recon(t0) };
      } catch (e) {
        if (e !== BACKTRACK) throw e;
        this.reset(save);
      }
    }
    return { k: "var", name, indices: null, text: name };
  }

  private exprs(num: number): FieldExpr[] {
    const out = [annotate(this.expr())];
    for (let i = 1; i < num; i++) {
      this.lit(",");
      out.push(annotate(this.expr()));
    }
    return out;
  }

  private recordLine(): RecordNode {
    const t0 = this.toks.length;
    this.lit("[");
    const mat = this.re("MAT_SPEC");
    this.lit(",");
    const mf = this.re("MF_SPEC");
    this.lit(",");
    const mt = this.re("MT_SPEC");
    this.lit("/");
    const ctrl: CtrlSpec = { mat, mf, mt };
    const start = this.mark();
    const alternatives = [
      () => this.headOrContLine(ctrl, t0),
      () => this.withRecordFields((f) => this.finishListLine(ctrl, f, t0)),
      () => this.withRecordFields((f) => this.finishTab1Line(ctrl, f, t0)),
      () => this.withRecordFields((f) => this.finishTab2Line(ctrl, f, t0)),
      () => this.textLine(ctrl, t0),
      () => this.intgLine(ctrl, t0),
      () => this.dirLine(ctrl, t0),
    ];
    for (const alt of alternatives) {
      this.reset(start);
      try {
        return alt();
      } catch (e) {
        if (e !== BACKTRACK) throw e;
      }
    }
    throw BACKTRACK;
  }

  private recordFields(limit: number | null = null): [FieldExpr[], number] {
    const start = this.pos;
    const memo = this.fieldsMemo;
    if (memo !== null && memo.start === start && memo.limit === limit) {
      this.pos = memo.end;
      extend(this.toks, memo.toks);
      return [memo.fields, memo.nops];
    }
    const tk = this.toks.length;
    const fields = this.exprs(5);
    this.lit(",");
    fields.push(annotate(this.expr(limit)));
    const nops = this.exprNops;
    this.fieldsMemo = { start, limit, fields, nops, end: this.pos, toks: this.toks.slice(tk) };
    return [fields, nops];
  }

  private withRecordFields<T>(finish: (fields: FieldExpr[]) => T): T {
    const start = this.mark();
    let limit: number | null = null;
    for (;;) {
      this.reset(start);
      const [fields, nops] = this.recordFields(limit);
      try {
        return finish(fields);
      } catch (e) {
        if (e !== BACKTRACK) throw e;
        if (nops === 0) throw e;
        limit = nops - 1;
      }
    }
  }

  private headOrContLine(ctrl: CtrlSpec, t0: number): RecordNode {
    const [fields] = this.recordFields();
    this.lit("]");
    const sub = this.re("CONT_SUBTYPE");
    return { k: sub === "HEAD" ? "head" : "cont", ctrl, fields, text: this.recon(t0) };
  }

  private optName(): VarRef | null {
    if (this.peek("(")) {
      this.lit("(");
      const name = this.extvarname();
      this.lit(")");
      return name;
    }
    return null;
  }

  private finishTab1Line(ctrl: CtrlSpec, fields: FieldExpr[], t0: number): RecordNode {
    this.lit("/");
    const xname = this.extvarname();
    this.lit("/");
    const yname = this.extvarname();
    this.lit("]");
    this.lit("TAB1");
    const tableName = this.optName();
    return { k: "tab1", ctrl, fields, xname: annotate(xname), yname: annotate(yname), tableName, text: this.recon(t0) };
  }

  private finishTab2Line(ctrl: CtrlSpec, fields: FieldExpr[], t0: number): RecordNode {
    this.lit("/");
    const nzName = this.extvarname();
    this.lit("]");
    this.lit("TAB2");
    const tableName = this.optName();
    return { k: "tab2", ctrl, fields, nzName, tableName, text: this.recon(t0) };
  }

  private finishListLine(ctrl: CtrlSpec, fields: FieldExpr[], t0: number): RecordNode {
    this.lit("/");
    const body = this.listBody(true);
    this.lit("]");
    this.lit("LIST");
    const listName = this.optName();
    return { k: "list", ctrl, fields, body, listName, text: this.recon(t0) };
  }

  private textLine(ctrl: CtrlSpec, t0: number): RecordNode {
    const fields = this.textFields();
    this.lit("]");
    this.lit("TEXT");
    return { k: "text", ctrl, fields, text: this.recon(t0) };
  }

  private intgLine(ctrl: CtrlSpec, t0: number): RecordNode {
    const fields = this.exprs(3);
    this.lit("{");
    const ndigit = this.expr();
    this.lit("}");
    this.lit("]");
    this.lit("INTG");
    return { k: "intg", ctrl, fields, ndigit, text: this.recon(t0) };
  }

  private dirLine(ctrl: CtrlSpec, t0: number): RecordNode {
    this.lit("blank");
    this.lit(",");
    this.lit("blank");
    this.lit(",");
    const fields = this.exprs(4);
    this.lit("]");
    this.lit("DIR");
    return { k: "dir", ctrl, fields, text: this.recon(t0) };
  }

  private textFields(): TextPlaceholder[] {
    const out = [this.textPlaceholder()];
    this.optNewline();
    while (this.peek(",")) {
      this.lit(",");
      this.optNewline();
      out.push(this.textPlaceholder());
      this.optNewline();
    }
    return out;
  }

  private textPlaceholder(): TextPlaceholder {
    let v: VarRef | null = null;
    let length: number | null = null;
    const p = this.skip(this.pos);
    if (match(VARNAME_RE, this.text, p) !== null) v = this.extvarname();
    else this.expect(p, "VARNAME");
    if (this.peek("{")) {
      this.lit("{");
      length = parseInt(this.re("TEXTLENGTH"), 10);
      for (;;) {
        const q = this.skip(this.pos);
        if (match(TEXTLENGTH_RE, this.text, q) === null) {
          this.expect(q, "TEXTLENGTH");
          break;
        }
        this.re("TEXTLENGTH");
      }
      this.lit("}");
    }
    return { v, length };
  }

  private listBody(toplevel = false): ListItem[] {
    const text = this.text;
    const out: ListItem[] = [];
    let nchildren = 0;
    for (;;) {
      const p = this.skip(this.pos);
      const c = text[p] ?? "";
      if (c === ",") {
        this.lit(",");
        nchildren++;
      } else if (c === "{") {
        out.push(this.listLoop());
        nchildren++;
      } else if (c === "\n" || (c === "\r" && text.startsWith("\r\n", p))) {
        this.newline();
        nchildren++;
      } else if (c !== "" && EXPR_START.has(c)) {
        if (toplevel && nchildren === 0 && text.startsWith("PADLINE", p)) {
          if (this.linePadding(p)) {
            out.push({ k: "pad" });
            nchildren++;
            continue;
          }
        }
        out.push({ k: "val", f: annotate(this.expr()) });
        nchildren++;
      } else {
        for (const what of ["','", "'{'", "NEWLINE", "expression"]) this.expect(p, what);
        break;
      }
    }
    return out;
  }

  private linePadding(p: number): boolean {
    const end = p + 7;
    const vm = match(VARNAME_RE, this.text, p);
    if (vm === null || p + vm.length !== end) return false;
    const save = this.mark();
    this.expr();
    const longer = this.pos !== end;
    this.reset(save);
    if (longer) return false;
    this.pos = end;
    this.toks.push("PADLINE");
    return true;
  }

  private listLoop(): ListItem {
    this.lit("{");
    const body = this.listBody();
    this.lit("}");
    this.lit("{");
    const t0 = this.toks.length;
    const v = this.re("VARNAME");
    this.lit("=");
    const start = this.expr();
    this.lit("to");
    const stop = this.expr();
    const headText = this.recon(t0);
    this.lit("}");
    return { k: "loop", v, start, stop, body, headText };
  }

  raiseError(): never {
    const pos = Math.max(this.failPos, 0);
    const text = this.text;
    const lineStart = text.lastIndexOf("\n", pos - 1) + 1;
    const line = text.slice(0, pos).split("\n").length;
    const col = pos - lineStart + 1;
    let found: string;
    if (pos >= this.n) found = "end of input";
    else found = pyRepr(match(FOUND_RE, text, pos)!);
    const expected = [...this.failExpected].sort();
    let lineEnd = text.indexOf("\n", pos);
    if (lineEnd === -1) lineEnd = this.n;
    const srcLine = text.slice(lineStart, lineEnd);
    const msg =
      `Invalid ENDF recipe: unexpected ${found} at line ${line}, column ${col}.\n` +
      `Expected one of: ${expected.join(", ")}\n\n    ${srcLine}\n    ${" ".repeat(col - 1)}^`;
    throw new RecipeSyntaxError(msg, line, col);
  }
}

/** Parse an ENDF recipe into its AST. Throws {@link RecipeSyntaxError} on invalid input. */
export function parseRecipe(recipe: string): Recipe {
  const parser = new Parser(recipe);
  try {
    return parser.parse();
  } catch (e) {
    if (e !== BACKTRACK) throw e;
  }
  return parser.raiseError();
}
