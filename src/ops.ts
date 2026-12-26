/** Generic operations on Python values: truth, equality, hashing, ordering, repr, iteration, items and attributes. */
import { STATIC } from './heap.ts';
import { floatRepr, hasAstral, percentFormat, strRepr } from './format.ts';
import { arith, cmpNum, type Int, intToStr, isInt, norm } from './numbers.ts';
import {
  ELLIPSIS, EnumerateIter, type Key, NOT_IMPLEMENTED, oidOf, PyBuiltin, PyClass, PyClassMethod, PyCode, PyDict,
  PyDictView, PyError, PyException, PyExternal, PyFloat, PyFunction, PyGenerator, PyInstance, PyIter, PyList, PyMatch, PyMethod, PyModule,
  PyPattern, PyProperty, PyRange, PySet, PySlice, PyStatic, PySuper, PyTuple, ReversedIter, SeqIter, StrIter, Table,
  TableIter, type Value, ZipIter,
} from './objects.ts';
import { Bin, BINARY_OPS, Cmp, COMPARE_OPS } from './opcodes.ts';
import { err, EXC, isSub, T, typeName, typeOf } from './types.ts';
import type { VM } from './vm.ts';

const MAX_NEST = 200;
function deep(d: number) { if (d > MAX_NEST) throw err('RecursionError', 'maximum recursion depth exceeded'); }

/** Looks up a special method on a user-defined class; undefined for built-in types. */
export function special(v: Value, name: string): Value | undefined {
  if (!(v instanceof PyInstance)) return undefined;
  const f = v.cls.lookup(name);
  return f instanceof PyBuiltin ? undefined : f;
}
export function callSpecial(vm: VM, v: Value, name: string, ...args: Value[]): Value | undefined {
  const f = special(v, name);
  return f === undefined || f === null ? undefined : vm.callSync(bind(f, v, (v as PyInstance).cls), args);
}
function bind(f: Value, self: Value, cls: PyClass): Value {
  if (f instanceof PyFunction) return new PyMethod(self, f);
  if (f instanceof PyClassMethod) return new PyMethod(cls, f.fn);
  if (f instanceof PyStatic) return f.fn;
  return f;
}

export function truth(vm: VM, v: Value): boolean {
  switch (typeof v) {
    case 'boolean': return v;
    case 'number': return v !== 0;
    case 'string': return v !== '';
    case 'bigint': return true;
  }
  if (v === null) return false;
  if (v instanceof PyList || v instanceof PyTuple) return v.items.length > 0;
  if (v instanceof PyFloat) return v.v !== 0;
  if (v instanceof PyDict || v instanceof PySet) return v.t.size > 0;
  if (v instanceof PyRange) return v.len > 0;
  if (v instanceof PyDictView) return v.d.t.size > 0;
  if (v instanceof PyInstance) {
    const b = callSpecial(vm, v, '__bool__');
    if (b !== undefined) { if (typeof b !== 'boolean') throw err('TypeError', `__bool__ should return bool, returned ${typeName(b)}`); return b; }
    const n = callSpecial(vm, v, '__len__');
    if (n !== undefined) return n !== 0;
  }
  return true;
}

/** Equality of two values that hash to the same Table key implies Python equality, and vice versa. */
export function hashKey(vm: VM, v: Value, depth = 0): Key {
  switch (typeof v) {
    case 'string': return v.charCodeAt(0) === 0 ? '\0s' + v : v;
    case 'number': case 'bigint': return v;
    case 'boolean': return v ? 1 : 0;
  }
  if (v === null) return null;
  if (v instanceof PyFloat) return Number.isNaN(v.v) ? v : Number.isInteger(v.v) && !Number.isSafeInteger(v.v) ? norm(BigInt(v.v)) : v.v;
  if (v instanceof PyTuple) {
    deep(depth);
    vm.charge(v.items.length >> 1);
    let s = '\0t';
    for (const x of v.items) s += encode(hashKey(vm, x, depth + 1));
    vm.charge(s.length >> 6);
    vm.alloc(s.length);
    return s + ')';
  }
  if (v instanceof PySet && v.frozen) {
    vm.charge(v.t.size);
    return '\0f' + (v.t.ckeys.filter((k) => k !== undefined) as Key[]).map(encode).sort().join('') + ')';
  }
  if (v instanceof PyList || v instanceof PyDict || v instanceof PySet || v instanceof PySlice) throw err('TypeError', `unhashable type: '${typeName(v)}'`);
  if (v instanceof PyInstance) {
    const key = callSpecial(vm, v, '__key__'); // set by namedtuple and frozen dataclasses
    if (key !== undefined) return hashKey(vm, key, depth + 1);
    if (special(v, '__hash__')) throw err('TypeError', `'${v.cls.name}' defines __hash__, which this interpreter does not support`);
    if (special(v, '__eq__')) throw err('TypeError', `unhashable type: '${v.cls.name}'`);
  }
  return v;
}
function encode(k: Key): string {
  if (typeof k === 'string') return `s${k.length}:${k}`;
  if (typeof k === 'number' || typeof k === 'bigint') return `n${k},`;
  return k === null ? 'N' : `o${oidOf(k)},`;
}

const isNum = (v: Value): v is Int | PyFloat => typeof v === 'number' || typeof v === 'bigint' || v instanceof PyFloat;
const unbool = (v: Value): Value => (typeof v === 'boolean' ? (v ? 1 : 0) : v);

