/** Built-in functions and the constructors of built-in types. */
import { fixed, scaled, strLen, strRepr } from './format.ts';
import { add, arith, bitLength, type Int, isInt, norm, parseInt10, powInt, toFloat } from './numbers.ts';
import {
  ELLIPSIS, EnumerateIter, NOT_IMPLEMENTED, oidOf, PyClass, PyClassMethod, PyDict, PyDictView, PyException, PyExternal, PyFloat,
  PyFunction, PyBuiltin, PyInstance, PyIter, PyList, PyMethod, PyObj, PyProperty, PyRange, PySet, PySlice, PyStatic, PySuper, PyTuple,
  ReversedIter, Table, type Value, ZipIter,
} from './objects.ts';
import { Bin, Cmp } from './opcodes.ts';
import * as ops from './ops.ts';
import { BUILTINS, CLASSES, def, err, EXC, isSub, T, typeName, typeOf } from './types.ts';
import { BUILTIN_NS, SOLE_ARG, type VM } from './vm.ts';

/** Reads keyword arguments for a native function, rejecting unknown ones. */
export function kwargs(fn: string, kw: Map<string, Value> | null, ...names: string[]): (Value | undefined)[] {
  if (!kw) return [];
  for (const k of kw.keys()) if (!names.includes(k)) throw err('TypeError', `${fn}() got an unexpected keyword argument '${k}'`);
  return names.map((n) => kw.get(n));
}
export function arity(fn: string, args: Value[], min: number, max: number) {
  if (args.length >= min && args.length <= max) return;
  if (min === max) throw err('TypeError', min === 1 ? `${fn}() takes exactly one argument (${args.length} given)` : `${fn} expected ${min} argument${min === 1 ? '' : 's'}, got ${args.length}`);
  throw err('TypeError', args.length < min ? `${fn} expected at least ${min} argument${min === 1 ? '' : 's'}, got ${args.length}` : `${fn} expected at most ${max} argument${max === 1 ? '' : 's'}, got ${args.length}`);
}
export const intArg = (v: Value): number => {
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'bigint') throw err('OverflowError', 'Python int too large to convert to C ssize_t');
  throw err('TypeError', `'${typeName(v)}' object cannot be interpreted as an integer`);
};

function ctor(c: PyClass, fn: NonNullable<PyClass['ctor']>, drain: number[] = []) { c.ctor = fn; c.drain = drain; }

export function floatToInt(v: number): Int {
  if (Number.isNaN(v)) throw err('ValueError', 'cannot convert float NaN to integer');
  if (!Number.isFinite(v)) throw err('OverflowError', 'cannot convert float infinity to integer');
  const t = Math.trunc(v) + 0;
  return Number.isSafeInteger(t) ? t : BigInt(t);
}

export function parseFloatStr(s: string): number {
  const t = s.trim();
  const m = /^([+-]?)(inf(?:inity)?|nan)$/i.exec(t);
  if (m) return (m[1] === '-' ? -1 : 1) * (m[2][0].toLowerCase() === 'i' ? Infinity : NaN);
  if (!/^[+-]?(\d+(_\d+)*\.?(\d+(_\d+)*)?|\.\d+(_\d+)*)(e[+-]?\d+(_\d+)*)?$/i.test(t)) throw err('ValueError', `could not convert string to float: ${strRepr(s)}`);
  return Number(t.replace(/_/g, ''));
}

