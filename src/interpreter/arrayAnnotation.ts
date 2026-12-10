/**
 * Annotation of recipes for the creation of (possibly empty) elements of
 * nested arrays when loops are reached (port of
 * endf_parserpy.interpreter.numpy_annotation and the runtime part of
 * numpy_arrays, without the numpy-specific type marks).
 *
 * endf-parserpy creates, when a loop is reached during parsing, the
 * elements of nested arrays that the loop fills, so that e.g. a loop with
 * zero iterations leaves an empty element `SUBJ[k] = {}` behind. The
 * analysis works on the shape of the Python parse tree of a recipe; this
 * module builds a tree of the same shape from the TS AST (`GNode`) and
 * ports the analysis verbatim, so that the same elements are created.
 */
import type { Expr, ListItem, Recipe, RecordNode, Stmt, VarRef, BoolExpr } from "../recipe/ast.js";
import { extend } from "../utils/arrays.js";

/** An index of a prepared element: the name of a loop variable or an index expression. */
export type IndexSpec = string | Expr;

export interface Preparation {
  varname: string;
  specs: IndexSpec[];
}

export interface BlockLoop {
  start: Expr;
  stop: Expr;
}

export interface Block {
  varname: string;
  specs: IndexSpec[];
  loops: BlockLoop[];
  vectorArg: Expr | null;
}

export interface LoopAnnotation {
  prepare: Preparation[];
  blocks: Block[];
}

/** Annotations of the loop nodes (ForStmt, RepeatStmt, list loop items) of a recipe. */
export type RecipeAnnotation = Map<object, LoopAnnotation>;

class RecipeAnnotationError extends Error {}

// ------------------------------------------------- tree of the Python shape

interface GTok {
  tok: string;
  value: string;
}

interface GNode {
  data: string;
  children: (GNode | GTok)[];
  /** the AST node (loops, expressions, variable references, index expressions) */
  src?: any;
}

type GChild = GNode | GTok;

function isNode(c: GChild): c is GNode {
  return (c as GNode).data !== undefined;
}

function n(data: string, children: (GChild | null | undefined)[], src?: any): GNode {
  const node: GNode = { data, children: children.filter((c): c is GChild => c !== null && c !== undefined) };
  if (src !== undefined) node.src = src;
  return node;
}

function tok(t: string, value: string): GTok {
  return { tok: t, value };
}

function exprInner(e: Expr): GChild {
  switch (e.k) {
    case "var":
      return extvar(e);
    case "num":
      return tok(e.desired ? "DESIRED_NUMBER" : "NUMBER", e.raw);
    case "inconsistent":
      return n("inconsistent_varspec", [extvar(e.v)]);
    case "neg":
      return n("minusexpr", [exprInner(e.e)]);
    case "paren":
      return n("bracketexpr", [gexpr(e.e)]);
    case "bin":
      return n(e.op === "%" ? "modulo" : "binop", [exprInner(e.l), exprInner(e.r)]);
  }
}

function gexpr(e: Expr): GNode {
  return n("expr", [exprInner(e)], e);
}

function extvar(v: VarRef): GNode {
  const kids: GChild[] = [tok("VARNAME", v.name)];
  for (const q of v.indices ?? []) kids.push(n("indexquant", [gexpr(q)], q));
  return n("extvarname", kids, v);
}

const CTRL = (r: { ctrl: { mat: string; mf: string; mt: string } }): GNode =>
  n("ctrl_spec", [tok("MAT_SPEC", r.ctrl.mat), tok("MF_SPEC", r.ctrl.mf), tok("MT_SPEC", r.ctrl.mt)]);

function gcond(c: BoolExpr): GNode {
  if (c.k === "cmp") return n("if_condition", [gexpr(c.l), gexpr(c.r)]);
  return n(c.k === "and" ? "conjunction" : "disjunction", [gcond(c.l), gcond(c.r)]);
}

