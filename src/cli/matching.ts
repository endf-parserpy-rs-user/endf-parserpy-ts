/**
 * Logical expressions over EndfPaths, as used by `endf-cli match`
 * (port of endf_parserpy/utils/matching.py). The grammar is that of
 * endf-parserpy:
 *
 *   start       : logical_or
 *   logical_or  : logical_and | logical_or "|" logical_and
 *   logical_and : atom | logical_and "&" atom
 *   atom        : relation | "!" atom | "(" logical_or ")"
 *               | endfpath "(" logical_or ")" | "exists" "(" endfpath ")"
 *   relation    : expr ("==" | "<" | ">" | "<=" | ">=" | "!=") expr
 *   expr        : NUMBER | endfpath
 *   endfpath    : "/" PATH_ELEMENT ("/"+ PATH_ELEMENT)* "/"*
 *
 * A path element "*" stands for all keys (or indices) at its level; an
 * expression matches if it is true for one combination of the paths.
 */
import { EndfPath } from "../utils/accessories.js";
import { EndfFloat } from "../utils/endfFloat.js";

export type Node =
  | { type: "number"; value: number }
  | { type: "endfpath"; elements: string[] }
  | { type: "logical_or" | "logical_and"; children: [Node, Node] }
  | { type: "logical_not"; children: [Node] }
  | { type: "eq" | "lt" | "gt" | "le" | "ge" | "neq"; children: [Node, Node] }
  | { type: "prefixed_logical_expr"; children: [Node & { type: "endfpath" }, Node] }
  | { type: "exists"; children: [Node & { type: "endfpath" }] };

/** A syntax error of a query; `column` is 1-based. */
export class QuerySyntaxError extends Error {
  constructor(
    message: string,
    readonly column: number,
    /** the unexpected token (null at the end of the query or for an unexpected character) */
    readonly token: { type: string; value: string } | null,
    /** the unexpected character, if the query cannot be split into tokens */
    readonly char: string | null,
  ) {
    super(message);
    this.name = "QuerySyntaxError";
  }
}

interface Token {
  type: string;
  value: string;
  column: number;
}

