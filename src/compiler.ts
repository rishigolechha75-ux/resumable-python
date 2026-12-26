/**
 * Compiles the syntax tree to bytecode. Compilation is deterministic: the same
 * source always yields the same code table, so a snapshot can refer to code by
 * index and carry only the source.
 */
import type { Comp, Expr, Params, Stmt } from './ast.ts';
import { PySyntaxError } from './lexer.ts';
import { ELLIPSIS, PyCode, PyFloat, PyTuple, type Value } from './objects.ts';
import { BINARY_OPS, COMPARE_OPS, FN_CLOSURE, FN_DEFAULTS, FN_KWDEFAULTS, Op, UNARY_OPS } from './opcodes.ts';
import { parseModule } from './parser.ts';

const MAX_INSTRUCTIONS = 1_000_000;

type ScopeNode = Stmt | Expr | null;

class Scope {
  bound = new Set<string>();
  used = new Set<string>();
  globals = new Set<string>();
  nonlocals = new Set<string>();
  cells = new Set<string>();
  frees = new Set<string>();
  isGen = false;
  children: Scope[] = [];
  kind: 'module' | 'class' | 'function';
  parent: Scope | null;
  isComp: boolean;
  constructor(kind: 'module' | 'class' | 'function', parent: Scope | null, isComp = false) {
    this.kind = kind;
    this.parent = parent;
    this.isComp = isComp;
    parent?.children.push(this);
  }
}

/** First pass: which names each scope binds and uses. */
class Analyzer {
  scopes = new Map<ScopeNode, Scope>();

  analyze(body: Stmt[]): Map<ScopeNode, Scope> {
    const top = new Scope('module', null);
    this.scopes.set(null, top);
    this.stmts(body, top);
    this.resolve(top);
    return this.scopes;
  }

  resolve(s: Scope) {
    if (s.kind !== 'module') {
      for (const n of s.nonlocals) if (!this.capture(s, n)) throw new PySyntaxError(`no binding for nonlocal '${n}' found`, 1);
      for (const n of s.used) if (!s.bound.has(n) && !s.globals.has(n) && !s.nonlocals.has(n)) this.capture(s, n);
    }
    s.children.forEach((c) => this.resolve(c));
  }

  /** Marks `name` as free in `s` if an enclosing function binds it. */
  capture(s: Scope, name: string): boolean {
    let p = s.parent;
    const between: Scope[] = [];
    while (p) {
      if (p.kind === 'function') {
        if (p.globals.has(name)) return false;
        if (p.bound.has(name) && !p.nonlocals.has(name)) {
          p.cells.add(name);
          s.frees.add(name);
          between.forEach((b) => b.frees.add(name));
          return true;
        }
      }
      if (p.kind !== 'module') between.push(p);
      p = p.parent;
    }
    return false;
  }

  bind(s: Scope, name: string) { s.bound.add(name); }

  stmts(list: Stmt[], s: Scope) { for (const x of list) this.stmt(x, s); }

  params(p: Params, outer: Scope, inner: Scope) {
    for (const a of [...p.pos, ...p.kwonly]) { if (a.def) this.expr(a.def, outer); this.bind(inner, a.name); }
    if (p.vararg) this.bind(inner, p.vararg);
    if (p.kwarg) this.bind(inner, p.kwarg);
  }

