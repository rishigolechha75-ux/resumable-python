/** Native parts of the importable modules: math, json, re, collections, sys, operator, typing, copy. */
import { arity, floatToInt, intArg, kwargs } from './builtins.ts';
import { floatRepr } from './format.ts';
import { bitLength, floatPow, type Int, isInt, mul, norm, toFloat } from './numbers.ts';
import { PyDict, PyException, PyFloat, PyInstance, PyList, PyModule, PyNS, PyObj, PyPattern, PySet, PyTuple, type Value } from './objects.ts';
import { Bin, Cmp } from './opcodes.ts';
import * as ops from './ops.ts';
import { program } from './methods.ts';
import { BUILTINS, def, err, T, typeName } from './types.ts';
import { MODULES, type VM } from './vm.ts';

function mod(name: string, items: Record<string, Value> = {}): PyNS {
  const ns = new PyNS();
  for (const [k, v] of Object.entries(items)) ns.m.set(k, v);
  MODULES.set(name, new PyModule(name, ns));
  return ns;
}
const F = (v: number) => new PyFloat(v);
function num(vm: VM, v: Value): number {
  if (v instanceof PyFloat) return v.v;
  if (isInt(v)) return toFloat(v);
  if (typeof v === 'boolean') return v ? 1 : 0;
  const r = ops.callSpecial(vm, v, '__float__');
  if (r instanceof PyFloat) return r.v;
  throw err('TypeError', `must be real number, not ${typeName(v)}`);
}
const int = (v: Value): Int => { if (isInt(v)) return v; if (typeof v === 'boolean') return v ? 1 : 0; throw err('TypeError', `'${typeName(v)}' object cannot be interpreted as an integer`); };

// ---- math ----