export function eq(vm: VM, a: Value, b: Value, depth = 0): boolean {
  if (typeof a === 'boolean') a = a ? 1 : 0;
  if (typeof b === 'boolean') b = b ? 1 : 0;
  if (a === b) return !(a instanceof PyFloat && Number.isNaN(a.v) && depth === 0);
  if (typeof a === 'string' || a === null) return b instanceof PyInstance ? eqInstance(vm, a, b) : false;
  if (isNum(a) && isNum(b)) return cmpNum(a, b) === 0;
  if (a instanceof PyInstance || b instanceof PyInstance) return eqInstance(vm, a, b);
  if (a instanceof PyList || a instanceof PyTuple) {
    if (!(a instanceof PyList ? b instanceof PyList : b instanceof PyTuple)) return false;
    const x = a.items; const y = (b as PyList).items;
    if (x.length !== y.length) return false;
    deep(depth);
    for (let i = 0; i < x.length; i++) { vm.charge(1); if (!eq(vm, x[i], y[i], depth + 1)) return false; }
    return true;
  }
  if (a instanceof PyDict) {
    if (!(b instanceof PyDict) || a.t.size !== b.t.size) return false;
    deep(depth);
    for (let i = 0; i < a.t.keys.length; i++) {
      if (a.t.keys[i] === undefined) continue;
      vm.charge(1);
      const w = b.t.get(a.t.ckeys[i]!);
      if (w === undefined || !eq(vm, a.t.vals[i], w, depth + 1)) return false;
    }
    return true;
  }
  const sa = asSet(vm, a); const sb = asSet(vm, b);
  if (sa && sb) return sa.size === sb.size && subset(vm, sa, sb);
  if (a instanceof PyRange && b instanceof PyRange) return a.len === b.len && (a.len === 0 || (a.start === b.start && (a.len === 1 || a.step === b.step)));
  if (a instanceof PyMethod && b instanceof PyMethod) return a.self === b.self && a.fn === b.fn;
  return false;
}
function eqInstance(vm: VM, a: Value, b: Value): boolean {
  const r = richInstance(vm, '__eq__', '__eq__', a, b);
  return r === NOT_IMPLEMENTED ? a === b : truth(vm, r);
}
function richInstance(vm: VM, op: string, swapped: string, a: Value, b: Value): Value {
  const r = callSpecial(vm, a, op, b);
  if (r !== undefined && r !== NOT_IMPLEMENTED) return r;
  return callSpecial(vm, b, swapped, a) ?? NOT_IMPLEMENTED;
}
/** The table behind a set, or behind a keys/items view used as a set. */
export function asSet(vm: VM, v: Value): Table | null {
  if (v instanceof PySet) return v.t;
  if (v instanceof PyDictView && v.kind !== 'values') return v.kind === 'keys' ? v.d.t : tableOf(vm, toArray(vm, v));
  return null;
}
export function tableOf(vm: VM, items: Value[]): Table {
  const t = new Table();
  vm.charge(items.length >> 1);
  vm.alloc(items.length * 24);
  for (const x of items) t.set(hashKey(vm, x), x, null);
  return t;
}
function subset(vm: VM, a: Table, b: Table): boolean {
  vm.charge(a.keys.length);
  for (const k of a.index.keys()) if (!b.has(k)) return false;
  return true;
}

const SWAPPED = ['__gt__', '__ge__', '__eq__', '__ne__', '__lt__', '__le__'];
const DUNDER = ['__lt__', '__le__', '__eq__', '__ne__', '__gt__', '__ge__'];

function cmpStr(a: string, b: string): number {
  if (a === b) return 0;
  if (!hasAstral(a) && !hasAstral(b)) return a < b ? -1 : 1;
  const x = Array.from(a); const y = Array.from(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i].codePointAt(0)! - y[i].codePointAt(0)!;
  return x.length - y.length;
}
const test = (op: Cmp, c: number) => (op === Cmp.LT ? c < 0 : op === Cmp.LE ? c <= 0 : op === Cmp.GT ? c > 0 : c >= 0);

export function compare(vm: VM, op: Cmp, a: Value, b: Value, depth = 0): Value {
  switch (op) {
    case Cmp.EQ: {
      if (a instanceof PyInstance || b instanceof PyInstance) { const r = richInstance(vm, '__eq__', '__eq__', a, b); return r === NOT_IMPLEMENTED ? a === b : r; }
      return eq(vm, a, b);
    }
    case Cmp.NE: {
      if (a instanceof PyInstance || b instanceof PyInstance) { const r = richInstance(vm, '__ne__', '__ne__', a, b); return r === NOT_IMPLEMENTED ? !eq(vm, a, b) : r; }
      return !eq(vm, a, b);
    }
    case Cmp.IN: return contains(vm, b, a);
    case Cmp.NOT_IN: return !contains(vm, b, a);
    case Cmp.IS: return identical(a, b);
    case Cmp.IS_NOT: return !identical(a, b);
  }
  if (typeof a === 'boolean') a = a ? 1 : 0;
  if (typeof b === 'boolean') b = b ? 1 : 0;
  if (isNum(a) && isNum(b)) return test(op, cmpNum(a, b));
  if (typeof a === 'string' && typeof b === 'string') return test(op, cmpStr(a, b));
  if ((a instanceof PyList && b instanceof PyList) || (a instanceof PyTuple && b instanceof PyTuple)) {
    deep(depth);
    const n = Math.min(a.items.length, b.items.length);
    for (let i = 0; i < n; i++) {
      vm.charge(1);
      if (!eq(vm, a.items[i], b.items[i], depth + 1)) return compare(vm, op, a.items[i], b.items[i], depth + 1);
    }
    return test(op, a.items.length - b.items.length);
  }
  const x = asSet(vm, a); const y = asSet(vm, b);
  if (x && y) {
    switch (op) {
      case Cmp.LE: return x.size <= y.size && subset(vm, x, y);
      case Cmp.LT: return x.size < y.size && subset(vm, x, y);
      case Cmp.GE: return y.size <= x.size && subset(vm, y, x);
      default: return y.size < x.size && subset(vm, y, x);
    }
  }
  if (a instanceof PyInstance || b instanceof PyInstance) {
    const r = richInstance(vm, DUNDER[op], SWAPPED[op], a, b);
    if (r !== NOT_IMPLEMENTED) return r;
  }
  throw err('TypeError', `'${COMPARE_OPS[op]}' not supported between instances of '${typeName(a)}' and '${typeName(b)}'`);
}
export const lt = (vm: VM, a: Value, b: Value): boolean => (typeof a === 'number' && typeof b === 'number' ? a < b : truth(vm, compare(vm, Cmp.LT, a, b)));

export function identical(a: Value, b: Value): boolean {
  return a === b;
}