function grecord(r: RecordNode): GNode {
  switch (r.k) {
    case "head":
    case "cont":
      return n("head_or_cont_line", [CTRL(r), n("record_fields", r.fields.map((f) => gexpr(f.expr)))]);
    case "dir":
      return n("dir_line", [CTRL(r), n("dir_fields", r.fields.map((f) => gexpr(f.expr)))]);
    case "intg":
      return n("intg_line", [CTRL(r), n("intg_fields", r.fields.map((f) => gexpr(f.expr))), n("ndigit_expr", [gexpr(r.ndigit)])]);
    case "text":
      return n("text_line", [
        CTRL(r),
        n(
          "text_fields",
          r.fields.map((p) => n("textplaceholder", [p.v ? extvar(p.v) : null])),
        ),
      ]);
    case "tab1": {
      const col = (f: { expr: Expr }): GNode => {
        if (f.expr.k !== "var") throw new RecipeAnnotationError("no child extvarname in tab1_def");
        return extvar(f.expr);
      };
      return n("tab1_line", [
        CTRL(r),
        n("tab1_fields", [n("record_fields", r.fields.map((f) => gexpr(f.expr))), n("tab1_def", [col(r.xname), col(r.yname)])]),
        r.tableName ? n("table_name", [extvar(r.tableName)]) : null,
      ]);
    }
    case "tab2":
      return n("tab2_line", [
        CTRL(r),
        n("tab2_fields", [n("record_fields", r.fields.map((f) => gexpr(f.expr))), n("tab2_def", [extvar(r.nzName)])]),
        r.tableName ? n("table_name", [extvar(r.tableName)]) : null,
      ]);
    case "list":
      return n("list_line", [
        CTRL(r),
        n("record_fields", r.fields.map((f) => gexpr(f.expr))),
        glistBody(r.body),
        r.listName ? n("list_name", [extvar(r.listName)]) : null,
      ]);
  }
}

function glistBody(items: ListItem[]): GNode {
  const kids: GChild[] = [];
  for (const it of items) {
    if (it.k === "val") kids.push(gexpr(it.f.expr));
    else if (it.k === "pad") kids.push(tok("PADLINE", "PADLINE"));
    else {
      kids.push(
        n(
          "list_loop",
          [glistBody(it.body), n("list_for_head", [tok("VARNAME", it.v), n("for_start", [gexpr(it.start)]), n("for_stop", [gexpr(it.stop)])])],
          it,
        ),
      );
    }
  }
  return n("list_body", kids);
}

function gseq(name: string, body: Stmt[]): GNode {
  return n(name, body.map(gstmt));
}

function gstmt(s: Stmt): GNode | null {
  switch (s.k) {
    case "comment":
      return null;
    case "send":
      return n("code_token", [n("endf_line", [n("send_line", [tok("SEND", "SEND")])])]);
    case "stop":
      return n("code_token", [n("endf_line", [n("stop_line", [tok("STOP", "stop"), s.message !== null ? tok("STOP_MESSAGE", s.message) : null])])]);
    case "abbrev":
      return n("code_token", [n("abbreviation", [tok("VARNAME", s.name), gexpr(s.expr)])]);
    case "for":
      return n("code_token", [
        n(
          "for_loop",
          [n("for_head", [tok("VARNAME", s.v), n("for_start", [gexpr(s.start)]), n("for_stop", [gexpr(s.stop)])]), gseq("for_body", s.body)],
          s,
        ),
      ]);
    case "repeat":
      return n("code_token", [
        n(
          "repeat_loop",
          [
            n("repeat_head", [s.v !== null && s.start !== null ? n("repeat_varassign", [tok("VARNAME", s.v), gexpr(s.start)]) : null]),
            gseq("repeat_body", s.body),
            n("repeat_tail", [n("if_head", [gcond(s.until)])]),
          ],
          s,
        ),
      ]);
    case "if": {
      const kids: GNode[] = s.branches.map((b, i) =>
        n(i === 0 ? "if_statement" : "elif_statement", [
          n("if_head", [gcond(b.cond)]),
          b.lookahead ? n("lookahead_option", [gexpr(b.lookahead)]) : null,
          gseq("if_body", b.body),
        ]),
      );
      if (s.elseBody !== null) kids.push(n("else_statement", [gseq("if_body", s.elseBody)]));
      return n("code_token", [n("if_clause", kids)]);
    }
    case "section":
      return n("code_token", [
        n("section", [n("section_head", [extvar(s.name)]), gseq("section_body", s.body), n("section_tail", [extvar(s.tailName)])]),
      ]);
    default:
      return n("code_token", [n("endf_line", [grecord(s as RecordNode)])]);
  }
}

// ------------------------------------------------------------- the analysis

const RECORD_NODES = new Set(["head_or_cont_line", "text_line", "dir_line", "intg_line", "tab1_line", "tab2_line", "list_line"]);
const LOOP_NODES = new Set(["for_loop", "list_loop", "repeat_loop"]);
const LOOP_HEADS: Record<string, string> = { for_loop: "for_head", list_loop: "list_for_head", repeat_loop: "repeat_head" };
const LOOP_BODIES: Record<string, string> = { for_loop: "for_body", list_loop: "list_body", repeat_loop: "repeat_body" };
const SEQUENCE_NODES = new Set(["endf_recipe", "for_body", "repeat_body", "section_body", "if_body", "list_body", "list_line"]);
const RECORD_PATH_NODES = new Set([
  "code_token",
  "endf_line",
  "head_or_cont_line",
  "dir_line",
  "intg_line",
  "tab1_line",
  "tab2_line",
  "record_fields",
  "dir_fields",
  "intg_fields",
]);
const TABLE_FIELDS: Record<string, number[]> = { tab1_fields: [4, 5], tab2_fields: [4] };

