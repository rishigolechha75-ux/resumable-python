/** Recursive-descent parser for the supported Python subset. */
import type { Arg, Comp, Expr, Handler, Params, Stmt } from './ast.ts';
import { type FPart, PySyntaxError, type Token, tokenize } from './lexer.ts';

/** Binary operator precedence; higher binds tighter. */
const BINARY: Record<string, number> = {
  '|': 1, '^': 2, '&': 3, '<<': 4, '>>': 4, '+': 5, '-': 5, '*': 6, '/': 6, '//': 6, '%': 6, '@': 6,
};
const AUG = new Set(['+=', '-=', '*=', '/=', '//=', '%=', '**=', '>>=', '<<=', '&=', '|=', '^=']);
const MAX_DEPTH = 120;

export function parseModule(src: string): Stmt[] {
  const p = new Parser(tokenize(src));
  const body: Stmt[] = [];
  while (p.tok.type !== 'eof') p.statement(body);
  return body;
}

class Parser {
  toks: Token[];
  pos = 0;
  depth = 0;
  tok: Token;

  constructor(toks: Token[]) {
    this.toks = toks;
    this.tok = toks[0];
  }

  next(): Token {
    const t = this.tok;
    this.tok = this.toks[++this.pos] ?? this.toks[this.toks.length - 1];
    return t;
  }
  fail(msg = 'invalid syntax'): never { throw new PySyntaxError(msg, this.tok.line); }
  isOp(v: string) { return this.tok.type === 'op' && this.tok.value === v; }
  isKw(v: string) { return this.tok.type === 'kw' && this.tok.value === v; }
  eatOp(v: string) { if (this.isOp(v)) { this.next(); return true; } return false; }
  eatKw(v: string) { if (this.isKw(v)) { this.next(); return true; } return false; }
  needOp(v: string) { if (!this.eatOp(v)) this.fail(v === ':' ? "expected ':'" : 'invalid syntax'); }
  needKw(v: string) { if (!this.eatKw(v)) this.fail(); }
  name(): string { if (this.tok.type !== 'name') this.fail(); return this.next().value; }

  nested<T>(f: () => T): T {
    if (++this.depth > MAX_DEPTH) this.fail('too many nested expressions or blocks');
    try { return f(); } finally { this.depth--; }
  }

  // ---- statements ----

  block(): Stmt[] {
    return this.nested(() => {
      this.needOp(':');
      const out: Stmt[] = [];
      if (this.tok.type !== 'newline') { this.simpleLine(out); return out; }
      this.next();
      if ((this.tok.type as string) !== 'indent') this.fail('expected an indented block');
      this.next();
      while ((this.tok.type as string) !== 'dedent' && (this.tok.type as string) !== 'eof') this.statement(out);
      this.next();
      return out;
    });
  }

  simpleLine(out: Stmt[]) {
    for (;;) {
      out.push(this.simple());
      if (this.eatOp(';')) { if (this.tok.type === 'newline') break; continue; }
      break;
    }
    if (this.tok.type !== 'newline') this.fail();
    this.next();
  }

  statement(out: Stmt[]) {
    const { type, value, line } = this.tok;
    if (type === 'indent') this.fail('unexpected indent');
    if (type === 'op' && value === '@') {
      const decs: Expr[] = [];
      while (this.eatOp('@')) { decs.push(this.namedExpr()); if (this.next().type !== 'newline') this.fail(); }
      if (this.isKw('def')) out.push(this.def(decs));
      else if (this.isKw('class')) out.push(this.cls(decs));
      else this.fail();
      return;
    }
    if (type === 'kw') {
      switch (value) {
        case 'if': out.push(this.ifStmt()); return;
        case 'while': {
          this.next();
          const c = this.namedExpr();
          const body = this.block();
          out.push({ t: 'While', c, body, orelse: this.eatKw('else') ? this.block() : [], line });
          return;
        }
        case 'for': {
          this.next();
          const target = this.targetList();
          this.needKw('in');
          const iter = this.exprList(true);
          const body = this.block();
          out.push({ t: 'For', target, iter, body, orelse: this.eatKw('else') ? this.block() : [], line });
          return;
        }
        case 'def': out.push(this.def([])); return;
        case 'class': out.push(this.cls([])); return;
        case 'try': out.push(this.tryStmt()); return;
        case 'with': {
          this.next();
          const items: { ctx: Expr; as: Expr | null }[] = [];
          const paren = this.isOp('(') && this.withParens();
          if (paren) this.next();
          do {
            if (paren && this.isOp(')')) break;
            const ctx = this.expr();
            let as: Expr | null = null;
            if (this.eatKw('as')) { as = this.primary(); this.checkTarget(as); }
            items.push({ ctx, as });
          } while (this.eatOp(','));
          if (paren) this.needOp(')');
          out.push({ t: 'With', items, body: this.block(), line });
          return;
        }
        case 'async': this.fail('async functions are not supported');
      }
    }
    this.simpleLine(out);
  }