export function contains(vm: VM, c: Value, x: Value): boolean {
  if (typeof c === 'string') {
    if (typeof x !== 'string') throw err('TypeError', `'in <string>' requires string as left operand, not ${typeName(x)}`);
    vm.charge(c.length >> 5);
    return c.includes(x);
  }
  if (c instanceof PyDict || c instanceof PySet) return c.t.has(x instanceof PySet && !x.frozen && c instanceof PySet ? hashKey(vm, new PySet(x.t, true)) : hashKey(vm, x));
  if (c instanceof PyDictView && c.kind === 'keys') return c.d.t.has(hashKey(vm, x));
  if (c instanceof PyRange) {
    x = unbool(x);
    if (x instanceof PyFloat && Number.isInteger(x.v)) x = x.v;
    if (typeof x !== 'number') return false;
    return (c.step > 0 ? x >= c.start && x < c.stop : x <= c.start && x > c.stop) && (x - c.start) % c.step === 0;
  }
  if (c instanceof PyList || c instanceof PyTuple) {
    const it = c.items;
    for (let i = 0; i < it.length; i++) { vm.charge(1); if (it[i] === x || eq(vm, it[i], x)) return true; }
    return false;
  }
  const r = callSpecial(vm, c, '__contains__', x);
  if (r !== undefined) return truth(vm, r);
  let it: Value;
  try { it = getIter(vm, c); } catch { throw err('TypeError', `argument of type '${typeName(c)}' is not iterable`); }
  for (let v = next(vm, it); v !== undefined; v = next(vm, it)) { vm.charge(1); if (eq(vm, v, x)) return true; }
  return false;
}

// ---- binary operators ----

const DUNDER_BIN = ['add', 'sub', 'mul', 'truediv', 'floordiv', 'mod', 'pow', 'lshift', 'rshift', 'and', 'or', 'xor', 'matmul'];

function repeat<S>(vm: VM, n: Value, len: number, make: (n: number) => S): S {
  n = unbool(n);
  if (typeof n === 'bigint') { if (n < 0n || len === 0) n = 0; else throw err('OverflowError', "cannot fit 'int' into an index-sized integer"); }
  const k = Math.max(0, n as number);
  vm.alloc(56 + k * len * 8);
  vm.charge((k * len) >>> 4);
  return make(k);
}

export function binary(vm: VM, op: Bin, a: Value, b: Value, inplace = false): Value {
  const r = arith(vm, op, a, b);
  if (r !== NOT_IMPLEMENTED) return r;
  if (typeof a === 'string') {
    if (op === Bin.ADD && typeof b === 'string') { vm.alloc(24 + a.length + b.length); vm.charge((a.length + b.length) >> 8); return a + b; }
    if (op === Bin.MUL && (isInt(b) || typeof b === 'boolean')) {
      const s = a;
      return repeat(vm, b, s.length / 8, (n) => s.repeat(n));
    }
    if (op === Bin.MOD) {
      const args = b instanceof PyTuple ? b.items : [b];
      return percentFormat(vm, a, args, b, b instanceof PyDict ? (k) => getItem(vm, b, k) : null, (v) => str(vm, v), (v) => repr(vm, v));
    }
  }
  if (a instanceof PyList || a instanceof PyTuple) {
    const x = a.items;
    if (op === Bin.ADD) {
      if (inplace && a instanceof PyList) { extend(vm, a, b); return a; }
      if (a instanceof PyList ? b instanceof PyList : b instanceof PyTuple) {
        const y = (b as PyList).items;
        vm.alloc(56 + (x.length + y.length) * 8);
        vm.charge((x.length + y.length) >> 4);
        const items = x.concat(y);
        return a instanceof PyList ? new PyList(items) : new PyTuple(items);
      }
      if (!(b instanceof PyInstance)) throw err('TypeError', `can only concatenate ${typeName(a)} (not "${typeName(b)}") to ${typeName(a)}`);
    }
    if (op === Bin.MUL && (isInt(b) || typeof b === 'boolean')) {
      const items = repeat(vm, b, x.length, (n) => { const o: Value[] = []; for (let i = 0; i < n; i++) for (const v of x) o.push(v); return o; });
      if (inplace && a instanceof PyList) { a.items = items; return a; }
      return a instanceof PyList ? new PyList(items) : new PyTuple(items);
    }
  }
  if (op === Bin.MUL && (typeof b === 'string' || b instanceof PyList || b instanceof PyTuple) && (isInt(a) || typeof a === 'boolean')) return binary(vm, op, b, a);
  if (a instanceof PyInstance || b instanceof PyInstance) {
    const n = DUNDER_BIN[op];
    let v = inplace ? callSpecial(vm, a, `__i${n}__`, b) : undefined;
    if (v === undefined || v === NOT_IMPLEMENTED) v = callSpecial(vm, a, `__${n}__`, b);
    if (v === undefined || v === NOT_IMPLEMENTED) v = callSpecial(vm, b, `__r${n}__`, a);
    if (v !== undefined && v !== NOT_IMPLEMENTED) return v;
  }
  if (a instanceof PyDict && b instanceof PyDict) {
    if (a.kind === 'Counter' && b.kind === 'Counter' && (op === Bin.ADD || op === Bin.SUB || op === Bin.AND || op === Bin.OR)) return counterOp(vm, op, a, b);
    if (op === Bin.OR) {
      const out = inplace ? a : new PyDict(a.t.copy());
      if (!inplace) { out.kind = a.kind; out.factory = a.factory; }
      vm.alloc((a.t.size + b.t.size) * 32);
      vm.charge(a.t.size + b.t.size);
      b.t.keys.forEach((k, i) => { if (k !== undefined) out.t.set(b.t.ckeys[i]!, k, b.t.vals[i]); });
      return out;
    }
  }
  if (op === Bin.SUB || op === Bin.AND || op === Bin.OR || op === Bin.XOR) {
    const x = asSet(vm, a); const y = asSet(vm, b);
    if (x && y) {
      const t = setOp(vm, op, x, y);
      if (inplace && a instanceof PySet && !a.frozen) { a.t = t; return a; }
      return new PySet(t, a instanceof PySet && a.frozen);
    }
  }
  if (op === Bin.ADD && typeof a === 'string') throw err('TypeError', `can only concatenate str (not "${typeName(b)}") to str`);
  if (op === Bin.MUL && [a, b].some((v) => typeof v === 'string' || v instanceof PyList || v instanceof PyTuple)) {
    const other = typeof a === 'string' || a instanceof PyList || a instanceof PyTuple ? b : a;
    throw err('TypeError', `can't multiply sequence by non-int of type '${typeName(other)}'`);
  }
  throw err('TypeError', `unsupported operand type(s) for ${op === Bin.POW ? '** or pow()' : BINARY_OPS[op]}${inplace ? '=' : ''}: '${typeName(a)}' and '${typeName(b)}'`);
}