function child(node: GNode, name: string, nofail = false): GNode | null {
  for (const c of node.children) if (isNode(c) && c.data === name) return c;
  if (!nofail) throw new RecipeAnnotationError(`no child ${name} in ${node.data}`);
  return null;
}

function childReq(node: GNode, name: string): GNode {
  return child(node, name)!;
}

function children(node: GNode, name: string): GNode[] {
  return node.children.filter((c): c is GNode => isNode(c) && c.data === name);
}

function tokenValue(node: GNode, t: string): string {
  for (const c of node.children) if (!isNode(c) && c.tok === t) return c.value;
  throw new RecipeAnnotationError(`no child ${t} in ${node.data}`);
}

type Key = string;
const keyOf = (name: string, nidx: number): Key => `${name}\u0000${nidx}`;
const keyName = (k: Key): string => k.slice(0, k.indexOf("\u0000"));
const keyNidx = (k: Key): number => Number(k.slice(k.indexOf("\u0000") + 1));

class Var {
  readonly name: string;
  readonly nidx: number;
  constructor(readonly node: GNode) {
    let name: string | null = null;
    let nidx = 0;
    for (const c of node.children) {
      if (!isNode(c) && c.tok === "VARNAME") name = c.value;
      else if (isNode(c) && c.data === "indexquant") nidx += 1;
    }
    this.name = name!;
    this.nidx = nidx;
  }
  get key(): Key {
    return keyOf(this.name, this.nidx);
  }
  indexquants(): GNode[] {
    return children(this.node, "indexquant");
  }
}

function* visibleVars(node: GChild, inExpr = false): Generator<GNode> {
  if (!isNode(node)) return;
  if (node.data === "extvarname" && inExpr) {
    yield node;
    return;
  }
  if (node.data === "expr") inExpr = true;
  for (const c of node.children) yield* visibleVars(c, inExpr);
}

function containsVar(node: GChild, name: string, skipNodes: GChild[] = [], skipLoopHeads = false, inExpr = false): boolean {
  if (skipNodes.includes(node)) return false;
  if (!isNode(node)) return false;
  if (skipLoopHeads && (node.data === "for_head" || node.data === "list_for_head")) return false;
  if (node.data === "extvarname" && inExpr) return new Var(node).name === name;
  if (node.data === "expr") inExpr = true;
  return node.children.some((c) => containsVar(c, name, skipNodes, skipLoopHeads, inExpr));
}

function varSet(node: GNode): Map<Key, Var> {
  const ret = new Map<Key, Var>();
  for (const x of visibleVars(node)) {
    const v = new Var(x);
    if (!ret.has(v.key)) ret.set(v.key, v);
  }
  return ret;
}

function* iterSubtrees(node: GNode): Generator<GNode> {
  yield node;
  for (const c of node.children) if (isNode(c)) yield* iterSubtrees(c);
}

type Simplified = { k: "var"; v: VarRef } | { k: "tok"; type: string } | { k: "inc"; v: VarRef } | { k: "other" };

/** The node `_simplified` of endf-parserpy returns for an expression node. */
function simplified(exprNode: GNode): Simplified {
  let e: Expr = exprNode.src;
  while (e.k === "paren") e = e.e;
  if (e.k === "var") return { k: "var", v: e };
  if (e.k === "num") return { k: "tok", type: e.desired ? "DESIRED_NUMBER" : "NUMBER" };
  if (e.k === "inconsistent") return { k: "inc", v: e.v };
  return { k: "other" };
}

function nidxOf(v: VarRef): number {
  return v.indices?.length ?? 0;
}

function indexVarname(indexquant: GNode): string | null {
  const s = simplified(indexquant.children[0] as GNode);
  if (s.k === "var" || s.k === "inc") return nidxOf(s.v) === 0 ? s.v.name : null;
  return null;
}

function bareVarname(exprNode: GNode): string | null {
  const s = simplified(exprNode);
  return s.k === "var" && nidxOf(s.v) === 0 ? s.v.name : null;
}

function loopvar(loop: GNode): string {
  let head = childReq(loop, LOOP_HEADS[loop.data]!);
  if (loop.data === "repeat_loop") head = childReq(head, "repeat_varassign");
  return tokenValue(head, "VARNAME");
}