  stmt(x: Stmt, s: Scope) {
    switch (x.t) {
      case 'Expr': this.expr(x.e, s); break;
      case 'Assign': this.expr(x.v, s); x.targets.forEach((t) => this.target(t, s)); break;
      case 'AugAssign': this.expr(x.v, s); this.target(x.target, s); this.expr(x.target, s); break;
      case 'AnnAssign': if (x.v) this.expr(x.v, s); this.target(x.target, s); break;
      case 'Return':
        if (s.kind !== 'function') throw new PySyntaxError("'return' outside function", x.line);
        if (x.v) this.expr(x.v, s);
        break;
      case 'If': this.expr(x.c, s); this.stmts(x.a, s); this.stmts(x.b, s); break;
      case 'While': this.expr(x.c, s); this.stmts(x.body, s); this.stmts(x.orelse, s); break;
      case 'For': this.expr(x.iter, s); this.target(x.target, s); this.stmts(x.body, s); this.stmts(x.orelse, s); break;
      case 'Def': {
        x.decs.forEach((d) => this.expr(d, s));
        this.bind(s, x.name);
        const f = new Scope('function', s);
        this.scopes.set(x, f);
        this.params(x.params, s, f);
        this.stmts(x.body, f);
        break;
      }
      case 'Class': {
        x.decs.forEach((d) => this.expr(d, s));
        x.bases.forEach((d) => this.expr(d, s));
        this.bind(s, x.name);
        const c = new Scope('class', s);
        this.scopes.set(x, c);
        this.stmts(x.body, c);
        break;
      }
      case 'Try':
        this.stmts(x.body, s);
        for (const h of x.handlers) { if (h.type) this.expr(h.type, s); if (h.name) this.bind(s, h.name); this.stmts(h.body, s); }
        this.stmts(x.orelse, s);
        this.stmts(x.fin, s);
        break;
      case 'With': for (const i of x.items) { this.expr(i.ctx, s); if (i.as) this.target(i.as, s); } this.stmts(x.body, s); break;
      case 'Raise': if (x.e) this.expr(x.e, s); if (x.cause) this.expr(x.cause, s); break;
      case 'Assert': this.expr(x.c, s); if (x.msg) this.expr(x.msg, s); break;
      case 'Del': x.targets.forEach((t) => this.target(t, s)); break;
      case 'Global': case 'Nonlocal':
        if (x.t === 'Nonlocal' && s.kind === 'module') throw new PySyntaxError('nonlocal declaration not allowed at module level', x.line);
        for (const n of x.names) {
          if (s.bound.has(n)) throw new PySyntaxError(`name '${n}' is assigned to before ${x.t.toLowerCase()} declaration`, x.line);
          if (s.used.has(n)) throw new PySyntaxError(`name '${n}' is used prior to ${x.t.toLowerCase()} declaration`, x.line);
          (x.t === 'Global' ? s.globals : s.nonlocals).add(n);
        }
        break;
      case 'Import': for (const n of x.names) this.bind(s, n.as ?? n.mod.split('.')[0]); break;
      case 'ImportFrom':
        if (x.names[0].name === '*' && s.kind !== 'module') throw new PySyntaxError('import * only allowed at module level', x.line);
        for (const n of x.names) if (n.name !== '*') this.bind(s, n.as ?? n.name);
        break;
      default: break;
    }
  }

  target(e: Expr, s: Scope) {
    switch (e.t) {
      case 'Name': this.bind(s, e.id); break;
      case 'Tuple': case 'List': e.es.forEach((x) => this.target(x, s)); break;
      case 'Star': this.target(e.e, s); break;
      default: this.expr(e, s);
    }
  }

  expr(e: Expr, s: Scope) {
    switch (e.t) {
      case 'Name': s.used.add(e.id); break;
      case 'BinOp': this.expr(e.l, s); this.expr(e.r, s); break;
      case 'Unary': case 'Star': case 'Attr': this.expr(e.e, s); break;
      case 'Bool': e.vs.forEach((x) => this.expr(x, s)); break;
      case 'Compare': this.expr(e.l, s); e.rs.forEach((x) => this.expr(x, s)); break;
      case 'Call': this.expr(e.f, s); e.args.forEach((x) => this.expr(x, s)); e.kws.forEach((k) => this.expr(k.v, s)); break;
      case 'Sub': this.expr(e.e, s); this.expr(e.i, s); break;
      case 'Slice': for (const x of [e.a, e.b, e.c]) if (x) this.expr(x, s); break;
      case 'Tuple': case 'List': case 'Set': e.es.forEach((x) => this.expr(x, s)); break;
      case 'Dict': e.ks.forEach((k) => k && this.expr(k, s)); e.vs.forEach((v) => this.expr(v, s)); break;
      case 'IfExp': this.expr(e.c, s); this.expr(e.a, s); this.expr(e.b, s); break;
      case 'Lambda': {
        const f = new Scope('function', s);
        this.scopes.set(e, f);
        this.params(e.params, s, f);
        this.expr(e.body, f);
        break;
      }
      case 'Comp': {
        this.expr(e.gens[0].iter, s);
        const f = new Scope('function', s, true);
        this.scopes.set(e, f);
        this.bind(f, '.0');
        if (e.kind === 'gen') f.isGen = true;
        e.gens.forEach((g, i) => {
          if (i > 0) this.expr(g.iter, f);
          this.target(g.target, f);
          g.ifs.forEach((c) => this.expr(c, f));
        });
        this.expr(e.elt, f);
        if (e.val) this.expr(e.val, f);
        break;
      }
      case 'FStr': for (const p of e.parts) if (typeof p !== 'string') { this.expr(p.e, s); if (p.spec) this.expr(p.spec, s); } break;
      case 'Walrus': {
        this.expr(e.e, s);
        // Inside a comprehension the name belongs to the enclosing real scope.
        let o = s;
        while (o.isComp) o = o.parent!;
        if (o !== s && o.kind === 'class') throw new PySyntaxError('assignment expression within a comprehension cannot be used in a class body', e.line);
        if (!o.globals.has(e.id) && !o.nonlocals.has(e.id)) this.bind(o, e.id);
        if (o !== s) (o.kind === 'module' || o.globals.has(e.id) ? s.globals : s.nonlocals).add(e.id);
        break;
      }
      case 'Yield': case 'YieldFrom':
        if (s.kind !== 'function') throw new PySyntaxError("'yield' outside function", e.line);
        if (s.isComp) throw new PySyntaxError("'yield' inside comprehension", e.line);
        s.isGen = true;
        if (e.e) this.expr(e.e, s);
        break;
      default: break;
    }
  }
}

