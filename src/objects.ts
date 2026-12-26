/**
 * Runtime object model.
 *
 * Python values map to JS values where that is unambiguous: None is null, bool
 * is boolean, str is string, and int is a number while it is a safe integer
 * and a bigint beyond that (never both). Floats are boxed so 1 and 1.0 stay
 * distinct. Everything else is a PyObj. No object holds a JS closure, native
 * iterator or host reference, which is what makes the whole heap serialisable.
 */
import type { VM } from './vm.ts';

export type Value = null | boolean | number | bigint | string | PyObj;

let nextOid = 1;

export abstract class PyObj {
  /** Identity number, assigned on first use by id(), repr or tuple hashing. */
  oid = 0;
}

/** Identity numbers are only unique within a process; restoring keeps the old ones and moves the counter past them. */
export function oidOf(o: PyObj): number { return o.oid || (o.oid = nextOid++); }
export function reserveOid(n: number) { if (n >= nextOid) nextOid = n + 1; }

export class PyFloat extends PyObj { v: number; constructor(v: number) { super(); this.v = v; } }
export class PyTuple extends PyObj { items: Value[]; constructor(items: Value[]) { super(); this.items = items; } }
export class PyList extends PyObj { items: Value[]; constructor(items: Value[]) { super(); this.items = items; } }
export class PyEllipsis extends PyObj {}
export const ELLIPSIS = new PyEllipsis();
export class PyNotImplemented extends PyObj {}
export const NOT_IMPLEMENTED = new PyNotImplemented();
export const EMPTY_TUPLE = new PyTuple([]);

/** Key under which a value is stored in a hash table's JS Map. */
export type Key = null | number | bigint | string | PyObj;

/**
 * Insertion-ordered hash table with tombstones. Iterators are plain integer
 * positions into `keys`, so they survive serialisation, unlike JS Map iterators.
 */
export class Table {
  index = new Map<Key, number>();
  ckeys: (Key | undefined)[] = [];
  keys: (Value | undefined)[] = [];
  vals: Value[] = [];

  get size() { return this.index.size; }
  get(k: Key): Value | undefined { const i = this.index.get(k); return i === undefined ? undefined : this.vals[i]; }
  has(k: Key) { return this.index.has(k); }
  set(k: Key, key: Value, val: Value) {
    const i = this.index.get(k);
    if (i !== undefined) { this.vals[i] = val; return; }
    if (this.keys.length > 32 && this.keys.length > this.index.size * 2) this.compact();
    this.index.set(k, this.keys.length);
    this.ckeys.push(k);
    this.keys.push(key);
    this.vals.push(val);
  }
  delete(k: Key): Value | undefined {
    const i = this.index.get(k);
    if (i === undefined) return undefined;
    const v = this.vals[i];
    this.index.delete(k);
    if (i === this.keys.length - 1) { this.keys.pop(); this.ckeys.pop(); this.vals.pop(); }
    else { this.keys[i] = undefined; this.ckeys[i] = undefined; this.vals[i] = null; }
    return v;
  }
  compact() {
    let n = 0;
    for (let i = 0; i < this.keys.length; i++) {
      if (this.keys[i] === undefined) continue;
      this.keys[n] = this.keys[i]; this.ckeys[n] = this.ckeys[i]; this.vals[n] = this.vals[i];
      this.index.set(this.ckeys[n]!, n++);
    }
    this.keys.length = this.ckeys.length = this.vals.length = n;
  }
  clear() { this.index.clear(); this.keys = []; this.ckeys = []; this.vals = []; }
  copy(): Table {
    const t = new Table();
    for (let i = 0; i < this.keys.length; i++) if (this.keys[i] !== undefined) t.set(this.ckeys[i]!, this.keys[i]!, this.vals[i]);
    return t;
  }
  liveKeys(): Value[] { return this.size === this.keys.length ? (this.keys as Value[]).slice() : (this.keys.filter((k) => k !== undefined) as Value[]); }
  liveVals(): Value[] { return this.size === this.keys.length ? this.vals.slice() : this.vals.filter((_, i) => this.keys[i] !== undefined); }
}