const NUMBER_RE = /^[+-]?(?:(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?)/;
const NAME_RE = /^[A-Za-z][A-Za-z0-9_.+-]*/;

function tokenize(expr: string): Token[] {
  const toks: Token[] = [];
  let i = 0;
  let afterSlash = false;
  while (i < expr.length) {
    const c = expr[i]!;
    if (c === " " || c === "\t") {
      i += 1;
      afterSlash = false;
      continue;
    }
    const rest = expr.slice(i);
    const column = i + 1;
    const two = rest.slice(0, 2);
    if (["==", "<=", ">=", "!="].includes(two)) {
      toks.push({ type: two, value: two, column });
      i += 2;
      afterSlash = false;
      continue;
    }
    if ("<>!|&()/".includes(c)) {
      toks.push({ type: c, value: c, column });
      i += 1;
      afterSlash = c === "/";
      continue;
    }
    if (afterSlash) {
      // a path element: name, number or *
      let m: RegExpMatchArray | null;
      if (c === "*") {
        toks.push({ type: "PATH_ELEMENT", value: "*", column });
        i += 1;
      } else if ((m = rest.match(/^[A-Za-z][A-Za-z0-9_]*/)) || (m = rest.match(NUMBER_RE))) {
        toks.push({ type: "PATH_ELEMENT", value: m[0], column });
        i += m[0].length;
      } else throw new QuerySyntaxError(`No terminal matches '${c}' in the current parser context, at column ${column}`, column, null, c);
      afterSlash = false;
      continue;
    }
    let m: RegExpMatchArray | null;
    if ((m = rest.match(NUMBER_RE))) {
      toks.push({ type: "NUMBER", value: m[0], column });
      i += m[0].length;
      continue;
    }
    if ((m = rest.match(NAME_RE)) && m[0] === "exists") {
      toks.push({ type: "EXISTS", value: "exists", column });
      i += 6;
      continue;
    }
    throw new QuerySyntaxError(`No terminal matches '${c}' in the current parser context, at column ${column}`, column, null, c);
  }
  return toks;
}

const RELATIONS: Record<string, "eq" | "lt" | "gt" | "le" | "ge" | "neq"> = {
  "==": "eq",
  "<": "lt",
  ">": "gt",
  "<=": "le",
  ">=": "ge",
  "!=": "neq",
};

class QueryParser {
  private k = 0;
  constructor(
    private readonly toks: Token[],
    private readonly expr: string,
  ) {}

  private peek(): Token | undefined {
    return this.toks[this.k];
  }

  private fail(): never {
    const t = this.peek();
    if (t === undefined) {
      throw new QuerySyntaxError("Unexpected end-of-input", this.expr.trimEnd().length + 1, { type: "$END", value: "" }, null);
    }
    throw new QuerySyntaxError(`Unexpected token '${t.value}' at column ${t.column}`, t.column, { type: t.type, value: t.value }, null);
  }

  private expect(type: string): Token {
    const t = this.peek();
    if (t === undefined || t.type !== type) this.fail();
    this.k += 1;
    return t;
  }

  parse(): Node {
    const node = this.logicalOr();
    if (this.peek() !== undefined) this.fail();
    return node;
  }

  private logicalOr(): Node {
    let node = this.logicalAnd();
    while (this.peek()?.type === "|") {
      this.k += 1;
      node = { type: "logical_or", children: [node, this.logicalAnd()] };
    }
    return node;
  }

  private logicalAnd(): Node {
    let node = this.atom();
    while (this.peek()?.type === "&") {
      this.k += 1;
      node = { type: "logical_and", children: [node, this.atom()] };
    }
    return node;
  }

  private atom(): Node {
    const t = this.peek();
    if (t === undefined) this.fail();
    if (t.type === "!") {
      this.k += 1;
      return { type: "logical_not", children: [this.atom()] };
    }
    if (t.type === "(") {
      this.k += 1;
      const inner = this.logicalOr();
      this.expect(")");
      return inner;
    }
    if (t.type === "EXISTS") {
      this.k += 1;
      this.expect("(");
      const p = this.endfpath();
      this.expect(")");
      return { type: "exists", children: [p] };
    }
    if (t.type === "/") {
      const p = this.endfpath();
      if (this.peek()?.type === "(") {
        this.k += 1;
        const inner = this.logicalOr();
        this.expect(")");
        return { type: "prefixed_logical_expr", children: [p, inner] };
      }
      return this.relationAfter(p);
    }
    if (t.type === "NUMBER") {
      this.k += 1;
      return this.relationAfter({ type: "number", value: Number(t.value) });
    }
    this.fail();
  }

  private relationAfter(left: Node): Node {
    const op = this.peek();
    if (op === undefined || !(op.type in RELATIONS)) this.fail();
    this.k += 1;
    const t = this.peek();
    let right: Node;
    if (t?.type === "NUMBER") {
      this.k += 1;
      right = { type: "number", value: Number(t.value) };
    } else if (t?.type === "/") right = this.endfpath();
    else this.fail();
    return { type: RELATIONS[op.type]!, children: [left, right] };
  }

  private endfpath(): Node & { type: "endfpath" } {
    this.expect("/");
    const elements = [this.expect("PATH_ELEMENT").value];
    while (this.peek()?.type === "/") {
      while (this.peek()?.type === "/") this.k += 1;
      if (this.peek()?.type === "PATH_ELEMENT") elements.push(this.expect("PATH_ELEMENT").value);
      else break;
    }
    return { type: "endfpath", elements };
  }
}

/** Parse a query into its syntax tree; throws QuerySyntaxError. */
export function parseQuery(expr: string): Node {
  return new QueryParser(tokenize(expr), expr).parse();
}

type Result = [unknown, EndfPath[]];

function isContainer(x: unknown): x is Record<string, unknown> | unknown[] {
  return x !== null && typeof x === "object" && !(x instanceof EndfFloat);
}

/** All paths of the data that a path with "*" elements stands for. */
function* endfPathGenerator(endfPath: EndfPath, trail: unknown, lead: EndfPath = new EndfPath()): Generator<EndfPath> {
  const els = endfPath.elements.map(String);
  const star = els.indexOf("*");
  if (star < 0) {
    yield lead.concat(endfPath);
    return;
  }
  const newLead = endfPath.slice(0, star);
  let cur: unknown;
  try {
    cur = newLead.get(trail);
  } catch {
    return;
  }
  if (!isContainer(cur)) return;
  const keys = Array.isArray(cur) ? cur.map((_, i) => i) : Object.keys(cur);
  const fullLead = lead.concat(newLead);
  for (const k of keys) {
    const trailPath = new EndfPath([k]).concat(endfPath.slice(star + 1));
    yield* endfPathGenerator(trailPath, cur, fullLead);
  }
}

function truthy(x: unknown): boolean {
  if (x instanceof EndfFloat) return x.valueOf() !== 0;
  if (Array.isArray(x)) return x.length > 0;
  if (x !== null && typeof x === "object") return Object.keys(x).length > 0;
  return Boolean(x);
}

function robust(f: (a: number, b: number) => boolean): (x: unknown[]) => boolean {
  return (x) => {
    const c = x.map((a) => (a instanceof EndfFloat ? a.valueOf() : a));
    if (!c.every((v) => typeof v === "number" || typeof v === "boolean")) return false;
    return f(Number(c[0]), Number(c[1]));
  };
}

const NODE_FUNS: Record<string, (x: unknown[]) => unknown> = {
  logical_or: (x) => (truthy(x[0]) ? x[0] : x[1]),
  logical_and: (x) => (truthy(x[0]) ? x[1] : x[0]),
  logical_not: (x) => !truthy(x[0]),
  eq: robust((a, b) => a === b),
  lt: robust((a, b) => a < b),
  gt: robust((a, b) => a > b),
  le: robust((a, b) => a <= b),
  ge: robust((a, b) => a >= b),
  neq: robust((a, b) => a !== b),
};

function* product(lists: Result[][]): Generator<Result[]> {
  if (lists.length === 0) {
    yield [];
    return;
  }
  const [first, ...rest] = lists;
  const restProducts = [...product(rest)];
  for (const a of first!) for (const r of restProducts) yield [a, ...r];
}

export function* evalTree(node: Node, data: unknown): Generator<Result> {
  switch (node.type) {
    case "number":
      yield [node.value, []];
      return;
    case "endfpath": {
      for (const p of endfPathGenerator(new EndfPath(node.elements), data)) {
        let value: unknown = null;
        try {
          value = p.get(data);
          if (value === undefined) value = null;
        } catch {
          value = null;
        }
        yield [value, [p]];
      }
      return;
    }
    case "exists": {
      for (const p of endfPathGenerator(new EndfPath(node.children[0].elements), data)) yield [p.exists(data), [p]];
      return;
    }
    case "prefixed_logical_expr": {
      for (const p of endfPathGenerator(new EndfPath(node.children[0].elements), data)) {
        if (!p.exists(data)) {
          yield [null, [p]];
          continue;
        }
        const sub = p.get(data);
        for (const [retval, relpaths] of evalTree(node.children[1], sub)) yield [retval, relpaths.map((r) => p.concat(r))];
      }
      return;
    }
    default: {
      // itertools.product evaluates all its inputs first
      const lists = (node.children as Node[]).map((c) => [...evalTree(c, data)]);
      for (const combo of product(lists)) {
        yield [NODE_FUNS[node.type]!(combo.map((r) => r[0])), combo.flatMap((r) => r[1])];
      }
    }
  }
}

function typeName(v: unknown): string {
  if (v === null || v === undefined) return "NoneType";
  if (typeof v === "string") return "str";
  if (typeof v === "boolean") return "bool";
  if (Array.isArray(v)) return "list";
  return "dict";
}

function printAssignment(p: EndfPath, data: unknown, prefix: string, out: (line: string) => void, numberToString: (v: number) => string): void {
  if (p.exists(data)) {
    const value = p.get(data);
    if (typeof value === "number" || value instanceof EndfFloat || typeof value === "boolean") {
      out(`${prefix}${p} = ${typeof value === "boolean" ? (value ? "True" : "False") : numberToString(Number(value))}`);
    } else out(`${prefix}${p} has type \`${typeName(value)}\``);
  } else out(`${prefix}${p} does not exist`);
}

export interface EvalOptions {
  filename?: string | null;
  /** "match" (default): print the paths of a match; "always"; "never" */
  print?: "match" | "always" | "never";
  out?: (line: string) => void;
  numberToString?: (v: number) => string;
}

/** Evaluate a query on data, print the paths of the first match and return whether there is one. */
export function evalTreePrint(tree: Node, data: unknown, opts: EvalOptions = {}): boolean {
  let retval: unknown = false;
  let paths: EndfPath[] = [];
  for ([retval, paths] of evalTree(tree, data)) if (truthy(retval)) break;
  const policy = opts.print ?? "match";
  const out = opts.out ?? ((l: string) => console.log(l));
  const ok = truthy(retval);
  if (policy === "always" || (policy === "match" && ok)) {
    if (ok && opts.filename != null) out(`match: ${opts.filename}`);
    for (const p of paths) printAssignment(p, data, "  ", out, opts.numberToString ?? String);
  }
  return ok;
}

/** Parse and evaluate a query (see evalTreePrint). */
export function evalExpr(expr: string, data: unknown, opts: EvalOptions = {}): boolean {
  return evalTreePrint(parseQuery(expr), data, opts);
}