export function setOp(vm: VM, op: Bin, x: Table, y: Table): Table {
  vm.charge(x.size + y.size);
  vm.alloc((x.size + y.size) * 24);
  const t = new Table();
  const copy = (from: Table, keep: ((k: Key) => boolean) | null) => {
    for (let i = 0; i < from.keys.length; i++) {
      const k = from.keys[i];
      if (k !== undefined && (keep === null || keep(from.ckeys[i]!))) t.set(from.ckeys[i]!, k, null);
    }
  };
  if (op === Bin.OR) { copy(x, null); copy(y, null); }
  else if (op === Bin.AND) { const [small, large] = y.size > x.size ? [x, y] : [y, x]; copy(small, (k) => large.has(k)); } // CPython keeps the smaller side's elements
  else { copy(x, (k) => !y.has(k)); if (op === Bin.XOR) copy(y, (k) => !x.has(k)); }
  return t;
}
function counterOp(vm: VM, op: Bin, a: PyDict, b: PyDict): PyDict {
  const out = new PyDict();
  out.kind = 'Counter';
  vm.charge(a.t.size + b.t.size);
  vm.alloc((a.t.size + b.t.size) * 32);
  const keys = new Map<Key, Value>();
  for (const d of [a, b]) d.t.keys.forEach((k, i) => { if (k !== undefined && !keys.has(d.t.ckeys[i]!)) keys.set(d.t.ckeys[i]!, k); });
  for (const [ck, k] of keys) {
    const x = a.t.get(ck) ?? 0; const y = b.t.get(ck) ?? 0;
    const v = op === Bin.ADD || op === Bin.SUB ? arith(vm, op, x, y) : lt(vm, x, y) === (op === Bin.AND) ? x : y;
    if (lt(vm, 0, v)) out.t.set(ck, k, v);
  }
  return out;
}

export function extend(vm: VM, l: PyList, v: Value) {
  const items = v === l ? l.items.slice() : toArray(vm, v);
  vm.alloc(items.length * 8);
  vm.charge(items.length >> 4);
  for (let i = 0; i < items.length; i++) l.items.push(items[i]);
}

// ---- conversion to text ----

export function repr(vm: VM, v: Value): string {
  switch (typeof v) {
    case 'string': vm.charge(v.length >> 5); vm.alloc(v.length); return strRepr(v);
    case 'number': return String(v);
    case 'boolean': return v ? 'True' : 'False';
    case 'bigint': return intToStr(vm, v);
  }
  if (v === null) return 'None';
  if (v instanceof PyFloat) return floatRepr(v.v);
  if (v instanceof PyList) return v.items.length ? guard(vm, v, '[...]', () => `[${join(vm, v.items)}]`) : '[]';
  if (v instanceof PyTuple) return guard(vm, v, '(...)', () => (v.items.length === 1 ? `(${repr(vm, v.items[0])},)` : `(${join(vm, v.items)})`));
  if (v instanceof PyDict) return guard(vm, v, '{...}', () => dictRepr(vm, v));
  if (v instanceof PySet) {
    if (!v.t.size) return v.frozen ? 'frozenset()' : 'set()';
    return guard(vm, v, '{...}', () => { const s = `{${join(vm, v.t.liveKeys())}}`; return v.frozen ? `frozenset(${s})` : s; });
  }
  if (v instanceof PyInstance) {
    const r = callSpecial(vm, v, '__repr__');
    if (r !== undefined) { if (typeof r !== 'string') throw err('TypeError', `__repr__ returned non-string (type ${typeName(r)})`); return r; }
    if (v instanceof PyException) return v.args.length === 1 ? `${v.cls.name}(${repr(vm, v.args[0])})` : `${v.cls.name}(${guard(vm, v, '...', () => join(vm, v.args))})`;
    return `<__main__.${v.cls.name} object at ${addr(v)}>`;
  }
  if (v instanceof PyClass) return `<class '${v.builtin ? (v.name === 'defaultdict' || v.name === 'Counter' || v.name === 'OrderedDict' ? 'collections.' : '') : '__main__.'}${v.name}'>`;
  if (v instanceof PyFunction) return `<function ${v.code.qualname} at ${addr(v)}>`;
  if (v instanceof PyBuiltin || v instanceof PyExternal) return `<built-in function ${v.name}>`;
  if (v instanceof PyMethod) return v.fn instanceof PyBuiltin ? `<built-in method ${v.fn.name} of ${typeName(v.self)} object at ${addr(v)}>` : `<bound method ${v.fn instanceof PyFunction ? v.fn.code.qualname : '?'} of ${repr(vm, v.self)}>`;
  if (v instanceof PyRange) return `range(${v.start}, ${v.bigStop ?? v.stop}${v.step === 1 ? '' : `, ${v.step}`})`;
  if (v instanceof PySlice) return `slice(${repr(vm, v.start)}, ${repr(vm, v.stop)}, ${repr(vm, v.step)})`;
  if (v instanceof PyDictView) return `dict_${v.kind}([${join(vm, toArray(vm, v))}])`;
  if (v instanceof PyModule) return `<module '${v.name}' (built-in)>`;
  if (v === ELLIPSIS) return 'Ellipsis';
  if (v === NOT_IMPLEMENTED) return 'NotImplemented';
  if (v instanceof PyPattern) return `re.compile(${strRepr(v.source)})`;
  if (v instanceof PyMatch) return `<re.Match object; span=(${v.groups[0]}, ${v.groups[1]}), match=${strRepr(v.s.slice(v.groups[0], v.groups[1]))}>`;
  if (v instanceof PyGenerator) return `<generator object ${v.name} at ${addr(v)}>`;
  if (v instanceof PyCode) return `<code object ${v.name}>`;
  return `<${typeName(v)} object at ${addr(v)}>`;
}
const addr = (v: Value) => '0x' + (0x7f0000000000 + oidOf(v as PyList) * 16).toString(16);