  /** Looks ahead to tell `with (a as b, c):` from `with (expr).attr:`. */
  withParens(): boolean {
    let n = 0;
    for (let i = this.pos; i < this.toks.length; i++) {
      const t = this.toks[i];
      if (t.type !== 'op') continue;
      if ('([{'.includes(t.value)) n++;
      else if (')]}'.includes(t.value) && --n === 0) {
        const after = this.toks[i + 1];
        return after.type === 'op' && after.value === ':';
      }
    }
    return false;
  }

  ifStmt(): Stmt {
    const line = this.next().line;
    const c = this.namedExpr();
    const a = this.block();
    let b: Stmt[] = [];
    if (this.isKw('elif')) b = [this.nested(() => this.ifStmt())];
    else if (this.eatKw('else')) b = this.block();
    return { t: 'If', c, a, b, line };
  }

  tryStmt(): Stmt {
    const line = this.next().line;
    const body = this.block();
    const handlers: Handler[] = [];
    while (this.isKw('except')) {
      const hl = this.next().line;
      if (this.isOp('*')) this.fail('except* is not supported');
      let type: Expr | null = null;
      let name: string | null = null;
      if (!this.isOp(':')) {
        type = this.expr();
        if (this.eatKw('as')) name = this.name();
      } 
      handlers.push({ type, name, body: this.block(), line: hl });
    }
    handlers.forEach((h, i) => { if (!h.type && i < handlers.length - 1) throw new PySyntaxError("default 'except:' must be last", h.line); });
    const orelse = handlers.length && this.eatKw('else') ? this.block() : [];
    const fin = this.eatKw('finally') ? this.block() : [];
    if (!handlers.length && !fin.length) this.fail("expected 'except' or 'finally' block");
    return { t: 'Try', body, handlers, orelse, fin, line };
  }

  def(decs: Expr[]): Stmt {
    const line = this.next().line;
    const name = this.name();
    this.needOp('(');
    const params = this.params(')', true);
    this.needOp(')');
    if (this.eatOp('->')) this.expr();
    return { t: 'Def', name, params, body: this.block(), decs, line };
  }

  params(end: string, annotations: boolean): Params {
    const p: Params = { pos: [], posOnly: 0, vararg: null, kwonly: [], kwarg: null };
    const seen = new Set<string>();
    let star = false;
    const one = (): string => {
      const n = this.name();
      if (seen.has(n)) this.fail(`duplicate argument '${n}' in function definition`);
      seen.add(n);
      if (annotations && this.eatOp(':')) this.expr();
      return n;
    };
    while (!this.isOp(end)) {
      if (p.kwarg) this.fail('arguments cannot follow var-keyword argument');
      if (this.eatOp('**')) p.kwarg = one();
      else if (this.eatOp('*')) {
        if (star) this.fail('* argument may appear only once');
        star = true;
        if (!this.isOp(',')) p.vararg = one();
        else if (this.toks[this.pos + 1].value === end) this.fail('named arguments must follow bare *');
      } else if (this.eatOp('/')) {
        if (star || p.posOnly || !p.pos.length) this.fail();
        p.posOnly = p.pos.length;
      } else {
        const a: Arg = { name: one(), def: null };
        if (this.eatOp('=')) a.def = this.expr();
        else if (!star && p.pos.some((x) => x.def)) this.fail('parameter without a default follows parameter with a default');
        (star ? p.kwonly : p.pos).push(a);
      }
      if (!this.eatOp(',')) break;
    }
    return p;
  }

  cls(decs: Expr[]): Stmt {
    const line = this.next().line;
    const name = this.name();
    const bases: Expr[] = [];
    if (this.eatOp('(')) {
      while (!this.isOp(')')) {
        if (this.tok.type === 'name' && this.toks[this.pos + 1].value === '=') this.fail('class keyword arguments are not supported');
        bases.push(this.expr());
        if (!this.eatOp(',')) break;
      }
      this.needOp(')');
    }
    return { t: 'Class', name, bases, body: this.block(), decs, line };
  }