const math = mod('math', { pi: F(Math.PI), e: F(Math.E), tau: F(2 * Math.PI), inf: F(Infinity), nan: F(NaN) });
const mf = (name: string, fn: Parameters<typeof def>[1], drain?: number[]) => math.m.set(name, def(`math.${name}`, fn, drain));
/** Wraps a real function with C-style domain and range errors. */
const real = (name: string, f: (x: number) => number) => mf(name, (vm, a) => {
  arity(`math.${name}`, a, 1, 1);
  const x = num(vm, a[0]);
  const r = f(x);
  if (Number.isNaN(r) && !Number.isNaN(x)) throw err('ValueError', 'math domain error');
  if (!Number.isFinite(r) && Number.isFinite(x)) throw name === 'exp' || name === 'cosh' || name === 'sinh' || name === 'expm1' ? err('OverflowError', 'math range error') : err('ValueError', 'math domain error');
  return F(r);
});
for (const n of ['sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'sinh', 'cosh', 'tanh', 'asinh', 'acosh', 'atanh', 'exp', 'expm1', 'log1p', 'sqrt', 'cbrt'] as const) real(n, Math[n]);
real('fabs', Math.abs);
real('degrees', (x) => x * (180 / Math.PI));
real('radians', (x) => x * (Math.PI / 180));
/** ln of an int of any size. */
const ln = (v: Int): number => { if (typeof v === 'number' || bitLength(v) < 1000) return Math.log(Number(v)); const s = bitLength(v) - 60; return Math.log(Number(v >> BigInt(s))) + s * Math.LN2; };
const logOf = (vm: VM, v: Value, f: (x: number) => number, scale: number): number => {
  if (isInt(v) && typeof v === 'bigint' && v > 0n && bitLength(v) >= 1000) return ln(v) / scale;
  const x = num(vm, v);
  if (x <= 0) throw err('ValueError', 'math domain error');
  return f(x);
};
mf('log', (vm, a) => { arity('log', a, 1, 2); const x = logOf(vm, a[0], Math.log, 1); if (a.length < 2) return F(x); const b = logOf(vm, a[1], Math.log, 1); if (b === 0) throw err('ZeroDivisionError', 'float division by zero'); return F(x / b); });
mf('log2', (vm, a) => F(logOf(vm, a[0], Math.log2, Math.LN2)));
mf('log10', (vm, a) => F(logOf(vm, a[0], Math.log10, Math.LN10)));
mf('pow', (vm, a) => { try { return F(floatPow(num(vm, a[0]), num(vm, a[1]))); } catch (e) { if (vm.isExc(e, 'OverflowError')) throw err('OverflowError', 'math range error'); throw err('ValueError', 'math domain error'); } });
mf('atan2', (vm, a) => F(Math.atan2(num(vm, a[0]), num(vm, a[1]))));
mf('fmod', (vm, a) => { const y = num(vm, a[1]); if (y === 0) throw err('ValueError', 'math domain error'); return F(num(vm, a[0]) % y); });
mf('copysign', (vm, a) => { const x = Math.abs(num(vm, a[0])); const y = num(vm, a[1]); return F(y < 0 || Object.is(y, -0) ? -x : x); });
mf('hypot', (vm, a) => F(a.length === 2 ? Math.hypot(num(vm, a[0]), num(vm, a[1])) : Math.sqrt(a.reduce<number>((s, x) => s + num(vm, x) ** 2, 0))));
mf('dist', (vm, a) => { const x = ops.toArray(vm, a[0]); const y = ops.toArray(vm, a[1]); if (x.length !== y.length) throw err('ValueError', 'both points must have the same number of dimensions'); return F(Math.hypot(...x.slice(0, 1000).map((v, i) => num(vm, v) - num(vm, y[i])))); });
for (const [n, f, d] of [['floor', Math.floor, '__floor__'], ['ceil', Math.ceil, '__ceil__'], ['trunc', Math.trunc, '__trunc__']] as const) {
  mf(n, (vm, a) => { arity(`math.${n}`, a, 1, 1); const v = a[0]; if (isInt(v)) return v; if (typeof v === 'boolean') return v ? 1 : 0; return ops.callSpecial(vm, v, d) ?? floatToInt(f(num(vm, v))); });
}
mf('isnan', (vm, a) => Number.isNaN(num(vm, a[0])));
mf('isinf', (vm, a) => Math.abs(num(vm, a[0])) === Infinity);
mf('isfinite', (vm, a) => Number.isFinite(num(vm, a[0])));
mf('isclose', (vm, a, kw) => {
  const [rel, abs] = kwargs('isclose', kw, 'rel_tol', 'abs_tol');
  const x = num(vm, a[0]); const y = num(vm, a[1]);
  if (x === y) return true;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  return Math.abs(x - y) <= Math.max((rel === undefined ? 1e-9 : num(vm, rel)) * Math.max(Math.abs(x), Math.abs(y)), abs === undefined ? 0 : num(vm, abs));
});
function gcd(vm: VM, a: Int, b: Int): Int {
  if (typeof a === 'number' && typeof b === 'number') { a = Math.abs(a); b = Math.abs(b); while (b) [a, b] = [b, a % b]; return a; }
  let x = BigInt(a); let y = BigInt(b);
  if (x < 0n) x = -x;
  if (y < 0n) y = -y;
  while (y) { vm.charge(1 + (bitLength(x) >> 6)); [x, y] = [y, x % y]; }
  return norm(x);
}
mf('gcd', (vm, a) => a.reduce((x: Int, y) => gcd(vm, x, int(y)), 0));
mf('lcm', (vm, a) => a.reduce((x: Int, y) => { const b = int(y); if (x === 0 || b === 0) return 0; const r = mul(vm, norm(BigInt(x) / BigInt(gcd(vm, x, b))), b); return r < 0 ? -r : r; }, 1));
mf('factorial', (vm, a) => {
  const v = a[0];
  if (v instanceof PyFloat) throw err('TypeError', "'float' object cannot be interpreted as an integer");
  const n = intArg(v);
  if (n < 0) throw err('ValueError', 'factorial() not defined for negative values');
  if (n > 80_000) throw err('OverflowError', 'factorial() argument is above the sandbox limit of 80000');
  let r: Int = 1;
  for (let i = 2; i <= n; i++) r = mul(vm, r, i);
  vm.charge(n);
  return r;
});
mf('comb', (vm, a) => {
  const n = intArg(a[0]); let k = intArg(a[1]);
  if (n < 0 || k < 0) throw err('ValueError', `${n < 0 ? 'n' : 'k'} must be a non-negative integer`);
  if (k > n) return 0;
  k = Math.min(k, n - k);
  let r = 1n;
  for (let i = 1; i <= k; i++) { r = (r * BigInt(n - k + i)) / BigInt(i); if ((i & 15) === 0) { const b = bitLength(norm(r)); vm.charge(16 + (b >> 4)); if (b > 1e6) throw err('OverflowError', 'result too large'); } }
  return norm(r);
});
mf('perm', (vm, a) => { const n = intArg(a[0]); const k = a[1] === undefined || a[1] === null ? n : intArg(a[1]); if (n < 0 || k < 0) throw err('ValueError', `${n < 0 ? 'n' : 'k'} must be a non-negative integer`); let r: Int = 1; if (k > n) return 0; for (let i = 0; i < k; i++) { vm.charge(1); r = mul(vm, r, n - i); } return r; });
mf('isqrt', (vm, a) => {
  const v = int(a[0]);
  if (v < 0) throw err('ValueError', 'isqrt() argument must be nonnegative');
  if (typeof v === 'number') { let r = Math.floor(Math.sqrt(v)); while (r * r > v) r--; while ((r + 1) * (r + 1) <= v) r++; return r; }
  let x = 1n << BigInt((bitLength(v) + 1) >> 1);
  for (;;) { vm.charge(1 + (bitLength(v) >> 5)); const y = (x + v / x) >> 1n; if (y >= x) return norm(x); x = y; }
});
mf('prod', (vm, a, kw) => { let r: Value = kwargs('prod', kw, 'start')[0] ?? 1; for (const x of ops.toArray(vm, a[0])) { vm.charge(1); r = ops.binary(vm, Bin.MUL, r, x); } return r; }, [0]);
/** Exact summation with Shewchuk partials, rounded once at the end. */
mf('fsum', (vm, a) => {
  const parts: number[] = [];
  for (const v of ops.toArray(vm, a[0])) {
    let x = num(vm, v);
    let n = 0;
    vm.charge(1 + parts.length);
    for (let y of parts) { if (Math.abs(x) < Math.abs(y)) [x, y] = [y, x]; const hi = x + y; const lo = y - (hi - x); if (lo) parts[n++] = lo; x = hi; }
    parts.length = n;
    parts.push(x);
  }
  let hi = parts.pop() ?? 0; let lo = 0;
  while (parts.length) { const x = hi; const y = parts.pop()!; hi = x + y; lo = y - (hi - x); if (lo) break; }
  if (parts.length && lo < 0 === parts[parts.length - 1] < 0) { const y = lo * 2; const x = hi + y; if (y === x - hi) hi = x; }
  return F(hi);
}, [0]);
mf('modf', (vm, a) => { const x = num(vm, a[0]); return new PyTuple([F(Number.isFinite(x) ? x % 1 : 0), F(Math.trunc(x))]); });
mf('frexp', (vm, a) => { const x = num(vm, a[0]); if (!x || !Number.isFinite(x)) return new PyTuple([F(x), 0]); let e = Math.max(-1023, Math.floor(Math.log2(Math.abs(x))) + 1); let m = x * 2 ** -e; while (Math.abs(m) < 0.5) { m *= 2; e--; } while (Math.abs(m) >= 1) { m /= 2; e++; } return new PyTuple([F(m), e]); });
mf('ldexp', (vm, a) => F(num(vm, a[0]) * 2 ** intArg(a[1])));

// ---- json ----

const JSON_ESC: Record<string, string> = { '"': '\\"', '\\': '\\\\', '\n': '\\n', '\r': '\\r', '\t': '\\t', '\f': '\\f', '\b': '\\b' };
const jstr = (s: string, ascii: boolean) => '"' + s.replace(ascii ? /["\\\x00-\x1f]|[^\x00-\x7e]/g : /["\\\x00-\x1f]/g, (c) => JSON_ESC[c] ?? '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')) + '"';
const json = mod('json');
json.m.set('dumps', def('json.dumps', (vm, a, kw) => {
  const [indent, sortKeys, dflt, ascii, seps] = kwargs('dumps', kw, 'indent', 'sort_keys', 'default', 'ensure_ascii', 'separators', 'allow_nan');
  const ind = indent === undefined || indent === null ? null : typeof indent === 'string' ? indent : ' '.repeat(Math.min(100, Math.max(0, intArg(indent))));
  const [itemSep, keySep] = seps instanceof PyTuple || seps instanceof PyList ? (seps.items as string[]) : [ind === null ? ', ' : ',', ': '];
  const isAscii = ascii !== false;
  const scalar = (v: Value): string | null => {
    if (v === null) return 'null';
    if (typeof v === 'boolean') return String(v);
    if (isInt(v)) return ops.repr(vm, v);
    if (v instanceof PyFloat) return Number.isNaN(v.v) ? 'NaN' : v.v === Infinity ? 'Infinity' : v.v === -Infinity ? '-Infinity' : floatRepr(v.v);
    return null;
  };
  const path: Value[] = [];
  const enc = (v: Value, nl: string): string => {
    vm.charge(1);
    if (typeof v === 'string') { vm.alloc(v.length); vm.charge(v.length >> 4); return jstr(v, isAscii); }
    const s = scalar(v);
    if (s !== null) return s;
    if (path.includes(v)) throw err('ValueError', 'Circular reference detected');
    if (path.length > 200) throw err('RecursionError', 'maximum recursion depth exceeded while encoding a JSON object');
    const inner = ind === null ? '' : nl + ind;
    const wrap = (l: string, r: string, xs: string[]) => { const o = xs.length ? l + inner + xs.join(itemSep + inner) + (ind === null ? '' : nl) + r : l + r; vm.alloc(xs.length * (itemSep.length + inner.length + 2)); return o; };
    path.push(v);
    let out: string;
    if (v instanceof PyList || v instanceof PyTuple) out = wrap('[', ']', v.items.map((x) => enc(x, inner)));
    else if (v instanceof PyDict) {
      let order = v.t.keys.map((_, i) => i).filter((i) => v.t.keys[i] !== undefined);
      if (sortKeys !== undefined && ops.truth(vm, sortKeys)) order = ops.sortBy(vm, order, order.map((i) => v.t.keys[i]!), false);
      out = wrap('{', '}', order.map((i) => {
        const k = v.t.keys[i]!;
        const ks = typeof k === 'string' ? k : scalar(k);
        if (ks === null) throw err('TypeError', `keys must be str, int, float, bool or None, not ${typeName(k)}`);
        return jstr(ks, isAscii) + keySep + enc(v.t.vals[i], inner);
      }));
    } else if (dflt !== undefined && dflt !== null) out = enc(vm.callSync(dflt, [v]), nl);
    else throw err('TypeError', `Object of type ${typeName(v)} is not JSON serializable`);
    path.pop();
    return out;
  };
  return enc(a[0], ind === null ? '' : '\n');
}));
json.m.set('loads', def('json.loads', (vm, a) => {
  const s = a[0];
  if (typeof s !== 'string') throw err('TypeError', `the JSON object must be str, bytes or bytearray, not ${typeName(s)}`);
  let i = 0;
  vm.charge(s.length >> 2);
  const fail = (msg: string, at: number): never => {
    const line = s.slice(0, at).split('\n').length;
    throw new_JSONError(`${msg}: line ${line} column ${at - s.lastIndexOf('\n', at - 1)} (char ${at})`);
  };
  const ws = () => { while (i < s.length && ' \t\n\r'.includes(s[i])) i++; };
  const string = (): string => {
    const start = i++;
    let out = '';
    for (;;) {
      const j = i;
      while (i < s.length && s[i] !== '"' && s[i] !== '\\' && s[i] >= ' ') i++;
      out += s.slice(j, i);
      if (i >= s.length) fail('Unterminated string starting at', start);
      if (s[i] === '"') { i++; vm.alloc(out.length); return out; }
      if (s[i] !== '\\') fail('Invalid control character at', i);
      const c = s[i + 1];
      const simple = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' }[c];
      if (simple !== undefined) { out += simple; i += 2; }
      else if (c === 'u') { const h = s.slice(i + 2, i + 6); if (!/^[0-9a-fA-F]{4}$/.test(h)) fail('Invalid \\uXXXX escape', i + 1); out += String.fromCharCode(parseInt(h, 16)); i += 6; }
      else fail('Invalid \\escape', i);
    }
  };
  const value = (depth: number): Value => {
    if (depth > 200) throw err('RecursionError', 'maximum recursion depth exceeded while decoding a JSON document');
    vm.charge(1);
    const c = s[i];
    if (c === '"') return string();
    if (c === '[') {
      const out: Value[] = [];
      i++; ws();
      if (s[i] === ']') { i++; return new PyList(out); }
      for (;;) {
        ws(); vm.alloc(24); out.push(value(depth + 1)); ws();
        if (s[i] === ']') { i++; return new PyList(out); }
        if (s[i] !== ',') fail("Expecting ',' delimiter", i);
        i++;
      }
    }
    if (c === '{') {
      const d = new PyDict();
      i++; ws();
      if (s[i] === '}') { i++; return d; }
      for (;;) {
        ws();
        if (s[i] !== '"') fail('Expecting property name enclosed in double quotes', i);
        const k = string();
        ws();
        if (s[i] !== ':') fail("Expecting ':' delimiter", i);
        i++; ws();
        ops.setItem(vm, d, k, value(depth + 1));
        ws();
        if (s[i] === '}') { i++; return d; }
        if (s[i] !== ',') fail("Expecting ',' delimiter", i);
        i++;
      }
    }
    for (const [w, v] of [['true', true], ['false', false], ['null', null]] as const) if (s.startsWith(w, i)) { i += w.length; return v; }
    for (const [w, v] of [['NaN', NaN], ['Infinity', Infinity], ['-Infinity', -Infinity]] as const) if (s.startsWith(w, i)) { i += w.length; return F(v); }
    const m = /^-?(?:0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(s.slice(i, i + 5000));
    if (!m) return fail('Expecting value', i);
    i += m[0].length;
    return m[1] || m[2] ? F(Number(m[0])) : norm(BigInt(m[0]));
  };
  ws();
  const v = value(0);
  ws();
  if (i < s.length) fail('Extra data', i);
  return v;
}));
/** json.JSONDecodeError is defined in the prelude as a ValueError subclass; look it up lazily. */
function new_JSONError(msg: string) {
  const e = err('ValueError', msg);
  const c = MODULES.get('json')!.ns.m.get('JSONDecodeError');
  if (c) e.exc = new PyException(c as PyException['cls'], [msg]);
  return e;
}

// ---- re ----

const re = mod('re', { I: 2, IGNORECASE: 2, M: 8, MULTILINE: 8, S: 16, DOTALL: 16, X: 64, VERBOSE: 64, A: 256, ASCII: 256, U: 32, UNICODE: 32, Pattern: T.pattern, Match: T.match });
const pattern = (p: Value, flags: Value = 0): PyPattern => {
  if (p instanceof PyPattern) return p;
  if (typeof p !== 'string') throw err('TypeError', 'first argument must be string or compiled pattern');
  const o = new PyPattern(p, intArg(flags));
  program(o);
  return o;
};
re.m.set('compile', def('re.compile', (vm, a, kw) => { vm.alloc(200); vm.charge(20); return pattern(a[0], a[1] ?? kwargs('compile', kw, 'flags')[0] ?? 0); }));
re.m.set('escape', def('re.escape', (_vm, a) => (a[0] as string).replace(/[-.\\+*?[\]^$(){}|#&~ \t\n\r\v\f]/g, '\\$&')));
/** Module-level functions compile the pattern and call the method; `pos` is where flags are passed positionally. */
for (const [name, pos] of [['match', 2], ['search', 2], ['fullmatch', 2], ['findall', 2], ['finditer', 2], ['split', 3], ['sub', 4], ['subn', 4]] as const) {
  re.m.set(name, def(`re.${name}`, (vm, a, kw) => {
    vm.charge(20);
    const flags = a[pos] ?? kw?.get('flags') ?? 0;
    const rest = kw ? new Map([...kw].filter(([k]) => k !== 'flags')) : null;
    return BUILTINS.get(`Pattern.${name}`)!.fn(vm, [pattern(a[0], flags), ...a.slice(1, pos)], rest?.size ? rest : null);
  }));
}

// ---- small modules ----

mod('collections', { defaultdict: T.defaultdict, Counter: T.Counter, OrderedDict: T.OrderedDict });
mod('sys', { maxsize: norm(2n ** 63n - 1n), version: '3.12.0 (resumable-python)', setrecursionlimit: def('sys.setrecursionlimit', () => null), getrecursionlimit: def('sys.getrecursionlimit', (vm) => vm.limits.maxRecursion) });
const operator = mod('operator');
for (const [name, op] of [['add', Bin.ADD], ['sub', Bin.SUB], ['mul', Bin.MUL], ['truediv', Bin.DIV], ['floordiv', Bin.FLOORDIV], ['mod', Bin.MOD], ['pow', Bin.POW], ['and_', Bin.AND], ['or_', Bin.OR], ['xor', Bin.XOR], ['lshift', Bin.SHL], ['rshift', Bin.SHR]] as const) {
  operator.m.set(name, def(`operator.${name}`, (vm, a) => { arity(name, a, 2, 2); return ops.binary(vm, op, a[0], a[1]); }));
}
for (const [name, op] of [['lt', Cmp.LT], ['le', Cmp.LE], ['eq', Cmp.EQ], ['ne', Cmp.NE], ['gt', Cmp.GT], ['ge', Cmp.GE]] as const) {
  operator.m.set(name, def(`operator.${name}`, (vm, a) => { arity(name, a, 2, 2); return ops.compare(vm, op, a[0], a[1]); }));
}
operator.m.set('neg', def('operator.neg', (vm, a) => vm.unary(1, a[0])));
operator.m.set('not_', def('operator.not_', (vm, a) => !ops.truth(vm, a[0])));
operator.m.set('contains', def('operator.contains', (vm, a) => ops.contains(vm, a[0], a[1])));
operator.m.set('getitem', def('operator.getitem', (vm, a) => ops.getItem(vm, a[0], a[1])));
operator.m.set('concat', def('operator.concat', (vm, a) => ops.binary(vm, Bin.ADD, a[0], a[1])));

const typing: Record<string, Value> = {};
for (const n of ['Any', 'List', 'Dict', 'Set', 'FrozenSet', 'Tuple', 'Optional', 'Union', 'Callable', 'Iterable', 'Iterator', 'Sequence', 'Mapping', 'Generator', 'Type', 'Deque', 'DefaultDict', 'Literal', 'Final', 'ClassVar', 'Hashable', 'Collection', 'NoReturn']) typing[n] = T.object;
mod('typing', typing);
mod('string', {
  ascii_lowercase: 'abcdefghijklmnopqrstuvwxyz', ascii_uppercase: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', ascii_letters: 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ',
  digits: '0123456789', hexdigits: '0123456789abcdefABCDEF', octdigits: '01234567', punctuation: '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~', whitespace: ' \t\n\r\v\f',
});

function copyValue(vm: VM, v: Value, deep: boolean, memo: Map<PyObj, PyObj>, depth: number): Value {
  if (typeof v !== 'object' || v === null) return v;
  if (depth > 200) throw err('RecursionError', 'maximum recursion depth exceeded');
  const seen = memo.get(v);
  if (seen) return seen;
  vm.charge(1);
  const go = (x: Value) => (deep ? copyValue(vm, x, true, memo, depth + 1) : x);
  if (v instanceof PyList) { const o = new PyList([]); memo.set(v, o); vm.alloc(56 + v.items.length * 8); vm.charge(v.items.length >> 3); o.items = v.items.map(go); return o; }
  if (v instanceof PyTuple) { if (!deep) return v; const items = v.items.map(go); return items.every((x, i) => x === v.items[i]) ? v : new PyTuple(items); }
  if (v instanceof PyDict) {
    const o = new PyDict(); o.kind = v.kind; o.factory = v.factory; memo.set(v, o);
    vm.alloc(120 + v.t.size * 40);
    v.t.keys.forEach((k, i) => { if (k !== undefined) { const kk = go(k); o.t.set(ops.hashKey(vm, kk), kk, go(v.t.vals[i])); } });
    return o;
  }
  if (v instanceof PySet) { vm.alloc(120 + v.t.size * 24); if (!deep) return new PySet(v.t.copy(), v.frozen); return new PySet(ops.tableOf(vm, v.t.liveKeys().map(go)), v.frozen); }
  if (v instanceof PyException) return v;
  if (v instanceof PyInstance) {
    const f = ops.callSpecial(vm, v, deep ? '__deepcopy__' : '__copy__', ...(deep ? [new PyDict()] : []));
    if (f !== undefined) return f;
    const o = new PyInstance(v.cls); memo.set(v, o);
    vm.alloc(96 + v.attrs.size * 48);
    for (const [k, x] of v.attrs) o.attrs.set(k, go(x));
    return o;
  }
  return v;
}
mod('copy', {
  copy: def('copy.copy', (vm, a) => copyValue(vm, a[0], false, new Map(), 0)),
  deepcopy: def('copy.deepcopy', (vm, a) => copyValue(vm, a[0], true, new Map(), 0)),
});
for (const name of ['itertools', 'functools', 'heapq', 'bisect', 'dataclasses', 'contextlib', 'statistics', 'abc', '__future__', 'enum']) mod(name);