function guard(vm: VM, v: Value, cyc: string, f: () => string): string {
  if (vm.reprStack.includes(v)) return cyc;
  deep(vm.reprStack.length);
  vm.reprStack.push(v);
  try { return f(); } finally { vm.reprStack.pop(); }
}
function join(vm: VM, items: Value[]): string {
  vm.charge(items.length);
  const out: string[] = [];
  let n = 0;
  for (const x of items) { const s = repr(vm, x); n += s.length + 2; if (n > 4096) { vm.alloc(n); vm.charge(n >> 5); n = 0; } out.push(s); }
  return out.join(', ');
}
function dictRepr(vm: VM, d: PyDict): string {
  const body = () => {
    const out: string[] = [];
    let order = d.t.keys.map((_, i) => i).filter((i) => d.t.keys[i] !== undefined);
    if (d.kind === 'Counter') order = sortBy(vm, order, order.map((i) => d.t.vals[i]), true);
    for (const i of order) {
      const s = `${repr(vm, d.t.keys[i]!)}: ${repr(vm, d.t.vals[i])}`;
      vm.charge(1 + (s.length >> 5));
      vm.alloc(s.length);
      out.push(s);
    }
    return `{${out.join(', ')}}`;
  };
  if (d.kind === 'dict') return body();
  if (d.kind === 'defaultdict') return `defaultdict(${repr(vm, d.factory)}, ${body()})`;
  return d.t.size ? `${d.kind}(${body()})` : `${d.kind}()`;
}

export function str(vm: VM, v: Value): string {
  if (typeof v === 'string') return v;
  if (v instanceof PyInstance) {
    const r = callSpecial(vm, v, '__str__');
    if (r !== undefined) { if (typeof r !== 'string') throw err('TypeError', `__str__ returned non-string (type ${typeName(r)})`); return r; }
    if (v instanceof PyException && special(v, '__repr__') === undefined) return excStr(vm, v);
    if (v instanceof PyException) return excStr(vm, v);
  }
  return repr(vm, v);
}
export function excStr(vm: VM, e: PyException): string {
  if (!e.args.length) return '';
  if (e.args.length === 1) return isSub(e.cls, EXC.KeyError) ? repr(vm, e.args[0]) : str(vm, e.args[0]);
  return repr(vm, new PyTuple(e.args));
}

// ---- iteration ----

/** Lazy iterables run user code when advanced, so natives must not drain them directly. */
export const isLazy = (v: Value): boolean => v instanceof PyGenerator || v instanceof PyInstance;

/** Returns an iterator. For user classes this calls __iter__, whose result may itself be a PyInstance. */
export function getIter(vm: VM, v: Value): Value {
  if (v instanceof PyList || v instanceof PyTuple || v instanceof PyRange) return new SeqIter(v);
  if (typeof v === 'string') return new StrIter(v);
  if (v instanceof PyDict || v instanceof PySet) return new TableIter(v, 'keys');
  if (v instanceof PyDictView) return new TableIter(v.d, v.kind);
  if (v instanceof PyIter || v instanceof PyGenerator) return v;
  if (v instanceof PyInstance) {
    const it = callSpecial(vm, v, '__iter__');
    if (it !== undefined) {
      if (!(it instanceof PyIter || it instanceof PyGenerator || special(it, '__next__'))) throw err('TypeError', `iter() returned non-iterator of type '${typeName(it)}'`);
      return it;
    }
    if (special(v, '__getitem__')) return vm.callSync(vm.prelude('_getitem_iter'), [v]);
  }
  throw err('TypeError', `'${typeName(v)}' object is not iterable`);
}

/** Advances a native iterator; undefined means exhausted. */
export function nextNative(vm: VM, it: PyIter): Value | undefined {
  if (it instanceof SeqIter) {
    const s = it.seq;
    if (s instanceof PyRange) return it.i < s.len ? s.start + it.i++ * s.step : undefined;
    if (it.i < s.items.length) return s.items[it.i++];
    it.i = Infinity;
    return undefined;
  }
  if (it instanceof TableIter) {
    const t = it.owner.t;
    if (it.size !== t.size) {
      if (it.i === Infinity) return undefined;
      throw err('RuntimeError', `${it.owner instanceof PySet ? 'Set' : 'dictionary'} changed size during iteration`);
    }
    while (it.i < t.keys.length) {
      const i = it.i++;
      const k = t.keys[i];
      if (k === undefined) continue;
      if (it.kind === 'keys') return k;
      if (it.kind === 'values') return t.vals[i];
      vm.alloc(72);
      return new PyTuple([k, t.vals[i]]);
    }
    it.i = Infinity;
    return undefined;
  }
  if (it instanceof EnumerateIter) {
    const v = nextNative(vm, it.it);
    if (v === undefined) return undefined;
    vm.alloc(72);
    const n = it.n;
    it.n = arith(vm, Bin.ADD, n, 1);
    return new PyTuple([n, v]);
  }
  if (it instanceof ZipIter) {
    if (!it.its.length) return undefined;
    const out: Value[] = [];
    for (const x of it.its) { const v = nextNative(vm, x); if (v === undefined) return undefined; out.push(v); }
    vm.alloc(56 + out.length * 8);
    return new PyTuple(out);
  }
  if (it instanceof StrIter) {
    if (it.i >= it.s.length) return undefined;
    const c = it.s.codePointAt(it.i)!;
    it.i += c > 0xffff ? 2 : 1;
    return String.fromCodePoint(c);
  }
  if (it instanceof ReversedIter) {
    if (it.i < 0) return undefined;
    const s = it.seq;
    const i = it.i--;
    return s instanceof PyRange ? s.start + i * s.step : i < s.items.length ? s.items[i] : undefined;
  }
  throw err('TypeError', 'not an iterator');
}