  simple(): Stmt {
    const { type, value, line } = this.tok;
    if (type === 'kw') {
      switch (value) {
        case 'pass': this.next(); return { t: 'Pass', line };
        case 'break': this.next(); return { t: 'Break', line };
        case 'continue': this.next(); return { t: 'Continue', line };
        case 'return': this.next(); return { t: 'Return', v: this.atEnd() ? null : this.exprList(true), line };
        case 'raise': {
          this.next();
          const e = this.atEnd() ? null : this.expr();
          return { t: 'Raise', e, cause: e && this.eatKw('from') ? this.expr() : null, line };
        }
        case 'global': case 'nonlocal': {
          this.next();
          const names = [this.name()];
          while (this.eatOp(',')) names.push(this.name());
          return { t: value === 'global' ? 'Global' : 'Nonlocal', names, line };
        }
        case 'assert': {
          this.next();
          const c = this.expr();
          return { t: 'Assert', c, msg: this.eatOp(',') ? this.expr() : null, line };
        }
        case 'del': {
          this.next();
          const e = this.exprList(false);
          const targets = e.t === 'Tuple' ? e.es : [e];
          for (const x of targets) if (!['Name', 'Attr', 'Sub'].includes(x.t)) this.fail('cannot delete expression');
          return { t: 'Del', targets, line };
        }
        case 'import': {
          this.next();
          const names: { mod: string; as: string | null }[] = [];
          do names.push({ mod: this.dotted(), as: this.eatKw('as') ? this.name() : null }); while (this.eatOp(','));
          return { t: 'Import', names, line };
        }
        case 'from': {
          this.next();
          if (this.isOp('.') || this.isOp('...')) this.fail('relative imports are not supported');
          const mod = this.dotted();
          this.needKw('import');
          if (this.eatOp('*')) return { t: 'ImportFrom', mod, names: [{ name: '*', as: null }], line };
          const paren = this.eatOp('(');
          const names: { name: string; as: string | null }[] = [];
          do {
            if (paren && this.isOp(')')) break;
            names.push({ name: this.name(), as: this.eatKw('as') ? this.name() : null });
          } while (this.eatOp(','));
          if (paren) this.needOp(')');
          return { t: 'ImportFrom', mod, names, line };
        }
      }
    }
    const first = this.exprList(true);
    if (this.isOp('=')) {
      const targets = [first];
      let v = first;
      while (this.eatOp('=')) { v = this.exprList(true); targets.push(v); }
      targets.pop();
      targets.forEach((x) => this.checkTarget(x));
      return { t: 'Assign', targets, v, line };
    }
    if (this.tok.type === 'op' && AUG.has(this.tok.value)) {
      const op = this.next().value.slice(0, -1);
      if (!['Name', 'Attr', 'Sub'].includes(first.t)) this.fail(`'${describe(first)}' is an illegal expression for augmented assignment`);
      return { t: 'AugAssign', target: first, op, v: this.exprList(true), line };
    }
    if (this.isOp(':') && ['Name', 'Attr', 'Sub'].includes(first.t)) {
      this.next();
      this.expr();
      return { t: 'AnnAssign', target: first, v: this.eatOp('=') ? this.exprList(true) : null, line };
    }
    return { t: 'Expr', e: first, line };
  }

  dotted(): string {
    let s = this.name();
    while (this.eatOp('.')) s += '.' + this.name();
    return s;
  }

  atEnd() { return this.tok.type === 'newline' || this.isOp(';'); }

  checkTarget(e: Expr) {
    if (e.t === 'Name' || e.t === 'Attr' || e.t === 'Sub') return;
    if (e.t === 'Star') { this.checkTarget(e.e); return; }
    if (e.t === 'Tuple' || e.t === 'List') {
      if (e.es.filter((x) => x.t === 'Star').length > 1) this.fail('multiple starred expressions in assignment');
      e.es.forEach((x) => this.checkTarget(x));
      return;
    }
    this.fail(`cannot assign to ${describe(e)}`);
  }

  targetList(): Expr {
    const line = this.tok.line;
    const one = (): Expr => {
      const l = this.tok.line;
      const e = this.eatOp('*') ? ({ t: 'Star', e: this.primary(), line: l } as Expr) : this.primary();
      this.checkTarget(e);
      return e;
    };
    const first = one();
    if (!this.isOp(',')) return first;
    const es = [first];
    while (this.eatOp(',')) { if (this.isKw('in')) break; es.push(one()); }
    return { t: 'Tuple', es, line };
  }