ctor(T.int, (vm, args, kw) => {
  const [kbase] = kwargs('int', kw, 'base');
  arity('int', args, 0, 2);
  if (!args.length) return 0;
  const v = args[0];
  const base = args[1] ?? kbase;
  if (typeof v === 'string') return parseInt10(vm, v, base === undefined ? 10 : intArg(base));
  if (base !== undefined) throw err('TypeError', "int() can't convert non-string with explicit base");
  if (isInt(v)) return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v instanceof PyFloat) return floatToInt(v.v);
  const r = ops.callSpecial(vm, v, '__int__') ?? ops.callSpecial(vm, v, '__index__');
  if (r !== undefined) return r;
  throw err('TypeError', `int() argument must be a string, a bytes-like object or a real number, not '${typeName(v)}'`);
});
ctor(T.float, (vm, args) => {
  arity('float', args, 0, 1);
  const v = args[0] ?? 0;
  if (v instanceof PyFloat) return v;
  if (isInt(v)) return new PyFloat(toFloat(v));
  if (typeof v === 'boolean') return new PyFloat(v ? 1 : 0);
  if (typeof v === 'string') { vm.charge(v.length >> 3); return new PyFloat(parseFloatStr(v)); }
  const r = ops.callSpecial(vm, v, '__float__');
  if (r !== undefined) return r;
  throw err('TypeError', `float() argument must be a string or a real number, not '${typeName(v)}'`);
});
ctor(T.bool, (vm, args) => { arity('bool', args, 0, 1); return args.length ? ops.truth(vm, args[0]) : false; });
ctor(T.str, (vm, args) => { arity('str', args, 0, 3); return args.length ? ops.str(vm, args[0]) : ''; });
ctor(T.list, (vm, args) => {
  arity('list', args, 0, 1);
  if (!args.length) return new PyList([]);
  const xs = ops.toArray(vm, args[0]);
  vm.alloc(56 + xs.length * 8);
  vm.charge(xs.length >> 4);
  return new PyList(xs.slice());
}, [0]);
ctor(T.tuple, (vm, args) => {
  arity('tuple', args, 0, 1);
  if (!args.length) return new PyTuple([]);
  if (args[0] instanceof PyTuple) return args[0];
  const xs = ops.toArray(vm, args[0]);
  vm.alloc(56 + xs.length * 8);
  return new PyTuple(xs.slice());
}, [0]);
ctor(T.set, (vm, args) => { arity('set', args, 0, 1); return new PySet(args.length ? ops.tableOf(vm, ops.toArray(vm, args[0])) : new Table()); }, [0]);
ctor(T.frozenset, (vm, args) => { arity('frozenset', args, 0, 1); return new PySet(args.length ? ops.tableOf(vm, ops.toArray(vm, args[0])) : new Table(), true); }, [0]);