/** Advances any iterator from native code. For generators this runs a nested interpreter loop. */
export function next(vm: VM, it: Value): Value | undefined {
  if (it instanceof PyIter) return nextNative(vm, it);
  try {
    if (it instanceof PyGenerator) return vm.callSync(vm.builtin('next'), [it]);
    if (special(it, '__next__')) return callSpecial(vm, it, '__next__');
  } catch (e) {
    if (vm.isExc(e, 'StopIteration')) return undefined;
    throw e;
  }
  throw err('TypeError', `'${typeName(it)}' object is not an iterator`);
}

/** Materialises any iterable. Never returns the list's own backing array for mutable sources unless `share` is set. */
export function toArray(vm: VM, v: Value): Value[] {
  if (v instanceof PyList || v instanceof PyTuple) return v.items;
  if (v instanceof PyDict || v instanceof PySet) { vm.charge(v.t.size >> 3); return v.t.liveKeys(); }
  if (typeof v === 'string' && !hasAstral(v)) { vm.charge(v.length >> 3); vm.alloc(v.length * 8); return v.split(''); }
  if (v instanceof PyRange) {
    vm.charge(v.len >> 3);
    vm.alloc(v.len * 8);
    const out = new Array<Value>(v.len);
    for (let i = 0; i < v.len; i++) out[i] = v.start + i * v.step;
    return out;
  }
  const it = getIter(vm, v);
  const out: Value[] = [];
  for (let x = next(vm, it); x !== undefined; x = next(vm, it)) { out.push(x); if ((out.length & 63) === 0) { vm.charge(64); vm.alloc(512); } }
  return out;
}

/** Stable merge sort of `items` by `keys` that, like CPython, only ever asks `<`. */
export function sortBy<X>(vm: VM, items: X[], keys: Value[], reverse: boolean): X[] {
  const n = items.length;
  vm.charge(Math.floor((n * Math.log2(n + 1)) / 4));
  vm.alloc(n * 24);
  const idx = Array.from({ length: n }, (_, i) => i);
  // Python keeps equal elements in original order even when reversing.
  if (keys.every((k) => typeof k === 'number')) {
    const ks = keys as number[];
    idx.sort(reverse ? (a, b) => ks[b] - ks[a] || a - b : (a, b) => ks[a] - ks[b] || a - b);
  } else if (keys.every((k) => typeof k === 'string' && !hasAstral(k))) {
    const ks = keys as string[];
    vm.charge(ks.reduce((s, k) => s + k.length, 0) >> 3);
    idx.sort((a, b) => (ks[a] === ks[b] ? a - b : ks[a] < ks[b] !== reverse ? -1 : 1));
  } else {
    if (reverse) idx.reverse();
    let src = idx; let dst = new Array<number>(n);
    for (let w = 1; w < n; w *= 2) {
      for (let lo = 0; lo < n; lo += 2 * w) {
        const mid = Math.min(lo + w, n); const hi = Math.min(lo + 2 * w, n);
        let i = lo; let j = mid;
        for (let k = lo; k < hi; k++) {
          if (i < mid && j < hi) { vm.charge(1); dst[k] = lt(vm, keys[src[j]], keys[src[i]]) ? src[j++] : src[i++]; }
          else dst[k] = i < mid ? src[i++] : src[j++];
        }
      }
      [src, dst] = [dst, src];
    }
    if (reverse) src.reverse();
    return src.map((i) => items[i]);
  }
  return idx.map((i) => items[i]);
}

// ---- subscripting ----

export function index(vm: VM, v: Value, what: string): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'bigint') {
    // Beyond any real length but still a machine index: let the caller report "out of range".
    if (v >= -(2n ** 63n) && v < 2n ** 63n) return v > 0n ? Number.MAX_SAFE_INTEGER : -Number.MAX_SAFE_INTEGER;
    throw err('IndexError', "cannot fit 'int' into an index-sized integer");
  }
  const r = callSpecial(vm, v, '__index__');
  if (typeof r === 'number') return r;
  throw err('TypeError', what);
}

/** Resolves slice bounds to [start, step, count]. */
export function sliceRange(vm: VM, s: PySlice, len: number): [number, number, number] {
  const get = (v: Value, d: number): number => {
    if (v === null) return d;
    if (typeof v === 'bigint') return v > 0n ? Number.MAX_SAFE_INTEGER : -Number.MAX_SAFE_INTEGER;
    return index(vm, v, 'slice indices must be integers or None or have an __index__ method');
  };
  const step = get(s.step, 1);
  if (step === 0) throw err('ValueError', 'slice step cannot be zero');
  const lo = step > 0 ? 0 : -1; const hi = step > 0 ? len : len - 1;
  const clamp = (x: number) => (x < 0 ? Math.max(x + len, lo) : Math.min(x, hi));
  const start = s.start === null ? (step > 0 ? 0 : len - 1) : clamp(get(s.start, 0));
  const stop = s.stop === null ? (step > 0 ? len : -1) : clamp(get(s.stop, 0));
  return [start, step, Math.max(0, Math.ceil((stop - start) / step))];
}
function pick<X>(vm: VM, xs: ArrayLike<X> & { slice(a: number, b: number): ArrayLike<X> }, s: PySlice): ArrayLike<X> {
  const [start, step, n] = sliceRange(vm, s, xs.length);
  vm.alloc(56 + n * 8);
  vm.charge(n >> 4);
  if (step === 1) return xs.slice(start, start + n);
  const out = new Array<X>(n);
  for (let i = 0; i < n; i++) out[i] = xs[start + i * step];
  return out;
}