interface Label { pc: number; refs: number[] }

/** A construct that needs cleanup when control leaves it early. */
type FBlock =
  | { k: 'while' | 'for'; brk: Label; cont: Label }
  | { k: 'try' | 'handler' | 'finend' | 'with' | 'value' }
  | { k: 'finally'; body: Stmt[] };

/** Second pass: emits code for one scope. */
class Unit {
  ops: number[] = [];
  lines: number[] = [];
  consts: Value[] = [];
  constKeys = new Map<string, number>();
  names: string[] = [];
  nameIdx = new Map<string, number>();
  vars: string[] = [];
  varIdx = new Map<string, number>();
  cellIdx = new Map<string, number>();
  blocks: FBlock[] = [];
  line = 1;
  mod: ModuleCompiler;
  scope: Scope;
  name: string;
  qual: string;

  constructor(mod: ModuleCompiler, scope: Scope, name: string, qual: string) {
    this.mod = mod;
    this.scope = scope;
    this.name = name;
    this.qual = qual;
    for (const n of [...scope.cells, ...scope.frees]) this.cellIdx.set(n, this.cellIdx.size);
  }

  emit(op: Op, arg = 0) {
    // `finally` bodies are emitted once per exit path, so nesting them can grow
    // code exponentially. The cap turns that into an error instead of a hang.
    if (++this.mod.emitted > MAX_INSTRUCTIONS) throw new PySyntaxError('program is too large', this.line);
    this.ops.push(op, arg);
    this.lines.push(this.line);
  }
  label(): Label { return { pc: -1, refs: [] }; }
  jump(op: Op, l: Label) { this.emit(op, l.pc); if (l.pc < 0) l.refs.push(this.ops.length - 1); }
  place(l: Label) { l.pc = this.ops.length; for (const r of l.refs) this.ops[r] = l.pc; }

  constIdx(v: Value): number {
    const key = v instanceof PyFloat ? 'f' + (Object.is(v.v, -0) ? '-0' : v.v)
      : v instanceof PyTuple ? 't' + v.items.map((x) => JSON.stringify(x)).join()
      : v instanceof PyCode ? 'c' + v.index : v === ELLIPSIS ? 'e' : typeof v + String(v);
    let i = this.constKeys.get(key);
    if (i === undefined) { i = this.consts.length; this.consts.push(v); this.constKeys.set(key, i); }
    return i;
  }
  loadConst(v: Value) { this.emit(Op.LOAD_CONST, this.constIdx(v)); }
  nameOf(n: string): number {
    let i = this.nameIdx.get(n);
    if (i === undefined) { i = this.names.length; this.names.push(n); this.nameIdx.set(n, i); }
    return i;
  }
  varOf(n: string): number {
    let i = this.varIdx.get(n);
    if (i === undefined) { i = this.vars.length; this.vars.push(n); this.varIdx.set(n, i); }
    return i;
  }

  access(name: string, fast: Op, deref: Op, global: Op, named: Op) {
    const s = this.scope;
    const cell = this.cellIdx.get(name);
    if (cell !== undefined && !(s.kind === 'class' && s.bound.has(name) && !s.nonlocals.has(name))) this.emit(deref, cell);
    else if (s.kind === 'function' && s.bound.has(name) && !s.globals.has(name)) this.emit(fast, this.varOf(name));
    else if (s.kind === 'class' && !s.globals.has(name)) this.emit(named, this.nameOf(name));
    else this.emit(global, this.nameOf(name));
  }
  load(name: string) { this.access(name, Op.LOAD_FAST, Op.LOAD_DEREF, Op.LOAD_GLOBAL, Op.LOAD_NAME); }
  store(name: string) { this.access(name, Op.STORE_FAST, Op.STORE_DEREF, Op.STORE_GLOBAL, Op.STORE_NAME); }
  del(name: string) { this.access(name, Op.DELETE_FAST, Op.DELETE_DEREF, Op.DELETE_GLOBAL, Op.DELETE_NAME); }

  finish(params: Params | null): PyCode {
    const s = this.scope;
    const cellParams: number[] = [];
    if (params) {
      const all = [...params.pos, ...params.kwonly].map((a) => a.name);
      if (params.vararg) all.push(params.vararg);
      if (params.kwarg) all.push(params.kwarg);
      all.forEach((n, i) => { if (s.cells.has(n)) cellParams.push(i, this.cellIdx.get(n)!); });
    }
    const code = new PyCode();
    code.name = this.name;
    code.qualname = this.qual;
    code.argcount = params ? params.pos.length : 0;
    code.posonly = params ? params.posOnly : 0;
    code.kwonly = params ? params.kwonly.length : 0;
    code.vararg = !!params?.vararg;
    code.kwarg = !!params?.kwarg;
    code.simple = !!params && !params.vararg && !params.kwarg && !params.kwonly.length && !cellParams.length && !s.cells.size && !s.isGen;
    code.varnames = this.vars;
    code.cellvars = [...s.cells];
    code.freevars = [...s.frees];
    code.cellParams = cellParams;
    code.consts = this.consts;
    code.names = this.names;
    code.ops = Int32Array.from(this.ops);
    code.lines = Int32Array.from(this.lines);
    code.isGen = s.isGen;
    code.table = this.mod.table;
    code.index = this.mod.table.length;
    this.mod.table.push(code);
    return code;
  }