/** dict(...) and dict.update(...): accepts a mapping or an iterable of pairs, then keyword arguments. */
export function updateDict(vm: VM, d: PyDict, src: Value | undefined, kw: Map<string, Value> | null) {
  if (src instanceof PyDict) {
    vm.charge(src.t.size >> 1);
    vm.alloc(src.t.size * 40);
    src.t.keys.forEach((k, i) => { if (k !== undefined) d.t.set(src.t.ckeys[i]!, k, src.t.vals[i]); });
  } else if (src !== undefined) {
    const items = ops.toArray(vm, src);
    items.forEach((p, i) => {
      if (!ops.isIterable(p)) throw err('TypeError', `cannot convert dictionary update sequence element #${i} to a sequence`);
      const kv = ops.toArray(vm, p);
      if (kv.length !== 2) throw err('ValueError', `dictionary update sequence element #${i} has length ${kv.length}; 2 is required`);
      ops.setItem(vm, d, kv[0], kv[1]);
      vm.charge(1);
    });
  }
  kw?.forEach((v, k) => ops.setItem(vm, d, k, v));
}
export function countInto(vm: VM, d: PyDict, src: Value | undefined, kw: Map<string, Value> | null, sign: 1 | -1) {
  const bump = (k: Value, n: Value) => { const h = ops.hashKey(vm, k); vm.alloc(8); d.t.set(h, k, arith(vm, sign > 0 ? Bin.ADD : Bin.SUB, d.t.get(h) ?? 0, n)); };
  if (src instanceof PyDict) src.t.keys.forEach((k, i) => { if (k !== undefined) bump(k, src.t.vals[i]); });
  else if (src !== undefined && src !== null) for (const x of ops.toArray(vm, src)) { vm.charge(1); bump(x, 1); }
  kw?.forEach((v, k) => bump(k, v));
}
ctor(T.dict, (vm, args, kw) => { arity('dict', args, 0, 1); const d = new PyDict(); vm.alloc(120); updateDict(vm, d, args[0], kw); return d; }, [0]);
ctor(T.OrderedDict, (vm, args, kw) => { const d = new PyDict(); d.kind = 'OrderedDict'; vm.alloc(120); updateDict(vm, d, args[0], kw); return d; }, [0]);
ctor(T.defaultdict, (vm, args, kw) => {
  const d = new PyDict();
  d.kind = 'defaultdict';
  d.factory = args[0] ?? null;
  vm.alloc(120);
  if (d.factory !== null && !callable(d.factory)) throw err('TypeError', 'first argument must be callable or None');
  updateDict(vm, d, args[1], kw);
  return d;
}, [1]);
ctor(T.Counter, (vm, args, kw) => { const d = new PyDict(); d.kind = 'Counter'; vm.alloc(120); countInto(vm, d, args[0], kw, 1); return d; }, [0]);
ctor(T.range, (_vm, args) => {
  arity('range', args, 1, 3);
  const at = args.length === 1 ? 0 : 1;
  const big = typeof args[at] === 'bigint' ? args[at] : null;
  const n = args.map((a, i) => (i === at && big !== null ? Number(big) : intArg(a)));
  const step = n[2] ?? 1;
  if (step === 0) throw err('ValueError', 'range() arg 3 must not be zero');
  const r = n.length === 1 ? new PyRange(0, n[0], 1) : new PyRange(n[0], n[1], step);
  r.bigStop = big;
  return r;
});
ctor(T.slice, (_vm, args) => { arity('slice', args, 1, 3); return args.length === 1 ? new PySlice(null, args[0], null) : new PySlice(args[0], args[1], args[2] ?? null); });
ctor(T.type, (_vm, args) => { if (args.length !== 1) throw err('TypeError', 'type() with three arguments is not supported'); return typeOf(args[0]); });
ctor(T.object, () => new PyInstance(T.object));
ctor(T.property, (_vm, args) => new PyProperty(args[0] ?? null, args[1] ?? null));
ctor(T.staticmethod, (_vm, args) => new PyStatic(args[0]));
ctor(T.classmethod, (_vm, args) => new PyClassMethod(args[0]));
ctor(T.super, (vm, args) => {
  if (args.length === 2) { if (!(args[0] instanceof PyClass)) throw err('TypeError', 'super() argument 1 must be a type'); return new PySuper(args[0], args[1]); }
  for (let i = vm.frames.length - 1; i >= 0; i--) {
    const f = vm.frames[i];
    if (!f.func?.cls || !f.code.argcount) continue;
    const c = f.code.cellParams.indexOf(0);
    const self = c >= 0 && c % 2 === 0 ? f.cells[f.code.cellParams[c + 1]].v : f.locals[0];
    if (self !== undefined) return new PySuper(f.func.cls, self);
  }
  throw err('RuntimeError', 'super(): no arguments');
});
ctor(T.enumerate, (vm, args, kw) => {
  const [s] = kwargs('enumerate', kw, 'start');
  arity('enumerate', args, 1, 2);
  const start = args[1] ?? s ?? 0;
  if (ops.isLazy(args[0])) return vm.call(vm.prelude('_enumerate'), [args[0], start], null);
  return new EnumerateIter(ops.getIter(vm, args[0]) as PyIter, start);
});
ctor(T.zip, (vm, args, kw) => {
  const [strict] = kwargs('zip', kw, 'strict');
  if (args.some(ops.isLazy) || (strict !== undefined && strict !== false)) return vm.call(vm.prelude('_zip'), [new PyList(args), strict ?? false], null);
  return new ZipIter(args.map((a) => ops.getIter(vm, a) as PyIter));
});
T.revseq.ctor = (vm, args) => {
  arity('reversed', args, 1, 1);
  const v = args[0];
  if (v instanceof PyList || v instanceof PyTuple || v instanceof PyRange) return new ReversedIter(v);
  if (typeof v === 'string' || v instanceof PyDict || (v instanceof PyDictView)) return new ReversedIter(new PyTuple(ops.toArray(vm, v)));
  const r = ops.callSpecial(vm, v, '__reversed__');
  if (r !== undefined) return r;
  throw err('TypeError', `'${typeName(v)}' object is not reversible`);
};