export type DictKind = 'dict' | 'defaultdict' | 'Counter' | 'OrderedDict';
export class PyDict extends PyObj {
  t: Table;
  kind: DictKind = 'dict';
  factory: Value = null;
  constructor(t = new Table()) { super(); this.t = t; }
}
export class PySet extends PyObj {
  t: Table;
  frozen: boolean;
  constructor(t = new Table(), frozen = false) { super(); this.t = t; this.frozen = frozen; }
}
export class PyDictView extends PyObj {
  d: PyDict;
  kind: 'keys' | 'values' | 'items';
  constructor(d: PyDict, kind: 'keys' | 'values' | 'items') { super(); this.d = d; this.kind = kind; }
}
export class PyRange extends PyObj {
  start: number; stop: number; step: number; len: number;
  /** The exact stop when it is beyond the safe integers, as in range(n, sys.maxsize). */
  bigStop: bigint | null = null;
  constructor(start: number, stop: number, step: number) {
    super();
    this.start = start; this.stop = stop; this.step = step;
    this.len = Math.max(0, step > 0 ? Math.ceil((stop - start) / step) : Math.ceil((start - stop) / -step));
  }
}
export class PySlice extends PyObj {
  start: Value; stop: Value; step: Value;
  constructor(start: Value, stop: Value, step: Value) { super(); this.start = start; this.stop = stop; this.step = step; }
}
export class PyCell extends PyObj { v: Value | undefined; constructor(v?: Value) { super(); this.v = v; } }

/** A module, class or instance namespace. Always a Map, so names like `__proto__` are ordinary keys. */
export class PyNS extends PyObj { m = new Map<string, Value>(); }

export class PyModule extends PyObj {
  name: string; ns: PyNS;
  constructor(name: string, ns: PyNS) { super(); this.name = name; this.ns = ns; }
}

export class PyCode extends PyObj {
  name = ''; qualname = '';
  argcount = 0; posonly = 0; kwonly = 0; vararg = false; kwarg = false;
  /** Only plain positional parameters and no cells: eligible for the fast call path. */
  simple = false;
  isGen = false;
  varnames: string[] = []; cellvars: string[] = []; freevars: string[] = []; cellParams: number[] = [];
  consts: Value[] = []; names: string[] = [];
  ops = new Int32Array(0); lines = new Int32Array(0);
  table: PyCode[] = []; index = 0;
}

export class PyFunction extends PyObj {
  code: PyCode; globals: PyNS;
  defaults: Value[] = []; kwdefaults: PyDict | null = null; closure: PyCell[] = [];
  attrs: PyNS | null = null;
  /** The class whose body defined this function, for zero-argument super(). */
  cls: PyClass | null = null;
  constructor(code: PyCode, globals: PyNS) { super(); this.code = code; this.globals = globals; }
}

export type NativeFn = (vm: VM, args: Value[], kw: Map<string, Value> | null) => Value;
export class PyBuiltin extends PyObj {
  /** Registry key, e.g. "len" or "list.append". */
  id: string; name: string; fn: NativeFn;
  /** Argument positions that must be materialised first if they are lazy (see VM.callBuiltin). */
  drain: number[];
  constructor(id: string, fn: NativeFn, drain: number[] = []) {
    super();
    this.id = id; this.name = id.slice(id.lastIndexOf('.') + 1); this.fn = fn; this.drain = drain;
  }
}
export class PyExternal extends PyObj { name: string; constructor(name: string) { super(); this.name = name; } }
export class PyMethod extends PyObj {
  self: Value; fn: Value;
  constructor(self: Value, fn: Value) { super(); this.self = self; this.fn = fn; }
}
export class PyProperty extends PyObj { get: Value; set: Value; constructor(g: Value, s: Value) { super(); this.get = g; this.set = s; } }
export class PyStatic extends PyObj { fn: Value; constructor(fn: Value) { super(); this.fn = fn; } }
export class PyClassMethod extends PyObj { fn: Value; constructor(fn: Value) { super(); this.fn = fn; } }
export class PySuper extends PyObj { cls: PyClass; self: Value; constructor(c: PyClass, s: Value) { super(); this.cls = c; this.self = s; } }

export class PyClass extends PyObj {
  name: string; bases: PyClass[]; mro: PyClass[]; ns: PyNS;
  /** Belongs to the interpreter: shared between VMs and immutable. */
  builtin = false;
  /** Implemented in TypeScript, with values that are not PyInstances. */
  native = false;
  ctor: NativeFn | null = null;
  drain: number[] = [];
  isExc = false;
  constructor(name: string, bases: PyClass[], ns: PyNS) {
    super();
    this.name = name; this.bases = bases; this.ns = ns;
    this.mro = [this, ...mergeMro([...bases.map((b) => b.mro.slice()), bases.slice()])];
    this.isExc = this.mro.some((c) => c !== this && c.isExc);
  }
  lookup(name: string): Value | undefined {
    for (const c of this.mro) { const v = c.ns.m.get(name); if (v !== undefined) return v; }
    return undefined;
  }
}

/** C3 linearisation. Throws a plain Error on inconsistent hierarchies; the VM converts it to TypeError. */
function mergeMro(lists: PyClass[][]): PyClass[] {
  const out: PyClass[] = [];
  let ls = lists.filter((l) => l.length);
  while (ls.length) {
    const head = ls.map((l) => l[0]).find((c) => !ls.some((l) => l.indexOf(c) > 0));
    if (!head) throw new Error('Cannot create a consistent method resolution order (MRO) for bases');
    out.push(head);
    ls = ls.map((l) => (l[0] === head ? l.slice(1) : l)).filter((l) => l.length);
  }
  return out;
}