  // ---- nested code ----

  makeFunction(node: ScopeNode, name: string, params: Params, body: (u: Unit) => void) {
    let flags = 0;
    const defs = params.pos.filter((a) => a.def);
    if (defs.length) { defs.forEach((a) => this.expr(a.def!)); this.emit(Op.BUILD_TUPLE, defs.length); flags |= FN_DEFAULTS; }
    const kdefs = params.kwonly.filter((a) => a.def);
    if (kdefs.length) {
      kdefs.forEach((a) => { this.loadConst(a.name); this.expr(a.def!); });
      this.emit(Op.BUILD_MAP, kdefs.length);
      flags |= FN_KWDEFAULTS;
    }
    const scope = this.mod.scopes.get(node)!;
    const u = new Unit(this.mod, scope, name, this.childQual(name));
    [...params.pos, ...params.kwonly].forEach((a) => u.varOf(a.name));
    if (params.vararg) u.varOf(params.vararg);
    if (params.kwarg) u.varOf(params.kwarg);
    u.line = this.line;
    body(u);
    this.closure(u.finish(params), scope, flags);
  }

  childQual(name: string) {
    if (this.scope.kind === 'module') return name;
    return this.scope.kind === 'class' ? `${this.qual}.${name}` : `${this.qual}.<locals>.${name}`;
  }

  closure(code: PyCode, scope: Scope, flags: number) {
    if (scope.frees.size) {
      for (const n of scope.frees) this.emit(Op.LOAD_CLOSURE, this.cellIdx.get(n)!);
      this.emit(Op.BUILD_TUPLE, scope.frees.size);
      flags |= FN_CLOSURE;
    }
    this.loadConst(code);
    this.emit(Op.MAKE_FUNCTION, flags);
  }

  // ---- statements ----

  stmts(list: Stmt[]) { for (const s of list) this.stmt(s); }