function loopBody(loop: GNode): GNode {
  return childReq(loop, LOOP_BODIES[loop.data]!);
}

function loopLimits(loop: GNode): (GNode | null)[] {
  const head = childReq(loop, LOOP_HEADS[loop.data]!);
  if (loop.data === "repeat_loop") return [childReq(childReq(head, "repeat_varassign"), "expr"), null];
  return [childReq(childReq(head, "for_start"), "expr"), childReq(childReq(head, "for_stop"), "expr")];
}

function allVars(node: GNode): Set<Key> {
  const out = new Set<Key>();
  for (const x of iterSubtrees(node)) if (x.data === "extvarname") out.add(new Var(x).key);
  return out;
}

function isScopeNode(node: GNode): boolean {
  if (node.data === "section") return true;
  return node.data === "list_line" && child(node, "list_name", true) !== null;
}

function inField(node: GChild, name: string): boolean {
  if (!isNode(node)) return false;
  if (node.data === "expr") return containsVar(node, name);
  if (node.data === "list_line") {
    const named = child(node, "list_name", true) !== null;
    return node.children.some(
      (c) => isNode(c) && (c.data === "record_fields" || (c.data === "list_body" && !named)) && inField(c, name),
    );
  }
  const skip = TABLE_FIELDS[node.data];
  if (skip !== undefined) {
    const exprs = children(childReq(node, "record_fields"), "expr");
    return exprs.some((e, i) => !skip.includes(i) && inField(e, name));
  }
  if (RECORD_PATH_NODES.has(node.data) || node.data === "list_body") return node.children.some((c) => inField(c, name));
  return false;
}

function onlyInExpressions(node: GChild, name: string, inExpr = false): boolean {
  if (!isNode(node)) return inExpr || node.value !== name;
  inExpr = inExpr || node.data === "expr";
  return node.children.every((c) => onlyInExpressions(c, name, inExpr));
}

function occursIn(node: GChild, key: Key, site: GNode, branches: Map<GNode, GChild>): boolean {
  if (node === site || !isNode(node)) return false;
  if (node.data === "extvarname" && new Var(node).key === key) return true;
  for (let c of node.children) {
    if (node.data === "if_clause" && (branches.has(node) ? branches.get(node) : c) !== c) {
      if (!isNode(c)) continue;
      const h = child(c, "if_head", true);
      if (h === null) continue;
      c = h;
    }
    if (occursIn(c, key, site, branches)) return true;
  }
  return false;
}

class Scope {
  vars = new Map<Key, boolean>();
  abbrevs: Map<string, GNode> | null = null;
  constructor(
    readonly parent: Scope | null = null,
    readonly name: Key | null = null,
  ) {}
  copy(): Scope {
    const s = new Scope(this.parent, this.name);
    s.vars = new Map(this.vars);
    s.abbrevs = this.abbrevs === null ? null : new Map(this.abbrevs);
    return s;
  }
  find(key: Key): Scope | null {
    let s: Scope | null = this;
    while (s !== null) {
      if (s.vars.has(key)) return s;
      s = s.parent;
    }
    return null;
  }
  isLoopvar(key: Key): boolean {
    const s = this.find(key);
    return s !== null && s.vars.get(key) === true;
  }
  setdefault(key: Key, value: boolean): void {
    if (!this.vars.has(key)) this.vars.set(key, value);
  }
}

interface FoundBlock {
  block: GNode[];
  outer: GNode;
  vectorArg: GNode | null;
}

type GSpec = string | GNode;

/** Equality of index specs (Python compares trees structurally). */
function specEquals(a: GSpec, b: GSpec): boolean {
  if (a === b) return true;
  if (typeof a === "string" || typeof b === "string") return false;
  return (a.src as Expr).text === (b.src as Expr).text;
}

class Walker {
  readonly parents = new Map<GNode, GNode | null>();
  readonly prepare = new Map<GNode, { varname: string; specs: GSpec[] }[]>();
  readonly blocks = new Map<GNode, { varname: string; specs: GSpec[]; block: GNode[]; vectorArg: GNode | null }[]>();

  constructor(root: GNode) {
    this.parents.set(root, null);
    this.registerParents(root);
  }

  parent(node: GNode): GNode | null {
    return this.parents.get(node) ?? null;
  }

  private registerParents(node: GNode): void {
    for (const c of node.children) {
      if (isNode(c)) {
        this.parents.set(c, node);
        this.registerParents(c);
      }
    }
  }

  indexSpecs(indexquants: GNode[], scope: Scope): GSpec[] {
    return indexquants.map((q) => {
      const s = simplified(q.children[0] as GNode);
      if (s.k === "var" && nidxOf(s.v) === 0 && scope.isLoopvar(keyOf(s.v.name, 0))) return s.v.name;
      return q;
    });
  }