export class PyInstance extends PyObj {
  cls: PyClass; attrs = new Map<string, Value>();
  constructor(cls: PyClass) { super(); this.cls = cls; }
}
/** Exceptions are instances with an args tuple, chaining links and a recorded traceback. */
export class PyException extends PyInstance {
  args: Value[]; cause: Value = null; context: Value = null; suppress = false;
  /** Innermost first: function name, line, frame depth. */
  tb: [string, number, number][] = [];
  constructor(cls: PyClass, args: Value[]) { super(cls); this.args = args; }
}

// ---- iterators: each is a small record of positions, never a JS iterator ----

export abstract class PyIter extends PyObj {}
/** Iterates a list, tuple or range by index. */
export class SeqIter extends PyIter {
  seq: PyList | PyTuple | PyRange; i = 0;
  constructor(seq: PyList | PyTuple | PyRange) { super(); this.seq = seq; }
}
export class StrIter extends PyIter { s: string; i = 0; constructor(s: string) { super(); this.s = s; } }
export class TableIter extends PyIter {
  owner: PyDict | PySet; kind: 'keys' | 'values' | 'items'; i = 0; size: number;
  constructor(owner: PyDict | PySet, kind: 'keys' | 'values' | 'items') { super(); this.owner = owner; this.kind = kind; this.size = owner.t.size; }
}
export class ReversedIter extends PyIter {
  seq: PyList | PyTuple | PyRange; i: number;
  constructor(seq: PyList | PyTuple | PyRange) { super(); this.seq = seq; this.i = (seq instanceof PyRange ? seq.len : seq.items.length) - 1; }
}
export class EnumerateIter extends PyIter { it: PyIter; n: Value; constructor(it: PyIter, n: Value) { super(); this.it = it; this.n = n; } }
export class ZipIter extends PyIter { its: PyIter[]; constructor(its: PyIter[]) { super(); this.its = its; } }

export class PyGenerator extends PyObj {
  frame: Frame | null; running = false; started = false; name: string;
  constructor(frame: Frame, name: string) { super(); this.frame = frame; this.name = name; }
}

export class PyPattern extends PyObj {
  source: string; flags: number;
  /** Compiled lazily from source; rebuilt after a restore. */
  prog: unknown = null;
  constructor(source: string, flags: number) { super(); this.source = source; this.flags = flags; }
}
export class PyMatch extends PyObj {
  s: string; groups: number[]; pat: PyPattern;
  constructor(s: string, groups: number[], pat: PyPattern) { super(); this.s = s; this.groups = groups; this.pat = pat; }
}

/** What the VM does with a frame's result when it returns, yields or raises StopIteration. */
export enum Ret {
  PUSH, // push the result on the caller's stack
  INIT, // __init__: discard the result, push the new instance (rd)
  FOR, // iterator step of a for loop; exhaustion pops the iterator and jumps to rn
  SEND, // step of `yield from`; like FOR, but exhaustion pushes the return value
  NEXT, // next(it[, default]); rd is a tuple holding the default, if given
  CLASS, // class body: build the class from the frame's namespace
  DRAIN, // materialised a lazy argument; rd describes the builtin call to retry
}

export class Block { handler: number; depth: number; excs: number; constructor(h: number, d: number, e: number) { this.handler = h; this.depth = d; this.excs = e; } }

/** An activation record. The entire state of a running function is in these fields. */
export class Frame extends PyObj {
  code: PyCode; globals: PyNS;
  func: PyFunction | null = null;
  ns: PyNS | null = null;
  locals: (Value | undefined)[]; cells: PyCell[] = []; stack: Value[] = [];
  pc = 0;
  blocks: Block[] = [];
  /** Exceptions currently being handled, innermost last. */
  excs: PyException[] = [];
  ret: Ret = Ret.PUSH; rd: Value = null; rn = 0;
  gen: PyGenerator | null = null;
  constructor(code: PyCode, globals: PyNS, locals: (Value | undefined)[]) { super(); this.code = code; this.globals = globals; this.locals = locals; }
}

/** A Python exception travelling through native JS frames. */
export class PyError {
  exc: PyException;
  constructor(exc: PyException) { this.exc = exc; }
}
/** A resource limit was hit. Sandboxed code cannot catch this. */
export class LimitError extends Error {
  kind: 'steps' | 'memory' | 'output';
  constructor(kind: 'steps' | 'memory' | 'output', message: string) { super(message); this.kind = kind; }
}