  stmt(s: Stmt) {
    this.line = s.line;
    switch (s.t) {
      case 'Expr':
        if (s.e.t === 'Const') break;
        this.expr(s.e);
        this.emit(Op.POP);
        break;
      case 'Assign':
        this.expr(s.v);
        s.targets.forEach((t, i) => { if (i < s.targets.length - 1) this.emit(Op.DUP); this.assign(t); });
        break;
      case 'AugAssign': {
        const t = s.target;
        const op = BINARY_OPS.indexOf(s.op);
        if (t.t === 'Name') { this.load(t.id); this.expr(s.v); this.emit(Op.INPLACE, op); this.store(t.id); }
        else if (t.t === 'Attr') {
          this.expr(t.e); this.emit(Op.DUP); this.emit(Op.LOAD_ATTR, this.nameOf(t.name));
          this.expr(s.v); this.emit(Op.INPLACE, op); this.emit(Op.ROT2); this.emit(Op.STORE_ATTR, this.nameOf(t.name));
        } else if (t.t === 'Sub') {
          this.expr(t.e); this.expr(t.i); this.emit(Op.DUP2); this.emit(Op.SUBSCR);
          this.expr(s.v); this.emit(Op.INPLACE, op); this.emit(Op.ROT3); this.emit(Op.STORE_SUBSCR);
        }
        break;
      }
      case 'AnnAssign':
        if (s.v) { this.expr(s.v); this.assign(s.target); }
        if (this.scope.kind === 'class' && s.target.t === 'Name') this.emit(Op.ANNOTATE, this.nameOf(s.target.id));
        break;
      case 'Return':
        if (s.v) this.expr(s.v); else this.loadConst(null);
        this.unwind(() => false, true);
        this.emit(Op.RETURN);
        break;
      case 'If': {
        const no = this.label();
        this.branch(s.c, no, false);
        this.stmts(s.a);
        if (s.b.length) { const end = this.label(); this.jump(Op.JUMP, end); this.place(no); this.stmts(s.b); this.place(end); }
        else this.place(no);
        break;
      }
      case 'While': {
        const cont = this.label(); const brk = this.label(); const els = this.label();
        this.place(cont);
        this.branch(s.c, els, false);
        this.blocks.push({ k: 'while', brk, cont });
        this.stmts(s.body);
        this.blocks.pop();
        this.jump(Op.JUMP, cont);
        this.place(els);
        this.stmts(s.orelse);
        this.place(brk);
        break;
      }
      case 'For': {
        const cont = this.label(); const brk = this.label(); const els = this.label();
        this.expr(s.iter);
        this.emit(Op.GET_ITER);
        this.place(cont);
        this.jump(Op.FOR_ITER, els);
        this.assign(s.target);
        this.blocks.push({ k: 'for', brk, cont });
        this.stmts(s.body);
        this.blocks.pop();
        this.jump(Op.JUMP, cont);
        this.place(els);
        this.stmts(s.orelse);
        this.place(brk);
        break;
      }
      case 'Break': case 'Continue': {
        const isLoop = (b: FBlock) => b.k === 'for' || b.k === 'while';
        const loop = this.blocks.findLast(isLoop) as Extract<FBlock, { brk: Label }> | undefined;
        if (!loop) throw new PySyntaxError(s.t === 'Break' ? "'break' outside loop" : "'continue' not properly in loop", s.line);
        this.unwind((b) => b === loop, false);
        if (s.t === 'Break' && loop.k === 'for') this.emit(Op.POP);
        this.jump(Op.JUMP, s.t === 'Break' ? loop.brk : loop.cont);
        break;
      }
      case 'Def': {
        s.decs.forEach((d) => this.expr(d));
        this.makeFunction(s, s.name, s.params, (u) => { u.stmts(s.body); u.loadConst(null); u.emit(Op.RETURN); });
        s.decs.forEach(() => this.emit(Op.CALL, 1));
        this.store(s.name);
        break;
      }
      case 'Class': {
        s.decs.forEach((d) => this.expr(d));
        this.loadConst(s.name);
        s.bases.forEach((b) => this.expr(b));
        this.emit(Op.BUILD_TUPLE, s.bases.length);
        const scope = this.mod.scopes.get(s)!;
        const u = new Unit(this.mod, scope, s.name, this.childQual(s.name));
        u.line = s.line;
        const doc = s.body[0];
        if (doc.t === 'Expr' && doc.e.t === 'Const' && typeof doc.e.v === 'string') { u.loadConst(doc.e.v); u.emit(Op.STORE_NAME, u.nameOf('__doc__')); }
        u.stmts(s.body);
        u.loadConst(null);
        u.emit(Op.RETURN);
        this.closure(u.finish({ pos: [], posOnly: 0, vararg: null, kwonly: [], kwarg: null }), scope, 0);
        this.emit(Op.BUILD_CLASS);
        s.decs.forEach(() => this.emit(Op.CALL, 1));
        this.store(s.name);
        break;
      }
      case 'Try': if (s.fin.length) this.tryFinally(s); else this.tryExcept(s); break;
      case 'With': this.with(s.items, 0, s.body); break;
      case 'Raise':
        if (s.e) this.expr(s.e);
        if (s.cause) this.expr(s.cause);
        this.emit(Op.RAISE, s.e ? (s.cause ? 2 : 1) : 0);
        break;
      case 'Assert': {
        const ok = this.label();
        this.branch(s.c, ok, true);
        this.emit(Op.LOAD_ASSERT);
        if (s.msg) { this.expr(s.msg); this.emit(Op.CALL, 1); }
        this.emit(Op.RAISE, 1);
        this.place(ok);
        break;
      }
      case 'Del':
        for (const t of s.targets) {
          if (t.t === 'Name') this.del(t.id);
          else if (t.t === 'Attr') { this.expr(t.e); this.emit(Op.DELETE_ATTR, this.nameOf(t.name)); }
          else if (t.t === 'Sub') { this.expr(t.e); this.expr(t.i); this.emit(Op.DELETE_SUBSCR); }
        }
        break;
      case 'Import':
        for (const n of s.names) { this.emit(Op.IMPORT, this.nameOf(n.as ? n.mod : n.mod.split('.')[0])); this.store(n.as ?? n.mod.split('.')[0]); }
        break;
      case 'ImportFrom':
        this.emit(Op.IMPORT, this.nameOf(s.mod));
        if (s.names[0].name === '*') { this.emit(Op.IMPORT_STAR); break; }
        for (const n of s.names) { this.emit(Op.IMPORT_FROM, this.nameOf(n.name)); this.store(n.as ?? n.name); }
        this.emit(Op.POP);
        break;
      default: break;
    }
  }

  /** Emits cleanup for every enclosing block until `stop`; `keep` preserves the value on top of the stack. */
  unwind(stop: (b: FBlock) => boolean, keep: boolean) {
    const saved = this.blocks;
    for (let i = saved.length - 1; i >= 0; i--) {
      const b = saved[i];
      if (stop(b)) break;
      this.blocks = saved.slice(0, i);
      const drop = () => { if (keep) this.emit(Op.ROT2); this.emit(Op.POP); };
      switch (b.k) {
        case 'for': case 'value': drop(); break;
        case 'try': this.emit(Op.POP_BLOCK); break;
        case 'handler': this.emit(Op.POP_EXCEPT); break;
        case 'finend': this.emit(Op.POP_EXCEPT); drop(); break;
        case 'with':
          this.emit(Op.POP_BLOCK);
          if (keep) this.emit(Op.ROT2);
          this.exitCall();
          break;
        case 'finally':
          this.emit(Op.POP_BLOCK);
          if (keep) this.blocks = [...this.blocks, { k: 'value' }];
          this.stmts(b.body);
          break;
      }
    }
    this.blocks = saved;
  }