  // ---- expressions ----

  /** Comma-separated expressions; more than one makes a tuple. */
  exprList(star: boolean): Expr {
    const line = this.tok.line;
    if (this.isKw('yield')) return this.yieldExpr();
    const one = () => (star && this.isOp('*') ? this.starExpr() : this.namedExpr());
    const first = one();
    if (!this.isOp(',')) return first;
    const es = [first];
    while (this.eatOp(',')) {
      if (this.atEnd() || this.isOp('=') || this.isOp(')') || this.isOp(':') || this.isOp(']')) break;
      es.push(one());
    }
    return { t: 'Tuple', es, line };
  }

  starExpr(): Expr {
    const line = this.next().line;
    return { t: 'Star', e: this.binary(1), line };
  }

  yieldExpr(): Expr {
    const line = this.next().line;
    if (this.eatKw('from')) return { t: 'YieldFrom', e: this.expr(), line };
    const none = this.atEnd() || this.isOp(')') || this.isOp('=') || this.isOp(']');
    return { t: 'Yield', e: none ? null : this.exprList(true), line };
  }

  namedExpr(): Expr {
    if (this.tok.type === 'name' && this.toks[this.pos + 1].type === 'op' && this.toks[this.pos + 1].value === ':=') {
      const { value, line } = this.next();
      this.next();
      return { t: 'Walrus', id: value, e: this.expr(), line };
    }
    return this.expr();
  }

  expr(): Expr {
    return this.nested(() => {
      const line = this.tok.line;
      if (this.eatKw('lambda')) {
        const params = this.params(':', false);
        this.needOp(':');
        return { t: 'Lambda', params, body: this.expr(), line } as Expr;
      }
      const a = this.or();
      if (!this.eatKw('if')) return a;
      const c = this.or();
      if (!this.eatKw('else')) this.fail("expected 'else' after 'if' expression");
      return { t: 'IfExp', c, a, b: this.expr(), line } as Expr;
    });
  }

  or(): Expr {
    const line = this.tok.line;
    const vs = [this.and()];
    while (this.eatKw('or')) vs.push(this.and());
    return vs.length === 1 ? vs[0] : { t: 'Bool', op: 'or', vs, line };
  }

  and(): Expr {
    const line = this.tok.line;
    const vs = [this.not()];
    while (this.eatKw('and')) vs.push(this.not());
    return vs.length === 1 ? vs[0] : { t: 'Bool', op: 'and', vs, line };
  }

  not(): Expr {
    const line = this.tok.line;
    if (this.eatKw('not')) return this.nested(() => ({ t: 'Unary', op: 'not', e: this.not(), line }));
    return this.comparison();
  }

  comparison(): Expr {
    const line = this.tok.line;
    const l = this.binary(1);
    const ops: string[] = [];
    const rs: Expr[] = [];
    for (;;) {
      let op: string | null = null;
      if (this.tok.type === 'op' && ['<', '>', '==', '>=', '<=', '!='].includes(this.tok.value)) op = this.next().value;
      else if (this.isKw('in')) { this.next(); op = 'in'; }
      else if (this.isKw('is')) { this.next(); op = this.eatKw('not') ? 'is not' : 'is'; }
      else if (this.isKw('not') && this.toks[this.pos + 1].value === 'in') { this.next(); this.next(); op = 'not in'; }
      if (!op) break;
      ops.push(op);
      rs.push(this.binary(1));
    }
    return ops.length ? { t: 'Compare', l, ops, rs, line } : l;
  }

  binary(min: number): Expr {
    let l = this.unary();
    for (;;) {
      const prec = this.tok.type === 'op' ? BINARY[this.tok.value] : undefined;
      if (prec === undefined || prec < min) return l;
      const { value: op, line } = this.next();
      l = { t: 'BinOp', op, l, r: this.binary(prec + 1), line };
    }
  }

  unary(): Expr {
    const { line, value } = this.tok;
    if (this.isOp('-') || this.isOp('+') || this.isOp('~')) {
      this.next();
      const e = this.nested(() => this.unary());
      if (value === '-' && e.t === 'Const' && typeof e.v === 'number' && e.v !== 0) return { t: 'Const', v: -e.v, line };
      return { t: 'Unary', op: value, e, line };
    }
    const base = this.primary();
    if (this.isOp('**')) {
      const l = this.next().line;
      return { t: 'BinOp', op: '**', l: base, r: this.nested(() => this.unary()), line: l };
    }
    return base;
  }