export const callable = (v: Value): boolean =>
  v instanceof PyFunction || v instanceof PyBuiltin || v instanceof PyMethod || v instanceof PyClass || v instanceof PyExternal || (v instanceof PyInstance && v.cls.lookup('__call__') !== undefined);

// ---- functions ----

def('print', (vm, args, kw) => {
  const [sep, end] = kwargs('print', kw, 'sep', 'end', 'flush', 'file');
  const gap = sep === undefined || sep === null ? ' ' : (sep as string);
  // Written piecewise: if converting a later argument raises, the earlier ones have been printed.
  args.forEach((a, i) => { if (i) vm.write(gap); const s = ops.str(vm, a); vm.charge(s.length >> 4); vm.write(s); });
  vm.write(end === undefined || end === null ? '\n' : (end as string));
  return null;
});
def('len', (vm, args) => {
  arity('len', args, 1, 1);
  const v = args[0];
  if (v instanceof PyList || v instanceof PyTuple) return v.items.length;
  if (typeof v === 'string') { vm.charge(v.length >> 8); return strLen(v); }
  if (v instanceof PyDict || v instanceof PySet) return v.t.size;
  if (v instanceof PyRange) { if (!Number.isSafeInteger(v.len)) throw err('OverflowError', 'Python int too large to convert to C ssize_t'); return v.len; }
  if (v instanceof PyDictView) return v.d.t.size;
  const r = ops.callSpecial(vm, v, '__len__');
  if (r !== undefined) { if (typeof r !== 'number') throw err('TypeError', `'${typeName(r)}' object cannot be interpreted as an integer`); if (r < 0) throw err('ValueError', '__len__() should return >= 0'); return r; }
  throw err('TypeError', `object of type '${typeName(v)}' has no len()`);
});
def('abs', (vm, args) => {
  arity('abs', args, 1, 1);
  const v = args[0];
  if (typeof v === 'number') return Math.abs(v);
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'bigint') return v < 0n ? -v : v;
  if (v instanceof PyFloat) return new PyFloat(Math.abs(v.v));
  const r = ops.callSpecial(vm, v, '__abs__');
  if (r !== undefined) return r;
  throw err('TypeError', `bad operand type for abs(): '${typeName(v)}'`);
});
for (const name of ['min', 'max'] as const) {
  def(name, (vm, args, kw) => {
    const [key, dflt] = kwargs(name, kw, 'key', 'default');
    if (!args.length) throw err('TypeError', `${name} expected at least 1 argument, got 0`);
    const xs = args.length === 1 ? ops.toArray(vm, args[0]) : args;
    if (!xs.length) { if (dflt !== undefined) return dflt; throw err('ValueError', `${name}() iterable argument is empty`); }
    if (key !== undefined && key !== null) return vm.call(vm.prelude(`_${name}_key`), [new PyList(xs), key], null);
    vm.charge(xs.length >> 1);
    let best = xs[0];
    for (let i = 1; i < xs.length; i++) if (name === 'min' ? ops.lt(vm, xs[i], best) : ops.truth(vm, ops.compare(vm, 4, xs[i], best))) best = xs[i];
    return best;
  }, [SOLE_ARG]);
}
def('sum', (vm, args, kw) => {
  const [s] = kwargs('sum', kw, 'start');
  arity('sum', args, 1, 2);
  const xs = ops.toArray(vm, args[0]);
  let acc: Value = args[1] ?? s ?? 0;
  if (typeof acc === 'string') throw err('TypeError', "sum() can't sum strings [use ''.join(seq) instead]");
  let i = 0;
  vm.charge(xs.length >> 1);
  while (i < xs.length && isInt(acc) && (isInt(xs[i]) || typeof xs[i] === 'boolean')) acc = add(vm, acc, typeof xs[i] === 'boolean' ? (xs[i] ? 1 : 0) : (xs[i] as Int)) as Value, i++;
  const num = (v: Value) => v instanceof PyFloat || isInt(v) || typeof v === 'boolean';
  if (i < xs.length && num(acc) && (xs[i] instanceof PyFloat || acc instanceof PyFloat)) {
    // CPython 3.12 sums floats with Neumaier compensation.
    let f: number = acc instanceof PyFloat ? acc.v : toFloat(acc as Int);
    let c = 0;
    for (; i < xs.length && num(xs[i]); i++) {
      const v = xs[i];
      if (typeof v === 'bigint' && (v >= 2n ** 63n || v < -(2n ** 63n))) break;
      if (!(v instanceof PyFloat)) { f += typeof v === 'boolean' ? Number(v) : toFloat(v as Int); continue; }
      const t = f + v.v;
      c += Math.abs(f) >= Math.abs(v.v) ? f - t + v.v : v.v - t + f;
      f = t;
    }
    // Leaving the float loop early (a non-number, or an int wider than 64 bits) discards the compensation there too.
    acc = new PyFloat(i === xs.length && c && Number.isFinite(c) ? f + c : f);
  }
  for (; i < xs.length; i++) acc = ops.binary(vm, Bin.ADD, acc, xs[i]);
  return acc;
}, [0]);
def('sorted', (vm, args, kw) => {
  const [key, rev] = kwargs('sorted', kw, 'key', 'reverse');
  arity('sorted', args, 1, 1);
  const xs = ops.toArray(vm, args[0]);
  const reverse = rev !== undefined && ops.truth(vm, rev);
  if (key !== undefined && key !== null) return vm.call(vm.prelude('_sorted_key'), [new PyList(xs.slice()), key, reverse], null);
  return new PyList(ops.sortBy(vm, xs, xs, reverse));
}, [0]);
def('_sort_by', (vm, args) => new PyList(ops.sortBy(vm, (args[0] as PyList).items, (args[1] as PyList).items, args[2] === true)));
def('_list_assign', (_vm, args) => { (args[0] as PyList).items = (args[1] as PyList).items; return null; });
for (const name of ['any', 'all'] as const) {
  def(name, (vm, args) => {
    arity(name, args, 1, 1);
    if (ops.isLazy(args[0])) return vm.call(vm.prelude(`_${name}`), [args[0]], null);
    for (const x of ops.toArray(vm, args[0])) { vm.charge(1); if (ops.truth(vm, x) === (name === 'any')) return name === 'any'; }
    return name !== 'any';
  });
}
def('iter', (vm, args) => { arity('iter', args, 1, 2); return args.length === 2 ? vm.call(vm.prelude('_iter_sentinel'), args, null) : ops.getIter(vm, args[0]); });
def('next', (vm, args) => {
  arity('next', args, 1, 2);
  const it = args[0];
  if (!(it instanceof PyIter)) return vm.pushNextCall(it, args.slice(1));
  let v = ops.nextNative(vm, it);
  if (v === undefined) v = args[1];
  if (v === undefined) throw err('StopIteration');
  return v;
});
def('repr', (vm, args) => { arity('repr', args, 1, 1); return ops.repr(vm, args[0]); });
def('ascii', (vm, args) => ops.repr(vm, args[0]).replace(/[^\0-\x7f]/gu, (c) => strRepr(c, true).slice(1, -1)));
def('chr', (_vm, args) => { arity('chr', args, 1, 1); const n = intArg(args[0]); if (n < 0 || n > 0x10ffff) throw err('ValueError', 'chr() arg not in range(0x110000)'); return String.fromCodePoint(n); });
def('ord', (_vm, args) => {
  arity('ord', args, 1, 1);
  const s = args[0];
  if (typeof s !== 'string') throw err('TypeError', `ord() expected string of length 1, but ${typeName(s)} found`);
  if (strLen(s) !== 1) throw err('TypeError', `ord() expected a character, but string of length ${strLen(s)} found`);
  return s.codePointAt(0)!;
});
for (const [name, base, prefix] of [['hex', 16, '0x'], ['oct', 8, '0o'], ['bin', 2, '0b']] as const) {
  def(name, (vm, args) => {
    arity(name, args, 1, 1);
    const v = typeof args[0] === 'bigint' ? args[0] : intArg(args[0]);
    vm.charge(bitLength(v) >> 6);
    vm.alloc(bitLength(v));
    return (v < 0 ? '-' : '') + prefix + (v < 0 ? -v : v).toString(base);
  });
}
def('round', (vm, args, kw) => {
  const [kn] = kwargs('round', kw, 'ndigits');
  arity('round', args, 1, 2);
  const v = args[0];
  const n = args[1] ?? kn;
  const none = n === undefined || n === null;
  if (isInt(v) || typeof v === 'boolean') {
    const i = typeof v === 'boolean' ? (v ? 1 : 0) : v;
    if (none || (n as number) >= 0) return i;
    if ((n as number) < -4300) return 0;
    const p = 10n ** BigInt(-(n as number));
    const b = BigInt(i); const a = b < 0n ? -b : b;
    let q = a / p; const r2 = (a % p) * 2n;
    if (r2 > p || (r2 === p && (q & 1n))) q += 1n;
    return norm((b < 0n ? -q : q) * p);
  }
  if (v instanceof PyFloat) {
    if (none) { if (!Number.isFinite(v.v)) floatToInt(v.v); const q = norm(scaled(Math.abs(v.v), 0)); return v.v < 0 && q !== 0 ? -q : q; }
    const d = intArg(n!);
    if (!Number.isFinite(v.v) || d > 323) return v;
    if (d < -308) return new PyFloat(v.v < 0 ? -0 : 0);
    const a = Math.abs(v.v);
    const s = d >= 0 ? Number(fixed(a, d)) : Number(scaled(a, d) * 10n ** BigInt(-d));
    return new PyFloat(v.v < 0 || Object.is(v.v, -0) ? -s : s);
  }
  const r = ops.callSpecial(vm, v, '__round__', ...(none ? [] : [n!]));
  if (r !== undefined) return r;
  throw err('TypeError', `type ${typeName(v)} doesn't define __round__ method`);
});
def('divmod', (vm, args) => { arity('divmod', args, 2, 2); return new PyTuple([ops.binary(vm, Bin.FLOORDIV, args[0], args[1]), ops.binary(vm, Bin.MOD, args[0], args[1])]); });
def('pow', (vm, args, kw) => {
  const [b, e, m] = kwargs('pow', kw, 'base', 'exp', 'mod');
  const a = [args[0] ?? b, args[1] ?? e, args[2] ?? m];
  if (a[2] !== undefined && a[2] !== null) {
    if (!a.every((x) => isInt(x!))) throw err('TypeError', 'pow() 3rd argument not allowed unless all arguments are integers');
    return powInt(vm, a[0] as Int, a[1] as Int, a[2] as Int);
  }
  return ops.binary(vm, Bin.POW, a[0]!, a[1]!);
});
def('hash', (vm, args) => {
  arity('hash', args, 1, 1);
  const k = ops.hashKey(vm, args[0]);
  if (typeof k === 'number' && Number.isInteger(k)) return k === -1 ? -2 : k;
  if (typeof k === 'bigint') { const m = (1n << 61n) - 1n; return norm(k < 0n ? -(-k % m) : k % m); }
  const s = typeof k === 'object' && k !== null ? `o${oidOf(k)}` : `${typeof k}${k}`;
  vm.charge(s.length >> 3);
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
});
def('id', (vm, args) => { const v = args[0]; return v instanceof PyObj ? 0x7f0000000000 + oidOf(v) * 16 : (BUILTINS.get('hash')!.fn(vm, [v], null) as number); });
def('callable', (_vm, args) => callable(args[0]));
def('isinstance', (_vm, args) => { arity('isinstance', args, 2, 2); return classCheck(typeOf(args[0]), args[1], 'isinstance'); });
def('issubclass', (_vm, args) => {
  arity('issubclass', args, 2, 2);
  if (!(args[0] instanceof PyClass)) throw err('TypeError', 'issubclass() arg 1 must be a class');
  return classCheck(args[0], args[1], 'issubclass');
});
function classCheck(c: PyClass, t: Value, fn: string, depth = 0): boolean {
  if (t instanceof PyClass) return isSub(c, t);
  if (t instanceof PyTuple && depth < 20) return t.items.some((x) => classCheck(c, x, fn, depth + 1));
  throw err('TypeError', `${fn}() arg 2 must be a type, a tuple of types, or a union`);
}
const attrName = (v: Value): string => { if (typeof v !== 'string') throw err('TypeError', `attribute name must be string, not '${typeName(v)}'`); return v; };
def('getattr', (vm, args) => {
  arity('getattr', args, 2, 3);
  try { return ops.getAttr(vm, args[0], attrName(args[1])); } catch (e) { if (args.length === 3 && vm.isExc(e, 'AttributeError')) return args[2]; throw e; }
});
def('hasattr', (vm, args) => {
  arity('hasattr', args, 2, 2);
  try { ops.getAttr(vm, args[0], attrName(args[1])); return true; } catch (e) { if (vm.isExc(e, 'AttributeError')) return false; throw e; }
});
def('setattr', (vm, args) => { arity('setattr', args, 3, 3); ops.setAttr(vm, args[0], attrName(args[1]), args[2]); return null; });
def('delattr', (vm, args) => { arity('delattr', args, 2, 2); ops.delAttr(vm, args[0], attrName(args[1])); return null; });
def('vars', (vm, args) => { arity('vars', args, 1, 1); return ops.getAttr(vm, args[0], '__dict__'); });
def('format', (vm, args) => { arity('format', args, 1, 2); return args.length > 1 ? vm.format(args[0], args[1] as string) : ops.str(vm, args[0]); });
def('input', () => { throw err('EOFError', 'EOF when reading a line'); });
def('_property_setter', (_vm, args) => new PyProperty((args[0] as PyProperty).get, args[1]));
def('_property_getter', (_vm, args) => new PyProperty(args[1], (args[0] as PyProperty).set));
def('_set_field', (vm, args) => { vm.alloc(48); (args[0] as PyInstance).attrs.set(args[1] as string, args[2]); return null; });