  exitCall() { for (let i = 0; i < 3; i++) this.loadConst(null); this.emit(Op.CALL, 3); this.emit(Op.POP); }

  tryFinally(s: Extract<Stmt, { t: 'Try' }>) {
    const handler = this.label(); const end = this.label();
    this.jump(Op.SETUP_TRY, handler);
    this.blocks.push({ k: 'finally', body: s.fin });
    if (s.handlers.length) this.tryExcept(s); else this.stmts(s.body);
    this.blocks.pop();
    this.emit(Op.POP_BLOCK);
    this.stmts(s.fin);
    this.jump(Op.JUMP, end);
    this.place(handler);
    this.blocks.push({ k: 'finend' });
    this.stmts(s.fin);
    this.blocks.pop();
    this.emit(Op.RERAISE);
    this.place(end);
  }

  tryExcept(s: Extract<Stmt, { t: 'Try' }>) {
    const handler = this.label(); const end = this.label();
    this.jump(Op.SETUP_TRY, handler);
    this.blocks.push({ k: 'try' });
    this.stmts(s.body);
    this.blocks.pop();
    this.emit(Op.POP_BLOCK);
    this.stmts(s.orelse);
    this.jump(Op.JUMP, end);
    this.place(handler);
    for (const h of s.handlers) {
      this.line = h.line;
      const next = this.label();
      if (h.type) { this.expr(h.type); this.jump(Op.MATCH_EXC, next); }
      if (h.name) this.store(h.name); else this.emit(Op.POP);
      this.blocks.push({ k: 'handler' });
      this.stmts(h.body);
      this.blocks.pop();
      this.emit(Op.POP_EXCEPT);
      if (h.name) { this.loadConst(null); this.store(h.name); this.del(h.name); }
      this.jump(Op.JUMP, end);
      this.place(next);
    }
    this.emit(Op.RERAISE);
    this.place(end);
  }

  with(items: { ctx: Expr; as: Expr | null }[], i: number, body: Stmt[]) {
    if (i === items.length) { this.stmts(body); return; }
    const handler = this.label(); const end = this.label(); const swallow = this.label();
    this.expr(items[i].ctx);
    this.emit(Op.BEFORE_WITH);
    const as = items[i].as;
    // [exit, value]: the protected region starts before `value` is consumed.
    this.jump(Op.SETUP_WITH, handler);
    this.blocks.push({ k: 'with' });
    if (as) this.assign(as); else this.emit(Op.POP);
    this.with(items, i + 1, body);
    this.blocks.pop();
    this.emit(Op.POP_BLOCK);
    this.exitCall();
    this.jump(Op.JUMP, end);
    this.place(handler);
    this.emit(Op.WITH_EXC);
    this.jump(Op.JUMP_IF_TRUE, swallow);
    this.emit(Op.RERAISE);
    this.place(swallow);
    this.emit(Op.POP_EXCEPT);
    this.emit(Op.POP);
    this.emit(Op.POP);
    this.place(end);
  }

  assign(t: Expr) {
    switch (t.t) {
      case 'Name': this.store(t.id); break;
      case 'Attr': this.expr(t.e); this.emit(Op.STORE_ATTR, this.nameOf(t.name)); break;
      case 'Sub': this.expr(t.e); this.expr(t.i); this.emit(Op.STORE_SUBSCR); break;
      case 'Tuple': case 'List': {
        const star = t.es.findIndex((x) => x.t === 'Star');
        if (star < 0) this.emit(Op.UNPACK, t.es.length);
        else this.emit(Op.UNPACK_EX, star | ((t.es.length - star - 1) << 12));
        t.es.forEach((x) => this.assign(x.t === 'Star' ? x.e : x));
        break;
      }
      default: throw new PySyntaxError('cannot assign to expression', t.line);
    }
  }

  // ---- expressions ----

  /** Jumps to `to` when the truth of `e` equals `when`; otherwise falls through. */
  branch(e: Expr, to: Label, when: boolean) {
    if (e.t === 'Unary' && e.op === 'not') { this.branch(e.e, to, !when); return; }
    if (e.t === 'Bool') {
      const last = e.vs.length - 1;
      if ((e.op === 'or') === when) e.vs.forEach((v) => this.branch(v, to, when));
      else {
        const skip = this.label();
        e.vs.forEach((v, i) => (i < last ? this.branch(v, skip, !when) : this.branch(v, to, when)));
        this.place(skip);
      }
      return;
    }
    this.expr(e);
    this.jump(when ? Op.JUMP_IF_TRUE : Op.JUMP_IF_FALSE, to);
  }