  addPreparation(loop: GNode, varname: string, indexquants: GNode[], scope: Scope): void {
    const specs = this.indexSpecs(indexquants, scope);
    let preps = this.prepare.get(loop);
    if (preps === undefined) this.prepare.set(loop, (preps = []));
    const dup = preps.some((p) => p.varname === varname && p.specs.length === specs.length && p.specs.every((a, i) => specEquals(a, specs[i]!)));
    if (!dup) preps.push({ varname, specs });
  }

  walk(node: GChild, scope: Scope): void {
    if (!isNode(node)) return;
    const d = node.data;
    if (RECORD_NODES.has(d)) this.record(node, scope);
    else if (d === "section") {
      const head = childReq(childReq(node, "section_head"), "extvarname");
      const sub = new Scope(scope, new Var(head).key);
      this.walkChildren(childReq(node, "section_body"), sub);
    } else if (d === "for_loop" || d === "repeat_loop") {
      this.loop(node, scope, (b, s) => this.walkChildren(b, s));
    } else if (d === "if_clause") this.ifClause(node, scope);
    else if (d === "abbreviation") {
      if (scope.abbrevs === null) scope.abbrevs = new Map();
      scope.abbrevs.set(tokenValue(node, "VARNAME"), childReq(node, "expr"));
    } else this.walkChildren(node, scope);
  }

  walkChildren(node: GNode, scope: Scope): void {
    for (const c of node.children) this.walk(c, scope);
  }

  loop(node: GNode, scope: Scope, bodyFun: (body: GNode, scope: Scope) => void): void {
    const key = keyOf(loopvar(node), 0);
    scope.vars.set(key, true);
    bodyFun(loopBody(node), scope);
    scope.vars.delete(key);
  }

  ifClause(node: GNode, scope: Scope): void {
    const branches: Scope[] = [];
    for (const c of node.children) {
      if (isNode(c) && (c.data === "if_statement" || c.data === "elif_statement" || c.data === "else_statement")) {
        const branch = scope.copy();
        this.walkChildren(childReq(c, "if_body"), branch);
        branches.push(branch);
      }
    }
    for (const branch of branches) for (const [key, isLoopvar] of branch.vars) scope.setdefault(key, isLoopvar);
  }

  record(node: GNode, scope: Scope): void {
    const d = node.data;
    if (d === "head_or_cont_line") this.recordFields(node, childReq(node, "record_fields"), [], 0, scope);
    else if (d === "dir_line") this.recordFields(node, childReq(node, "dir_fields"), [0, 1], 2, scope);
    else if (d === "text_line") {
      for (const tph of children(childReq(node, "text_fields"), "textplaceholder")) {
        const ext = child(tph, "extvarname", true);
        if (ext !== null) this.varassign(new Var(ext), null, scope);
      }
    } else if (d === "intg_line") {
      const fields = children(childReq(node, "intg_fields"), "expr");
      this.varassignExpr(fields[0]!, scope);
      this.varassignExpr(fields[1]!, scope);
      this.varassignExpr(fields[2]!, scope);
    } else if (d === "tab1_line") {
      const f = childReq(node, "tab1_fields");
      this.recordFields(node, childReq(f, "record_fields"), [4, 5], 0, scope);
      const bodyScope = this.namedScope(node, "table_name", scope);
      const cols = children(childReq(f, "tab1_def"), "extvarname");
      this.varassign(new Var(cols[0]!), null, bodyScope);
      this.varassign(new Var(cols[1]!), null, bodyScope);
      this.tableBody(bodyScope);
    } else if (d === "tab2_line") {
      const f = childReq(node, "tab2_fields");
      this.recordFields(node, childReq(f, "record_fields"), [4], 0, scope);
      this.tableBody(this.namedScope(node, "table_name", scope));
    } else if (d === "list_line") {
      this.recordFields(node, childReq(node, "record_fields"), [], 0, scope);
      const bodyScope = this.namedScope(node, "list_name", scope);
      this.listBody(childReq(node, "list_body"), bodyScope);
    }
  }

  namedScope(node: GNode, nameNode: string, scope: Scope): Scope {
    const name = child(node, nameNode, true);
    if (name === null) return scope;
    return new Scope(scope, new Var(childReq(name, "extvarname")).key);
  }

  tableBody(scope: Scope): void {
    for (const name of ["INT", "NBT"]) {
      const key = keyOf(name, 0);
      if (scope.isLoopvar(key)) continue;
      scope.setdefault(key, false);
    }
  }