  primary(): Expr {
    let e = this.atom();
    for (;;) {
      const line = this.tok.line;
      if (this.eatOp('.')) e = { t: 'Attr', e, name: this.name(), line };
      else if (this.eatOp('(')) e = this.call(e, line);
      else if (this.eatOp('[')) {
        const f = e;
        e = this.nested(() => ({ t: 'Sub', e: f, i: this.subscript(), line }) as Expr);
        this.needOp(']');
      } else return e;
    }
  }

  call(f: Expr, line: number): Expr {
    const args: Expr[] = [];
    const kws: { name: string | null; v: Expr }[] = [];
    while (!this.isOp(')')) {
      const l = this.tok.line;
      if (this.eatOp('**')) kws.push({ name: null, v: this.expr() });
      else if (this.isOp('*')) args.push(this.starExpr());
      else if (this.tok.type === 'name' && this.toks[this.pos + 1].type === 'op' && this.toks[this.pos + 1].value === '=') {
        const name = this.next().value;
        this.next();
        if (kws.some((k) => k.name === name)) this.fail(`keyword argument repeated: ${name}`);
        kws.push({ name, v: this.expr() });
      } else {
        const e = this.namedExpr();
        if (this.isKw('for')) args.push(this.comp('gen', e, null, l));
        else {
          if (kws.length) this.fail(kws.some((k) => k.name === null) ? 'positional argument follows keyword argument unpacking' : 'positional argument follows keyword argument');
          args.push(e);
        }
      }
      if (!this.eatOp(',')) break;
    }
    if (!this.isOp(')')) this.fail('invalid syntax. Perhaps you forgot a comma?');
    this.next();
    return { t: 'Call', f, args, kws, line };
  }

  subscript(): Expr {
    const line = this.tok.line;
    const one = (): Expr => {
      const l = this.tok.line;
      let a: Expr | null = null;
      if (!this.isOp(':')) { a = this.isOp('*') ? this.starExpr() : this.namedExpr(); if (!this.isOp(':')) return a; }
      this.needOp(':');
      const stop = () => this.isOp(':') || this.isOp(']') || this.isOp(',');
      const b = stop() ? null : this.expr();
      const c = this.eatOp(':') && !stop() ? this.expr() : null;
      return { t: 'Slice', a, b, c, line: l };
    };
    const first = one();
    if (!this.isOp(',')) return first;
    const es = [first];
    while (this.eatOp(',')) { if (this.isOp(']')) break; es.push(one()); }
    return { t: 'Tuple', es, line };
  }

  comp(kind: 'list' | 'set' | 'dict' | 'gen', elt: Expr, val: Expr | null, line: number): Expr {
    const gens: Comp[] = [];
    while (this.eatKw('for')) {
      const target = this.targetList();
      this.needKw('in');
      const iter = this.or();
      const ifs: Expr[] = [];
      while (this.eatKw('if')) {
        if (this.tok.type === 'name' && this.toks[this.pos + 1].value === ':=') ifs.push(this.namedExpr());
        else ifs.push(this.or());
      }
      gens.push({ target, iter, ifs });
    }
    return { t: 'Comp', kind, elt, val, gens, line };
  }

  atom(): Expr {
    const { type, value, line } = this.tok;
    switch (type) {
      case 'name': this.next(); return { t: 'Name', id: value, line };
      case 'int': {
        this.next();
        const b = BigInt(value);
        const n = Number(b);
        return { t: 'Const', v: Number.isSafeInteger(n) ? n : b, line };
      }
      case 'float': this.next(); return { t: 'Const', v: { float: Number(value) }, line };
      case 'str': case 'fstr': return this.strings();
      case 'kw':
        if (value === 'None') { this.next(); return { t: 'Const', v: null, line }; }
        if (value === 'True' || value === 'False') { this.next(); return { t: 'Const', v: value === 'True', line }; }
        if (value === 'await') this.fail('await is not supported');
        return this.fail();
      case 'op': break;
      default: return this.fail(type === 'indent' ? 'unexpected indent' : 'invalid syntax');
    }
    if (value === '...') { this.next(); return { t: 'Const', v: { ellipsis: true }, line }; }
    if (value !== '(' && value !== '[' && value !== '{') return this.fail();
    return this.nested(() => (value === '(' ? this.paren() : value === '[' ? this.list() : this.brace()));
  }