export function getItem(vm: VM, o: Value, i: Value): Value {
  if (o instanceof PyList || o instanceof PyTuple) {
    const items = o.items;
    if (typeof i !== 'number') {
      if (i instanceof PySlice) { const r = pick(vm, items, i) as Value[]; return o instanceof PyList ? new PyList(r) : new PyTuple(r); }
      const what = `${typeName(o)} indices must be integers or slices, not ${typeName(i)}`;
      i = index(vm, i, what);
    }
    const v = items[i < 0 ? i + items.length : i];
    if (v === undefined) throw err('IndexError', `${typeName(o)} index out of range`);
    return v;
  }
  if (o instanceof PyDict) {
    const k = hashKey(vm, i);
    const v = o.t.get(k);
    if (v !== undefined) return v;
    if (o.kind === 'Counter') return 0;
    if (o.kind === 'defaultdict' && o.factory !== null) {
      const d = vm.callSync(o.factory, []);
      vm.alloc(48);
      o.t.set(k, i, d);
      return d;
    }
    throw err('KeyError', i);
  }
  if (typeof o === 'string') {
    if (i instanceof PySlice) {
      if (hasAstral(o)) return (pick(vm, Array.from(o), i) as string[]).join('');
      const [start, step, n] = sliceRange(vm, i, o.length);
      vm.alloc(24 + n);
      vm.charge(n >> 6);
      if (step === 1) return o.slice(start, start + n);
      let s = '';
      vm.charge(n >> 3);
      for (let k = 0; k < n; k++) s += o[start + k * step];
      return s;
    }
    let k = index(vm, i, `string indices must be integers, not '${typeName(i)}'`);
    if (hasAstral(o)) {
      vm.charge(o.length >> 4);
      const cs = Array.from(o);
      const c = cs[k < 0 ? k + cs.length : k];
      if (c === undefined) throw err('IndexError', 'string index out of range');
      return c;
    }
    if (k < 0) k += o.length;
    if (k < 0 || k >= o.length) throw err('IndexError', 'string index out of range');
    return o[k];
  }
  if (o instanceof PyRange) {
    if (i instanceof PySlice) { const [s, st, n] = sliceRange(vm, i, o.len); return new PyRange(o.start + s * o.step, o.start + (s + n * st) * o.step, o.step * st); }
    let k = index(vm, i, `range indices must be integers or slices, not ${typeName(i)}`);
    if (k < 0) k += o.len;
    if (k < 0 || k >= o.len) throw err('IndexError', 'range object index out of range');
    return o.start + k * o.step;
  }
  if (o instanceof PyClass) return o; // list[int] and friends: parameters are ignored
  if (o instanceof PyMatch) return vm.callSync(getAttr(vm, o, 'group'), [i]);
  const r = callSpecial(vm, o, '__getitem__', i);
  if (r !== undefined) return r;
  throw err('TypeError', `'${typeName(o)}' object is not subscriptable`);
}

export function setItem(vm: VM, o: Value, i: Value, v: Value) {
  if (o instanceof PyList) {
    if (i instanceof PySlice) {
      const [start, step, n] = sliceRange(vm, i, o.items.length);
      const src = v === o ? o.items.slice() : isIterable(v) ? toArray(vm, v) : null;
      if (!src) throw err('TypeError', step === 1 ? 'can only assign an iterable' : 'must assign iterable to extended slice');
      vm.charge((o.items.length + src.length) >> 4);
      vm.alloc(src.length * 8);
      if (step === 1) o.items = o.items.slice(0, start).concat(src, o.items.slice(start + n));
      else {
        if (src.length !== n) throw err('ValueError', `attempt to assign sequence of size ${src.length} to extended slice of size ${n}`);
        for (let k = 0; k < n; k++) o.items[start + k * step] = src[k];
      }
      return;
    }
    let k = index(vm, i, `list indices must be integers or slices, not ${typeName(i)}`);
    if (k < 0) k += o.items.length;
    if (k < 0 || k >= o.items.length) throw err('IndexError', 'list assignment index out of range');
    o.items[k] = v;
    return;
  }
  if (o instanceof PyDict) { vm.alloc(40); o.t.set(hashKey(vm, i), i, v); return; }
  if (callSpecial(vm, o, '__setitem__', i, v) !== undefined) return;
  throw err('TypeError', `'${typeName(o)}' object does not support item assignment`);
}

export function delItem(vm: VM, o: Value, i: Value) {
  if (o instanceof PyList) {
    vm.charge(o.items.length >> 5);
    if (i instanceof PySlice) {
      const [start, step, n] = sliceRange(vm, i, o.items.length);
      if (step === 1) o.items.splice(start, n);
      else { const drop = new Set<number>(); for (let k = 0; k < n; k++) drop.add(start + k * step); vm.charge(o.items.length); o.items = o.items.filter((_, k) => !drop.has(k)); }
      return;
    }
    let k = index(vm, i, `list indices must be integers or slices, not ${typeName(i)}`);
    if (k < 0) k += o.items.length;
    if (k < 0 || k >= o.items.length) throw err('IndexError', 'list assignment index out of range');
    o.items.splice(k, 1);
    return;
  }
  if (o instanceof PyDict) { if (o.t.delete(hashKey(vm, i)) === undefined) throw err('KeyError', i); return; }
  if (callSpecial(vm, o, '__delitem__', i) !== undefined) return;
  throw err('TypeError', `'${typeName(o)}' object doesn't support item deletion`);
}

export const isIterable = (v: Value): boolean =>
  v instanceof PyList || v instanceof PyTuple || typeof v === 'string' || v instanceof PyDict || v instanceof PySet || v instanceof PyRange ||
  v instanceof PyDictView || v instanceof PyIter || v instanceof PyGenerator || special(v, '__iter__') !== undefined || special(v, '__getitem__') !== undefined;

// ---- attributes ----

/** Every lookup goes through Maps keyed by name, so no JS property of a host object is ever reachable. */
export function getAttr(vm: VM, o: Value, name: string): Value {
  const v = findAttr(vm, o, name);
  if (v !== undefined) return v;
  if (o instanceof PyInstance) { const r = callSpecial(vm, o, '__getattr__', name); if (r !== undefined) return r; }
  if (o instanceof PyClass) throw err('AttributeError', `type object '${o.name}' has no attribute '${name}'`);
  if (o instanceof PyModule) throw err('AttributeError', `module '${o.name}' has no attribute '${name}'`);
  throw err('AttributeError', `'${typeName(o instanceof PySuper ? o : o)}' object has no attribute '${name}'`);
}