  seq(es: Expr[], build: Op, extend: Op) {
    if (!es.some((x) => x.t === 'Star')) { es.forEach((x) => this.expr(x)); this.emit(build, es.length); return; }
    this.emit(build, 0);
    for (const x of es) {
      if (x.t === 'Star') { this.expr(x.e); this.emit(extend); }
      else { this.expr(x); this.emit(build === Op.BUILD_SET ? Op.SET_ADD : Op.LIST_APPEND, 1); }
    }
  }

  expr(e: Expr) {
    const saved = this.line;
    this.line = e.line;
    this.expr1(e);
    this.line = saved;
  }

  expr1(e: Expr) {
    switch (e.t) {
      case 'Const': {
        const v = e.v;
        this.loadConst(typeof v === 'object' && v !== null ? ('float' in v ? new PyFloat(v.float) : ELLIPSIS) : v);
        break;
      }
      case 'Name': this.load(e.id); break;
      case 'BinOp': this.expr(e.l); this.expr(e.r); this.line = e.line; this.emit(Op.BINARY, BINARY_OPS.indexOf(e.op)); break;
      case 'Unary': this.expr(e.e); this.emit(Op.UNARY, UNARY_OPS.indexOf(e.op)); break;
      case 'Bool': {
        const end = this.label();
        e.vs.forEach((v, i) => {
          this.expr(v);
          if (i < e.vs.length - 1) this.jump(e.op === 'and' ? Op.JUMP_IF_FALSE_OR_POP : Op.JUMP_IF_TRUE_OR_POP, end);
        });
        this.place(end);
        break;
      }
      case 'Compare': {
        this.expr(e.l);
        if (e.ops.length === 1) { this.expr(e.rs[0]); this.emit(Op.COMPARE, COMPARE_OPS.indexOf(e.ops[0])); break; }
        const bail = this.label(); const end = this.label();
        e.ops.forEach((op, i) => {
          this.expr(e.rs[i]);
          if (i < e.ops.length - 1) {
            this.emit(Op.DUP); this.emit(Op.ROT3);
            this.emit(Op.COMPARE, COMPARE_OPS.indexOf(op));
            this.jump(Op.JUMP_IF_FALSE_OR_POP, bail);
          } else this.emit(Op.COMPARE, COMPARE_OPS.indexOf(op));
        });
        this.jump(Op.JUMP, end);
        this.place(bail);
        this.emit(Op.ROT2); this.emit(Op.POP);
        this.place(end);
        break;
      }
      case 'Call': this.call(e); break;
      case 'Attr': this.expr(e.e); this.emit(Op.LOAD_ATTR, this.nameOf(e.name)); break;
      case 'Sub': this.expr(e.e); this.expr(e.i); this.emit(Op.SUBSCR); break;
      case 'Slice':
        for (const x of [e.a, e.b, e.c]) if (x) this.expr(x); else this.loadConst(null);
        this.emit(Op.BUILD_SLICE);
        break;
      case 'Tuple':
        if (e.es.some((x) => x.t === 'Star')) { this.seq(e.es, Op.BUILD_LIST, Op.LIST_EXTEND); this.emit(Op.LIST_TO_TUPLE); }
        else { e.es.forEach((x) => this.expr(x)); this.emit(Op.BUILD_TUPLE, e.es.length); }
        break;
      case 'List': this.seq(e.es, Op.BUILD_LIST, Op.LIST_EXTEND); break;
      case 'Set': this.seq(e.es, Op.BUILD_SET, Op.SET_UPDATE); break;
      case 'Dict':
        if (e.ks.every((k) => k)) { e.ks.forEach((k, i) => { this.expr(k!); this.expr(e.vs[i]); }); this.emit(Op.BUILD_MAP, e.ks.length); break; }
        this.emit(Op.BUILD_MAP, 0);
        e.ks.forEach((k, i) => {
          if (k) { this.expr(k); this.expr(e.vs[i]); this.emit(Op.MAP_ADD, 1); } else { this.expr(e.vs[i]); this.emit(Op.DICT_UPDATE); }
        });
        break;
      case 'IfExp': {
        const no = this.label(); const end = this.label();
        this.branch(e.c, no, false);
        this.expr(e.a);
        this.jump(Op.JUMP, end);
        this.place(no);
        this.expr(e.b);
        this.place(end);
        break;
      }
      case 'Lambda': this.makeFunction(e, '<lambda>', e.params, (u) => { u.expr(e.body); u.emit(Op.RETURN); }); break;
      case 'Comp': this.comp(e); break;
      case 'FStr':
        for (const p of e.parts) {
          if (typeof p === 'string') { this.loadConst(p); continue; }
          this.expr(p.e);
          if (p.spec) this.expr(p.spec); else this.loadConst('');
          this.emit(Op.FORMAT, ' rsa'.indexOf(p.conv || ' '));
        }
        this.emit(Op.BUILD_STRING, e.parts.length);
        break;
      case 'Walrus': this.expr(e.e); this.emit(Op.DUP); this.store(e.id); break;
      case 'Yield': if (e.e) this.expr(e.e); else this.loadConst(null); this.emit(Op.YIELD); break;
      case 'YieldFrom': {
        const loop = this.label(); const end = this.label();
        this.expr(e.e);
        this.emit(Op.GET_ITER);
        this.loadConst(null);
        this.place(loop);
        this.jump(Op.SEND, end);
        this.emit(Op.YIELD);
        this.jump(Op.JUMP, loop);
        this.place(end);
        break;
      }
      case 'Star': throw new PySyntaxError("can't use starred expression here", e.line);
    }
  }