  paren(): Expr {
    const line = this.next().line;
    if (this.eatOp(')')) return { t: 'Tuple', es: [], line };
    if (this.isKw('yield')) { const y = this.yieldExpr(); this.needOp(')'); return y; }
    const e = this.isOp('*') ? this.starExpr() : this.namedExpr();
    if (this.isKw('for')) { const g = this.comp('gen', e, null, line); this.needOp(')'); return g; }
    if (!this.isOp(',')) {
      if (e.t === 'Star') this.fail('cannot use starred expression here');
      if (!this.isOp(')')) this.fail('invalid syntax. Perhaps you forgot a comma?');
      this.next();
      return e;
    }
    const es = [e];
    while (this.eatOp(',')) { if (this.isOp(')')) break; es.push(this.isOp('*') ? this.starExpr() : this.namedExpr()); }
    this.needOp(')');
    return { t: 'Tuple', es, line };
  }

  list(): Expr {
    const line = this.next().line;
    const es: Expr[] = [];
    while (!this.isOp(']')) {
      const e = this.isOp('*') ? this.starExpr() : this.namedExpr();
      if (!es.length && this.isKw('for')) { const c = this.comp('list', e, null, line); this.needOp(']'); return c; }
      es.push(e);
      if (!this.eatOp(',')) break;
    }
    if (!this.isOp(']')) this.fail('invalid syntax. Perhaps you forgot a comma?');
    this.next();
    return { t: 'List', es, line };
  }

  brace(): Expr {
    const line = this.next().line;
    if (this.eatOp('}')) return { t: 'Dict', ks: [], vs: [], line };
    const ks: (Expr | null)[] = [];
    const vs: Expr[] = [];
    if (this.eatOp('**')) { ks.push(null); vs.push(this.binary(1)); }
    else {
      const e = this.isOp('*') ? this.starExpr() : this.namedExpr();
      if (!this.eatOp(':')) {
        if (this.isKw('for')) { const c = this.comp('set', e, null, line); this.needOp('}'); return c; }
        const es = [e];
        while (this.eatOp(',')) { if (this.isOp('}')) break; es.push(this.isOp('*') ? this.starExpr() : this.namedExpr()); }
        this.needOp('}');
        return { t: 'Set', es, line };
      }
      const v = this.expr();
      if (this.isKw('for')) { const c = this.comp('dict', e, v, line); this.needOp('}'); return c; }
      ks.push(e); vs.push(v);
    }
    while (this.eatOp(',')) {
      if (this.isOp('}')) break;
      if (this.eatOp('**')) { ks.push(null); vs.push(this.binary(1)); continue; }
      ks.push(this.expr());
      this.needOp(':');
      vs.push(this.expr());
    }
    this.needOp('}');
    return { t: 'Dict', ks, vs, line };
  }

  strings(): Expr {
    const line = this.tok.line;
    const parts: FPart[] = [];
    let formatted = false;
    while (this.tok.type === 'str' || this.tok.type === 'fstr') {
      const t = this.next();
      if (t.type === 'fstr') { formatted = true; parts.push(...t.parts!); } else parts.push(t.value);
    }
    if (!formatted) return { t: 'Const', v: parts.join(''), line };
    return this.fstring(parts, line);
  }

  fstring(parts: FPart[], line: number): Expr {
    const out: (string | { e: Expr; conv: string; spec: Expr | null })[] = [];
    for (const p of parts) {
      if (typeof p === 'string') { out.push(p); continue; }
      if (p.debug !== null) out.push(p.debug);
      const sub = new Parser(tokenize('(' + p.src + ')').map((t) => ({ ...t, line: p.line })));
      sub.depth = this.depth + 1;
      const e = sub.exprList(true);
      if (sub.tok.type !== 'newline') throw new PySyntaxError('f-string: invalid syntax', p.line);
      const conv = p.conv || (p.debug !== null && !p.spec ? 'r' : '');
      out.push({ e, conv, spec: p.spec ? this.fstring(p.spec, p.line) : null });
    }
    return { t: 'FStr', parts: out, line };
  }
}

function describe(e: Expr): string {
  switch (e.t) {
    case 'Const': return e.v === null ? 'None' : e.v === true ? 'True' : e.v === false ? 'False' : 'literal';
    case 'Call': return 'function call';
    case 'Compare': return 'comparison';
    case 'Lambda': return 'lambda';
    case 'IfExp': return 'conditional expression';
    case 'FStr': return 'f-string expression';
    case 'Tuple': return 'tuple';
    case 'List': return 'list';
    default: return 'expression';
  }
}
