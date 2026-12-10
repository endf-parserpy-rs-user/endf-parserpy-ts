/**
 * Abstract syntax tree of ENDF recipes.
 *
 * Every node carries `text`, the reconstruction of its source from its
 * tokens (joined by single blanks), used in log and error messages.
 */
import type { Num } from "../interpreter/rational.js";

/** A variable reference with optional indices, e.g. `X`, `E[i]`, `A[i,j]`. */
export interface VarRef {
  k: "var";
  name: string;
  indices: Expr[] | null;
  text: string;
}

export interface NumberLit {
  k: "num";
  /** literal as written (without `?`) */
  raw: string;
  /** value as Python evaluates a NUMBER token: int if only digits, else float */
  value: number;
  /** exact value of the decimal literal */
  exact: Num;
  /** a desired number, written with a trailing `?` */
  desired: boolean;
  text: string;
}

/** `VAR?`: a variable whose value may be inconsistent with an earlier one. */
export interface InconsistentVar {
  k: "inconsistent";
  v: VarRef;
  text: string;
}

export interface NegExpr {
  k: "neg";
  e: Expr;
  text: string;
}

export interface BinExpr {
  k: "bin";
  op: "+" | "-" | "*" | "/" | "%";
  l: Expr;
  r: Expr;
  text: string;
}

/** A parenthesized expression (transparent for evaluation). */
export interface ParenExpr {
  k: "paren";
  e: Expr;
  text: string;
}

export type Expr = VarRef | NumberLit | InconsistentVar | NegExpr | BinExpr | ParenExpr;

/** Annotations of an expression used as a record field. */
export interface FieldExpr {
  expr: Expr;
  /** contains a VarRef */
  hasVar: boolean;
  /** contains a desired number `x?` */
  hasDesired: boolean;
  /** contains an inconsistent varspec `VAR?` */
  hasInconsistent: boolean;
  /** the expression is a single variable (possibly in parentheses) */
  singleVar: boolean;
  /** reconstructed source text */
  text: string;
}

export interface CtrlSpec {
  mat: string;
  mf: string;
  mt: string;
}

export interface HeadOrContRecord {
  k: "head" | "cont";
  ctrl: CtrlSpec;
  fields: FieldExpr[];
  text: string;
}

export interface TextPlaceholder {
  v: VarRef | null;
  length: number | null;
}

export interface TextRecord {
  k: "text";
  ctrl: CtrlSpec;
  fields: TextPlaceholder[];
  text: string;
}

export interface DirRecord {
  k: "dir";
  ctrl: CtrlSpec;
  fields: FieldExpr[];
  text: string;
}

export interface IntgRecord {
  k: "intg";
  ctrl: CtrlSpec;
  fields: FieldExpr[];
  ndigit: Expr;
  text: string;
}

export interface Tab1Record {
  k: "tab1";
  ctrl: CtrlSpec;
  fields: FieldExpr[];
  xname: FieldExpr;
  yname: FieldExpr;
  tableName: VarRef | null;
  text: string;
}

export interface Tab2Record {
  k: "tab2";
  ctrl: CtrlSpec;
  fields: FieldExpr[];
  nzName: VarRef;
  tableName: VarRef | null;
  text: string;
}

export type ListItem =
  | { k: "val"; f: FieldExpr }
  | { k: "pad" }
  | { k: "loop"; v: string; start: Expr; stop: Expr; body: ListItem[]; headText: string };

export interface ListRecord {
  k: "list";
  ctrl: CtrlSpec;
  fields: FieldExpr[];
  body: ListItem[];
  listName: VarRef | null;
  text: string;
}

export type RecordNode =
  | HeadOrContRecord
  | TextRecord
  | DirRecord
  | IntgRecord
  | Tab1Record
  | Tab2Record
  | ListRecord;

export interface SendStmt {
  k: "send";
  text: string;
}

export interface StopStmt {
  k: "stop";
  message: string | null;
  text: string;
}

export interface CommentStmt {
  k: "comment";
  comment: string;
}

export interface AbbrevStmt {
  k: "abbrev";
  name: string;
  expr: Expr;
  text: string;
}

export interface ForStmt {
  k: "for";
  v: string;
  start: Expr;
  stop: Expr;
  body: Stmt[];
  headText: string;
}

export interface RepeatStmt {
  k: "repeat";
  v: string | null;
  start: Expr | null;
  body: Stmt[];
  until: BoolExpr;
  headText: string;
}

export interface IfBranch {
  cond: BoolExpr;
  lookahead: Expr | null;
  body: Stmt[];
  headText: string;
}

export interface IfStmt {
  k: "if";
  branches: IfBranch[];
  elseBody: Stmt[] | null;
}

export interface SectionStmt {
  k: "section";
  name: VarRef;
  tailName: VarRef;
  body: Stmt[];
  headText: string;
}

export type Stmt =
  | RecordNode
  | SendStmt
  | StopStmt
  | CommentStmt
  | AbbrevStmt
  | ForStmt
  | RepeatStmt
  | IfStmt
  | SectionStmt;

export type BoolExpr =
  | { k: "cmp"; l: Expr; op: string; r: Expr; text: string }
  | { k: "and"; l: BoolExpr; r: BoolExpr; text: string }
  | { k: "or"; l: BoolExpr; r: BoolExpr; text: string };

export interface Recipe {
  body: Stmt[];
  /** source text of the recipe */
  source: string;
}

/** Names of the variables in an expression (in order of first appearance). */
export function exprVarNames(e: Expr, out: string[] = []): string[] {
  switch (e.k) {
    case "var":
      if (!out.includes(e.name)) out.push(e.name);
      if (e.indices) for (const i of e.indices) exprVarNames(i, out);
      break;
    case "inconsistent":
      exprVarNames(e.v, out);
      break;
    case "neg":
    case "paren":
      exprVarNames(e.e, out);
      break;
    case "bin":
      exprVarNames(e.l, out);
      exprVarNames(e.r, out);
      break;
  }
  return out;
}

/** Strip parentheses. */
export function unparen(e: Expr): Expr {
  while (e.k === "paren") e = e.e;
  return e;
}