  call(e: Extract<Expr, { t: 'Call' }>) {
    const plain = !e.args.some((a) => a.t === 'Star') && !e.kws.some((k) => k.name === null);
    if (plain && !e.kws.length && e.f.t === 'Attr') {
      this.expr(e.f.e);
      this.emit(Op.LOAD_METHOD, this.nameOf(e.f.name));
      e.args.forEach((a) => this.expr(a));
      this.line = e.line;
      this.emit(Op.CALL_METHOD, e.args.length);
      return;
    }
    this.expr(e.f);
    if (plain) {
      e.args.forEach((a) => this.expr(a));
      this.line = e.line;
      if (!e.kws.length) { this.emit(Op.CALL, e.args.length); return; }
      e.kws.forEach((k) => this.expr(k.v));
      this.loadConst(new PyTuple(e.kws.map((k) => k.name!)));
      this.emit(Op.CALL_KW, e.args.length + e.kws.length);
      return;
    }
    this.seq(e.args, Op.BUILD_LIST, Op.LIST_EXTEND);
    this.emit(Op.BUILD_MAP, 0);
    for (const k of e.kws) {
      if (k.name !== null) { this.loadConst(k.name); this.expr(k.v); this.emit(Op.BUILD_MAP, 1); } else this.expr(k.v);
      this.emit(Op.DICT_MERGE);
    }
    this.line = e.line;
    this.emit(Op.CALL_EX);
  }

  comp(e: Extract<Expr, { t: 'Comp' }>) {
    const name = { list: '<listcomp>', set: '<setcomp>', dict: '<dictcomp>', gen: '<genexpr>' }[e.kind];
    const params: Params = { pos: [{ name: '.0', def: null }], posOnly: 1, vararg: null, kwonly: [], kwarg: null };
    this.makeFunction(e, name, params, (u) => {
      if (e.kind === 'list') u.emit(Op.BUILD_LIST, 0);
      else if (e.kind === 'set') u.emit(Op.BUILD_SET, 0);
      else if (e.kind === 'dict') u.emit(Op.BUILD_MAP, 0);
      const n = e.gens.length;
      const gen = (i: number) => {
        if (i === n) {
          u.expr(e.elt);
          if (e.kind === 'dict') { u.expr(e.val!); u.emit(Op.MAP_ADD, n + 1); }
          else if (e.kind === 'gen') { u.emit(Op.YIELD); u.emit(Op.POP); }
          else u.emit(e.kind === 'list' ? Op.LIST_APPEND : Op.SET_ADD, n + 1);
          return;
        }
        const g: Comp = e.gens[i];
        const loop = u.label(); const end = u.label();
        if (i === 0) u.load('.0'); else { u.expr(g.iter); u.emit(Op.GET_ITER); }
        u.place(loop);
        u.jump(Op.FOR_ITER, end);
        u.assign(g.target);
        g.ifs.forEach((c) => u.branch(c, loop, false));
        gen(i + 1);
        u.jump(Op.JUMP, loop);
        u.place(end);
      };
      gen(0);
      if (e.kind === 'gen') u.loadConst(null);
      u.emit(Op.RETURN);
    });
    this.expr(e.gens[0].iter);
    this.emit(Op.GET_ITER);
    this.emit(Op.CALL, 1);
  }
}

class ModuleCompiler {
  table: PyCode[] = [];
  emitted = 0;
  scopes: Map<ScopeNode, Scope>;
  body: Stmt[];
  constructor(body: Stmt[]) {
    this.body = body;
    this.scopes = new Analyzer().analyze(body);
  }
  run(): PyCode[] {
    const u = new Unit(this, this.scopes.get(null)!, '<module>', '<module>');
    // A trailing expression statement becomes the program's result value.
    const last = this.body[this.body.length - 1];
    const expr = last?.t === 'Expr' ? last : null;
    u.stmts(expr ? this.body.slice(0, -1) : this.body);
    if (expr) { u.line = expr.line; u.expr(expr.e); } else u.loadConst(null);
    u.emit(Op.RETURN);
    u.finish(null);
    return this.table;
  }
}

/** Compiles source to a code table; the module's own code is the last entry. */
export function compile(src: string): PyCode[] {
  try {
    return new ModuleCompiler(parseModule(src)).run();
  } catch (e) {
    if (e instanceof RangeError) throw new PySyntaxError('expression or statement nested too deeply', 1);
    throw e;
  }
}