  listBody(node: GNode, scope: Scope): void {
    for (const c of node.children) {
      if (!isNode(c)) continue;
      if (c.data === "expr") this.varassignExpr(c, scope);
      else if (c.data === "list_loop") this.loop(c, scope, (b, s) => this.listBody(b, s));
    }
  }

  recordFields(record: GNode, fieldsNode: GNode, skip: number[], ofs: number, scope: Scope): void {
    const exprs = children(fieldsNode, "expr");
    const pending: [number, GNode][] = exprs.map((e, i) => [i, e]);
    let failures = 0;
    while (pending.length > 0) {
      const [idx0, expr] = pending.shift()!;
      const idx = idx0 + ofs;
      if (skip.includes(idx)) continue;
      if (!this.varassignExpr(expr, scope)) {
        pending.push([idx - ofs, expr]);
        failures += 1;
        if (failures > 10) throw new RecipeAnnotationError("several unknown variables");
      }
    }
    void record;
  }

  expandAbbreviations(scope: Scope, node: GNode): [Var[], boolean] {
    const occurrences: Var[] = [];
    let hasModulo = false;
    for (const t of iterSubtrees(node)) if (t.data === "modulo") hasModulo = true;
    for (const x of visibleVars(node)) {
      const v = new Var(x);
      const abbr = v.nidx === 0 && scope.abbrevs !== null ? scope.abbrevs.get(v.name) : undefined;
      if (abbr !== undefined) {
        const [occ, mod] = this.expandAbbreviations(scope, abbr);
        extend(occurrences, occ);
        hasModulo = hasModulo || mod;
      } else occurrences.push(v);
    }
    return [occurrences, hasModulo];
  }

  varassignExpr(expr: GNode, scope: Scope): boolean {
    const [occurrences, hasModulo] = this.expandAbbreviations(scope, expr);
    const variables = new Map<Key, Var>();
    for (const v of occurrences) if (!variables.has(v.key)) variables.set(v.key, v);
    const keys = [...variables.keys()];
    const unknown = keys.filter((k) => scope.find(k) === null);
    if (unknown.length > 1) return false;
    const sorted = [...keys].sort((a, b) => {
      const na = keyName(a);
      const nb = keyName(b);
      return na < nb ? -1 : na > nb ? 1 : 0;
    });
    for (const key of sorted) {
      const others = keys.filter((k) => k !== key);
      if (others.some((k) => scope.find(k) === null)) continue;
      const name = keyName(key);
      const numOccurrences = occurrences.filter((v) => v.name === name).length;
      if (hasModulo || numOccurrences > 1) {
        if (!scope.isLoopvar(key)) scope.setdefault(key, false);
        continue;
      }
      this.varassign(variables.get(key)!, expr, scope);
    }
    return true;
  }

  varassign(v: Var, expr: GNode | null, scope: Scope): void {
    const key = v.key;
    if (scope.isLoopvar(key)) return;
    const block = v.nidx === 0 || expr === null ? null : this.findBlock(v, expr, scope);
    scope.setdefault(key, false);
    if (expr === null) return;
    const numLeading = block !== null ? v.nidx - block.block.length : v.nidx - 1;
    const dests = this.prepareDests(v, expr, numLeading);
    const iqs = v.indexquants();
    dests.forEach((dest, i) => {
      if (dest !== expr) this.addPreparation(dest, v.name, iqs.slice(0, i + 1), scope);
      const loop = this.creationLoop(v, i, expr, dest);
      if (loop !== null) this.addPreparation(loop, v.name, iqs.slice(0, i + 1), scope);
    });
    if (block !== null) this.addBlock(v, block, scope);
  }

  prepareDests(v: Var, expr: GNode, numLevels: number): GNode[] {
    const dests: GNode[] = [];
    let limit: GNode | null = null;
    const iqs = v.indexquants();
    for (let i = 0; i < numLevels; i++) {
      limit = this.moveup(v, iqs[i]!.children[0] as GNode, expr, limit);
      dests.push(limit);
    }
    return dests;
  }

  creationLoop(v: Var, level: number, expr: GNode, dest: GNode): GNode | null {
    const names = v
      .indexquants()
      .slice(0, level + 2)
      .map(indexVarname);
    let target: GNode | null = null;
    let pos = level + 1;
    let cur: GNode = expr;
    while (this.parent(cur) !== null && pos >= 0) {
      const parent = this.parent(cur)!;
      if (isScopeNode(parent)) break;
      if (target === null && parent.data === "if_clause") return null;
      if ((parent.data === "for_loop" || parent.data === "list_loop") && loopvar(parent) === names[pos]) {
        if (target === null) target = parent;
        pos -= 1;
      }
      cur = parent;
    }
    if (target === null || pos >= 0) return null;
    let c: GNode | null = target;
    while (c !== null) {
      if (c === dest) return null;
      c = this.parent(c);
    }
    return target;
  }