export function findAttr(vm: VM, o: Value, name: string): Value | undefined {
  if (o instanceof PyInstance) {
    const c = o.cls.lookup(name);
    if (c instanceof PyProperty) return vm.callSync(c.get, [o]);
    const own = o.attrs.get(name);
    if (own !== undefined) return own;
    if (o instanceof PyException) {
      if (name === 'args') return new PyTuple(o.args);
      if (name === '__cause__') return o.cause;
      if (name === '__context__') return o.context;
      if (name === '__traceback__') return null;
      if (name === 'value' && isSub(o.cls, EXC.StopIteration)) return o.args[0] ?? null;
      if (name === 'code' && isSub(o.cls, EXC.SystemExit)) return o.args[0] ?? null;
    }
    if (c !== undefined) return c instanceof PyBuiltin && classOwning(o.cls, name)?.builtin ? new PyMethod(o, c) : bind(c, o, o.cls);
    if (name === '__dict__') { const d = new PyDict(); for (const [k, v] of o.attrs) d.t.set(hashKey(vm, k), k, v); return d; }
  } else if (o instanceof PyClass) {
    const c = o.lookup(name);
    if (c instanceof PyClassMethod) return new PyMethod(o, c.fn);
    if (c instanceof PyStatic) return c.fn;
    if (c !== undefined) return c;
    if (name === '__name__' || name === '__qualname__') return o.name;
    if (name === '__mro__') return new PyTuple(o.mro.slice());
    if (name === '__bases__') return new PyTuple(o.bases.slice());
    if (name === '__module__') return o.builtin ? 'builtins' : '__main__';
  } else if (o instanceof PyModule) {
    const v = o.ns.m.get(name);
    if (v !== undefined) return v;
    if (name === '__name__') return o.name;
  } else if (o instanceof PySuper) {
    const start = typeOf(o.self) === T.type ? (o.self as PyClass) : typeOf(o.self);
    const mro = start.mro;
    for (let i = mro.indexOf(o.cls) + 1; i < mro.length; i++) {
      const f = mro[i].ns.m.get(name);
      if (f === undefined) continue;
      if (f instanceof PyProperty) return vm.callSync(f.get, [o.self]);
      return f instanceof PyBuiltin ? new PyMethod(o.self, f) : bind(f, o.self, start);
    }
  } else if (o instanceof PyFunction || o instanceof PyBuiltin) {
    if (o instanceof PyFunction) { const v = o.attrs?.m.get(name); if (v !== undefined) return v; if (name === '__qualname__') return o.code.qualname; }
    if (name === '__name__') return o instanceof PyFunction ? o.code.name : o.name;
    if (name === '__doc__') return null;
  } else if (o instanceof PyMethod) {
    if (name === '__self__') return o.self;
    if (name === '__func__') return o.fn;
    if (name === '__name__') return getAttr(vm, o.fn, name);
  } else if (o instanceof PyProperty) {
    if (name === 'setter') return new PyMethod(o, vm.builtin('_property_setter'));
    if (name === 'getter') return new PyMethod(o, vm.builtin('_property_getter'));
  } else {
    if (o instanceof PyRange || o instanceof PySlice) { if (name === 'start') return o.start; if (name === 'stop') return o instanceof PyRange ? (o.bigStop ?? o.stop) : o.stop; if (name === 'step') return o.step; }
    if (o instanceof PyDict && name === 'default_factory' && o.kind === 'defaultdict') return o.factory;
    if (o instanceof PyPattern && name === 'pattern') return o.source;
    if (o instanceof PyMatch) { if (name === 'string') return o.s; if (name === 're') return o.pat; }
    if (isInt(o) || o instanceof PyFloat) { if (name === 'real') return o; if (name === 'imag') return 0; if (name === 'numerator' && isInt(o)) return o; if (name === 'denominator' && isInt(o)) return 1; }
    const m = typeOf(o).lookup(name);
    if (m !== undefined) return new PyMethod(o, m);
  }
  if (name === '__class__') return typeOf(o);
  if (name === '__doc__') return null;
  return undefined;
}
function classOwning(c: PyClass, name: string): PyClass | undefined { return c.mro.find((k) => k.ns.m.has(name)); }

export function setAttr(vm: VM, o: Value, name: string, v: Value) {
  if (o instanceof PyInstance) {
    const p = o.cls.lookup(name);
    if (p instanceof PyProperty) {
      if (p.set === null) throw err('AttributeError', `property '${name}' of '${o.cls.name}' object has no setter`);
      vm.callSync(p.set, [o, v]);
      return;
    }
    if (o.cls.lookup('__frozen__') === true) throw new PyError(new PyException(vm.prelude('dataclasses_FrozenInstanceError') as PyClass, [`cannot assign to field '${name}'`]));
    if (o instanceof PyException && name === 'args') { o.args = toArray(vm, v).slice(); return; }
    if (o instanceof PyException && name === '__cause__') { o.cause = v; o.suppress = true; return; }
    vm.alloc(48);
    o.attrs.set(name, v);
    return;
  }
  // Interpreter-owned classes, modules and helper functions are shared between sandboxes, so they are read-only.
  if (o instanceof PyClass) {
    if (o.builtin) throw err('TypeError', `cannot set '${name}' attribute of immutable type '${o.name}'`);
    vm.alloc(48);
    if (name === '__name__' && typeof v === 'string') o.name = v;
    o.ns.m.set(name, v);
    return;
  }
  if (o instanceof PyFunction && !STATIC.has(o)) { vm.alloc(48); (o.attrs ??= vm.newNS()).m.set(name, v); return; }
  if (o instanceof PyModule) throw err('AttributeError', `module '${o.name}' is read-only in this interpreter`);
  throw err('AttributeError', `'${typeName(o)}' object has no attribute '${name}'`);
}

export function delAttr(_vm: VM, o: Value, name: string) {
  const m = o instanceof PyInstance ? o.attrs : o instanceof PyClass && !o.builtin ? o.ns.m : o instanceof PyFunction ? o.attrs?.m : undefined;
  if (!m?.delete(name)) throw err('AttributeError', `'${typeName(o)}' object has no attribute '${name}'`);
}