// ---- methods of object and exceptions ----

const om = (name: string, fn: NonNullable<PyClass['ctor']>) => T.object.ns.m.set(name, def(`object.${name}`, fn));
om('__init__', (_vm, args) => { if (args.length > 1 && !(args[0] instanceof PyException)) throw err('TypeError', 'object.__init__() takes exactly one argument (the instance to initialize)'); return null; });
om('__repr__', (vm, args) => { const o = args[0]; return o instanceof PyInstance ? `<__main__.${o.cls.name} object at 0x${(0x7f0000000000 + oidOf(o) * 16).toString(16)}>` : ops.repr(vm, o); });
/** Operators spelled as method calls on built-in values, e.g. (1).__add__ or some_list.__contains__. */
const operator2 = (types: PyClass[], name: string, fn: (vm: VM, a: Value, b: Value) => Value) => {
  for (const c of types) c.ns.m.set(name, def(`${c.name}.${name}`, (vm, args) => { arity(name, args.slice(1), 1, 1); return fn(vm, args[0], args[1]); }));
};
const NUMS = [T.int, T.float]; const SEQS = [T.str, T.list, T.tuple]; const BOXES = [T.dict, T.set, T.frozenset];
for (const [n, op] of [['add', Bin.ADD], ['mul', Bin.MUL]] as const) operator2([...NUMS, ...SEQS], `__${n}__`, (vm, a, b) => ops.binary(vm, op, a, b));
for (const [n, op] of [['sub', Bin.SUB], ['truediv', Bin.DIV], ['floordiv', Bin.FLOORDIV], ['mod', Bin.MOD], ['pow', Bin.POW]] as const) operator2(NUMS, `__${n}__`, (vm, a, b) => ops.binary(vm, op, a, b));
for (const [n, op] of [['and', Bin.AND], ['or', Bin.OR], ['xor', Bin.XOR]] as const) operator2([T.int, T.set, T.frozenset], `__${n}__`, (vm, a, b) => ops.binary(vm, op, a, b));
for (const [n, op] of [['lt', Cmp.LT], ['le', Cmp.LE], ['gt', Cmp.GT], ['ge', Cmp.GE]] as const) operator2([...NUMS, ...SEQS], `__${n}__`, (vm, a, b) => ops.compare(vm, op, a, b));
operator2([...SEQS, ...BOXES, T.range], '__contains__', (vm, a, b) => ops.contains(vm, a, b));
operator2([...SEQS, T.dict, T.range], '__getitem__', (vm, a, b) => ops.getItem(vm, a, b));
for (const c of [...SEQS, ...BOXES, T.range]) {
  c.ns.m.set('__len__', def(`${c.name}.__len__`, (vm, a) => BUILTINS.get('len')!.fn(vm, [a[0]], null)));
  c.ns.m.set('__iter__', def(`${c.name}.__iter__`, (vm, a) => ops.getIter(vm, a[0])));
}
om('__str__', (vm, args) => ops.repr(vm, args[0]));
om('__eq__', (_vm, args) => (args[0] === args[1] ? true : NOT_IMPLEMENTED));
om('__hash__', (vm, args) => BUILTINS.get('hash')!.fn(vm, args, null));
EXC.BaseException.ns.m.set('__init__', def('BaseException.__init__', (_vm, args) => { (args[0] as PyException).args = args.slice(1); return null; }));
EXC.BaseException.ns.m.set('__str__', def('BaseException.__str__', (vm, args) => ops.excStr(vm, args[0] as PyException)));
EXC.BaseException.ns.m.set('__repr__', def('BaseException.__repr__', (vm, args) => { const e = args[0] as PyException; return `${e.cls.name}(${e.args.map((a) => ops.repr(vm, a)).join(', ')})`; }));
EXC.BaseException.ns.m.set('with_traceback', def('BaseException.with_traceback', (_vm, args) => args[0]));

const HIDDEN = new Set(['NoneType', 'function', 'builtin_function_or_method', 'method', 'generator', 'module', 'ellipsis', 'NotImplementedType', 'cell', 'code', 'defaultdict', 'Counter', 'OrderedDict', 'Pattern', 'Match']);
for (const [name, c] of CLASSES) if (!HIDDEN.has(name) && !name.includes('_')) BUILTIN_NS.set(name, c);
for (const [name, f] of BUILTINS) if (!name.includes('.') && !name.startsWith('_')) BUILTIN_NS.set(name, f);
BUILTIN_NS.set('Ellipsis', ELLIPSIS);
BUILTIN_NS.set('NotImplemented', NOT_IMPLEMENTED);