  addBlock(v: Var, found: FoundBlock, scope: Scope): void {
    const numLeading = v.nidx - found.block.length;
    const specs = this.indexSpecs(v.indexquants().slice(0, numLeading), scope);
    let blocks = this.blocks.get(found.outer);
    if (blocks === undefined) this.blocks.set(found.outer, (blocks = []));
    if (!blocks.some((b) => b.varname === v.name)) {
      blocks.push({ varname: v.name, specs, block: found.block, vectorArg: found.vectorArg });
    }
  }

  moveup(v: Var, idxexpr: GNode, node: GNode, limit: GNode | null): GNode {
    let checkpoint = node;
    let cur = node;
    const idxvars = [...varSet(idxexpr).values()];
    while (this.parent(cur) !== null && cur !== limit) {
      const dest = this.parent(cur)!;
      if (containsVar(dest, v.name, [cur])) break;
      if (idxvars.some((iv) => containsVar(dest, iv.name, [cur]))) break;
      if (LOOP_NODES.has(dest.data) && containsVar(idxexpr, loopvar(dest))) break;
      cur = dest;
      if (LOOP_NODES.has(cur.data)) checkpoint = cur;
    }
    return checkpoint;
  }

  fixedLengthVectorArg(site: GNode): GNode | null {
    const fields = this.parent(site);
    const record = fields === null ? null : this.parent(fields);
    if (record === null || record.data !== "intg_line") return null;
    const field = children(childReq(record, "intg_fields"), "expr")[2];
    if (field !== site) return null;
    return childReq(childReq(record, "ndigit_expr"), "expr");
  }

  findBlock(v: Var, expr: GNode, scope: Scope): FoundBlock | null {
    const vectorArg = this.fixedLengthVectorArg(expr);
    const minLoops = vectorArg === null ? 2 : 1;
    if (v.nidx < minLoops || scope.find(v.key) !== null) return null;
    const idxexprs = v.indexquants().map((q) => q.children[0] as GNode);
    const names = idxexprs.map(bareVarname);
    const loops: GNode[] = [];
    let cur = this.parent(expr);
    while (cur !== null && loops.length < v.nidx) {
      if (cur.data === "if_clause" || cur.data === "repeat_loop" || isScopeNode(cur)) break;
      if (cur.data === "for_loop" || cur.data === "list_loop") loops.push(cur);
      cur = this.parent(cur);
    }
    for (let rank = loops.length; rank >= minLoops; rank--) {
      const byvar = new Map<string, GNode>();
      for (const loop of loops.slice(0, rank)) byvar.set(loopvar(loop), loop);
      const trailing = names.slice(Math.max(0, names.length - rank));
      if (trailing.includes(null)) continue;
      const tset = new Set(trailing as string[]);
      if (tset.size !== byvar.size || ![...tset].every((x) => byvar.has(x))) continue;
      const block = (trailing as string[]).map((nm) => byvar.get(nm)!);
      const outer = loops[rank - 1]!;
      if (this.isBlock(v, expr, idxexprs, block, outer, scope, vectorArg)) return { block, outer, vectorArg };
    }
    return null;
  }

  occursElsewhere(key: Key, expr: GNode): boolean {
    const branches = new Map<GNode, GChild>();
    let scope: GNode = expr;
    while (this.parent(scope) !== null && !isScopeNode(scope)) {
      const parent = this.parent(scope)!;
      if (parent.data === "if_clause") branches.set(parent, scope);
      scope = parent;
    }
    return occursIn(scope, key, expr, branches);
  }

  isReadBefore(name: string, loop: GNode): boolean {
    let cur = loop;
    while (this.parent(cur) !== null) {
      const parent = this.parent(cur)!;
      if (SEQUENCE_NODES.has(parent.data)) {
        for (const c of parent.children) {
          if (c === cur) break;
          if (inField(c, name)) return true;
        }
      }
      cur = parent;
    }
    return false;
  }

  isCheckedOnly(key: Key, loop: GNode): boolean {
    const name = keyName(key);
    return keyNidx(key) === 0 && this.isReadBefore(name, loop) && onlyInExpressions(loop, name);
  }

  isInvariantLimit(lim: GNode, loopvars: Set<Key>, outer: GNode, scope: Scope): boolean {
    for (const key of allVars(lim)) {
      if (loopvars.has(key)) return false;
      const name = keyName(key);
      if (keyNidx(key) === 0 && scope.abbrevs !== null && scope.abbrevs.has(name)) return false;
      if (scope.isLoopvar(key)) continue;
      if (!containsVar(outer, name, [], true)) continue;
      if (!this.isCheckedOnly(key, outer)) return false;
    }
    return true;
  }

  isBlock(v: Var, expr: GNode, idxexprs: GNode[], block: GNode[], outer: GNode, scope: Scope, vectorArg: GNode | null): boolean {
    const numLeading = v.nidx - block.length;
    const loopvars = new Set(block.map((l) => keyOf(loopvar(l), 0)));
    for (const e of idxexprs.slice(0, numLeading)) {
      for (const k of allVars(e)) if (loopvars.has(k)) return false;
    }
    if (this.occursElsewhere(v.key, expr)) return false;
    const leading = new Set(idxexprs.slice(0, numLeading).map(bareVarname));
    let cur = this.parent(outer);
    while (cur !== null && !isScopeNode(cur)) {
      if (LOOP_NODES.has(cur.data) && !leading.has(loopvar(cur))) return false;
      cur = this.parent(cur);
    }
    const limits: GNode[] = [];
    for (const loop of block) for (const lim of loopLimits(loop)) if (lim !== null) limits.push(lim);
    if (vectorArg !== null) limits.push(vectorArg);
    for (const lim of limits) if (!this.isInvariantLimit(lim, loopvars, outer, scope)) return false;
    if (numLeading > 0) {
      const dests = this.prepareDests(v, expr, numLeading);
      if (dests[dests.length - 1] !== outer) return false;
    }
    return true;
  }
}

function specOut(s: GSpec): IndexSpec {
  return typeof s === "string" ? s : ((s as GNode).src as Expr);
}

function annotate(recipe: Recipe): RecipeAnnotation {
  const root = gseq("endf_recipe", recipe.body);
  const walker = new Walker(root);
  const scope = new Scope();
  for (const name of ["MAT", "MF", "MT"]) scope.vars.set(keyOf(name, 0), false);
  walker.walk(root, scope);
  const out: RecipeAnnotation = new Map();
  const entry = (loop: GNode): LoopAnnotation => {
    let a = out.get(loop.src);
    if (a === undefined) out.set(loop.src, (a = { prepare: [], blocks: [] }));
    return a;
  };
  for (const [loop, preps] of walker.prepare) {
    extend(entry(loop).prepare, preps.map((p) => ({ varname: p.varname, specs: p.specs.map(specOut) })));
  }
  for (const [loop, blocks] of walker.blocks) {
    entry(loop).blocks.push(
      ...blocks.map((b) => ({
        varname: b.varname,
        specs: b.specs.map(specOut),
        loops: b.block.map((l) => ({ start: l.src.start as Expr, stop: l.src.stop as Expr })),
        vectorArg: b.vectorArg === null ? null : (b.vectorArg.src as Expr),
      })),
    );
  }
  return out;
}

const CACHE = new WeakMap<Recipe, RecipeAnnotation | null>();

/**
 * The array annotation of a recipe, or null if the recipe contains a
 * construct the analysis does not support (then arrays are created only
 * when values are assigned, as in endf-parserpy).
 */
export function getRecipeAnnotation(recipe: Recipe): RecipeAnnotation | null {
  if (CACHE.has(recipe)) return CACHE.get(recipe)!;
  let a: RecipeAnnotation | null;
  try {
    a = annotate(recipe);
  } catch (e) {
    if (!(e instanceof RecipeAnnotationError)) throw e;
    a = null;
  }
  CACHE.set(recipe, a);
  return a;
}

/** Number of values of a fixed-length vector of an INTG record (0 for an invalid NDIGIT). */
export function fixedVectorLength(ndigit: number): number {
  const m: Record<number, number> = { 2: 18, 3: 13, 4: 11, 5: 9, 6: 8 };
  return Number.isFinite(ndigit) ? m[Math.trunc(ndigit)] ?? 0 : 0;
}

/** Replace the elements created without values by empty arrays (array type "list"). */
export function fillEmptyElements(forms: Map<object, Set<string>>): void {
  const conv = (value: any): any => {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const v = value[i];
        if (Array.isArray(v) || isDict(v)) value[i] = conv(v);
      }
      return value;
    }
    return Object.keys(value).length === 0 ? [] : value;
  };
  for (const [datadic, kinds] of forms) {
    for (const varname of kinds) {
      const value = (datadic as any)[varname];
      if (Array.isArray(value) || isDict(value)) (datadic as any)[varname] = conv(value);
    }
  }
}

function isDict(x: unknown): boolean {
  return x !== null && typeof x === "object" && Object.getPrototypeOf(x) === Object.prototype;
}
