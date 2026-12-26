/** Methods of the built-in types. */
import { arity, countInto, intArg, kwargs, updateDict } from './builtins.ts';
import { hasAstral, pad, strLen, strRepr } from './format.ts';
import { arith, bitLength, isInt, norm } from './numbers.ts';
import {
  type Key, PyClass, PyDict, PyDictView, PyError, PyException, PyFloat, type PyGenerator, PyList, PyMatch, type PyPattern, PySet, PyTuple, Ret, Table, type Value,
} from './objects.ts';
import { Bin, Cmp } from './opcodes.ts';
import * as ops from './ops.ts';
import { type Program, programOf, RegexError, search } from './regex.ts';
import { def, err, method, T, typeName } from './types.ts';
import { PUSHED, type VM } from './vm.ts';

const m = method;
const S = (v: Value) => v as string;
const strArg = (v: Value, what: string): string => { if (typeof v !== 'string') throw err('TypeError', `${what}, not ${typeName(v)}`); return v; };

// ---- str ----

/** Registers a string method whose cost is proportional to the receiver. */
function sm(name: string, fn: (vm: VM, s: string, args: Value[], kw: Map<string, Value> | null) => Value, min = 0, max = min, drain: number[] = []) {
  m(T.str, name, (vm, args, kw) => {
    const s = args[0];
    if (typeof s !== 'string') throw err('TypeError', `descriptor '${name}' for 'str' objects doesn't apply to a '${typeName(s)}' object`);
    vm.charge(s.length >> 5);
    const rest = args.slice(1);
    arity(name, rest, min, max);
    return fn(vm, s, rest, kw);
  }, drain);
}
const made = (vm: VM, s: string) => { vm.alloc(24 + s.length); return s; };

/** Title case of one character: like upper case, except that expansions such as ß keep only their first letter capital. */
const titleChar = (c: string) => { const u = c.toUpperCase(); return u.length > c.length ? u[0] + u.slice(1).toLowerCase() : u; };
sm('upper', (vm, s) => made(vm, s.toUpperCase()));
sm('lower', (vm, s) => made(vm, s.toLowerCase()));
sm('casefold', (vm, s) => made(vm, s.toLowerCase().replace(/ß/g, 'ss')));
sm('capitalize', (vm, s) => { const c = Array.from(s.slice(0, 2))[0] ?? ''; return made(vm, titleChar(c) + s.slice(c.length).toLowerCase()); });
sm('title', (vm, s) => made(vm, s.replace(/\p{L}+/gu, (w) => { const c = Array.from(w)[0]; return titleChar(c) + w.slice(c.length).toLowerCase(); })));
sm('swapcase', (vm, s) => made(vm, s.replace(/\p{L}/gu, (c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase()))));

const WS = /\s|[\x1c-\x1f]/;
function strip(s: string, chars: Value | undefined, l: boolean, r: boolean): string {
  const set = chars === undefined || chars === null ? null : new Set(strArg(chars, 'strip arg must be None or str'));
  const hit = (c: string) => (set ? set.has(c) : WS.test(c));
  let a = 0; let b = s.length;
  if (l) while (a < b && hit(s[a])) a++;
  if (r) while (b > a && hit(s[b - 1])) b--;
  return s.slice(a, b);
}
sm('strip', (_vm, s, a) => strip(s, a[0], true, true), 0, 1);
sm('lstrip', (_vm, s, a) => strip(s, a[0], true, false), 0, 1);
sm('rstrip', (_vm, s, a) => strip(s, a[0], false, true), 0, 1);

function split(vm: VM, s: string, a: Value[], kw: Map<string, Value> | null, right: boolean): Value {
  const [ks, km] = kwargs(right ? 'rsplit' : 'split', kw, 'sep', 'maxsplit');
  const sep = a[0] ?? ks ?? null;
  let max = intArg(a[1] ?? km ?? -1);
  if (max < 0) max = Infinity;
  let out: string[];
  if (sep === null) {
    out = [];
    const ws = (i: number) => WS.test(s[i]);
    if (!right) {
      let i = 0;
      for (;;) {
        while (i < s.length && ws(i)) i++;
        if (i >= s.length) break;
        if (out.length >= max) { out.push(strip(s.slice(i), null, false, true)); break; }
        let j = i;
        while (j < s.length && !ws(j)) j++;
        out.push(s.slice(i, j));
        i = j;
      }
    } else {
      let i = s.length;
      for (;;) {
        while (i > 0 && ws(i - 1)) i--;
        if (i <= 0) break;
        if (out.length >= max) { out.push(strip(s.slice(0, i), null, true, false)); break; }
        let j = i;
        while (j > 0 && !ws(j - 1)) j--;
        out.push(s.slice(j, i));
        i = j;
      }
      out.reverse();
    }
  } else {
    const q = strArg(sep, 'must be str or None');
    if (!q) throw err('ValueError', 'empty separator');
    out = s.split(q);
    if (out.length - 1 > max) out = right ? [out.slice(0, out.length - max).join(q), ...out.slice(out.length - max)] : [...out.slice(0, max), out.slice(max).join(q)];
  }
  vm.charge(s.length >> 3);
  vm.alloc(56 + out.length * 32 + s.length);
  return new PyList(out);
}
sm('split', (vm, s, a, kw) => split(vm, s, a, kw, false), 0, 2);
sm('rsplit', (vm, s, a, kw) => split(vm, s, a, kw, true), 0, 2);
sm('splitlines', (vm, s, a, kw) => {
  const keep = ops.truth(vm, a[0] ?? kwargs('splitlines', kw, 'keepends')[0] ?? false);
  const out = s.match(/[^\n\r\v\f\x1c-\x1e\x85\u2028\u2029]*(?:\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029])|[^\n\r\v\f\x1c-\x1e\x85\u2028\u2029]+$/g) ?? [];
  vm.alloc(s.length + out.length * 32);
  return new PyList(keep ? out : out.map((x) => x.replace(/(\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029])$/, '')));
}, 0, 1);
sm('join', (vm, s, a) => {
  if (!ops.isIterable(a[0])) throw err('TypeError', 'can only join an iterable');
  const xs = ops.toArray(vm, a[0]);
  let n = 0;
  for (let i = 0; i < xs.length; i++) {
    const x = xs[i];
    if (typeof x !== 'string') throw err('TypeError', `sequence item ${i}: expected str instance, ${typeName(x)} found`);
    n += x.length + s.length;
  }
  vm.charge((xs.length >> 1) + (n >> 5));
  vm.alloc(24 + n);
  return xs.join(s);
}, 1, 1, [1]);
sm('replace', (vm, s, a) => {
  const x = strArg(a[0], 'replace() argument 1 must be str'); const y = strArg(a[1], 'replace() argument 2 must be str');
  const max = a[2] === undefined ? -1 : intArg(a[2]);
  const parts = x ? s.split(x) : ['', ...Array.from(s), ''];
  const n = max < 0 ? parts.length - 1 : Math.min(max, parts.length - 1);
  vm.charge(s.length >> 3);
  vm.alloc(24 + s.length + n * y.length);
  vm.charge((n * y.length) >> 5);
  return parts.slice(0, n + 1).join(y) + (n + 1 < parts.length ? x + parts.slice(n + 1).join(x) : '');
}, 2, 3);
for (const [name, start] of [['startswith', true], ['endswith', false]] as const) {
  sm(name, (_vm, s, a) => {
    const xs = a[0] instanceof PyTuple ? a[0].items : [a[0]];
    const t = a.length > 1 ? bounds(s, a[1], a[2])[2] : s;
    return xs.some((x) => { const y = strArg(x, `${name} first arg must be str or a tuple of str`); return start ? t.startsWith(y) : t.endsWith(y); });
  }, 1, 3);
}
/** Applies optional start/end arguments, returning code-point offsets and the substring. */
function bounds(s: string, a?: Value, b?: Value): [number, number, string] {
  const cs = hasAstral(s) ? Array.from(s) : null;
  const n = cs ? cs.length : s.length;
  const fix = (v: Value | undefined, d: number) => { if (v === undefined || v === null) return d; const i = intArg(v); return i < 0 ? Math.max(0, i + n) : i; };
  const lo = fix(a, 0); const hi = Math.min(n, fix(b, n));
  if (lo > hi) return [lo, hi, '\0'.repeat(0)];
  return [lo, hi, cs ? cs.slice(lo, hi).join('') : lo === 0 && hi === n ? s : s.slice(lo, hi)];
}
function find(s: string, a: Value[], last: boolean, name: string): number {
  const x = strArg(a[0], `${name}() argument 1 must be str`);
  const [lo, hi, t] = bounds(s, a[1], a[2]);
  if (lo > hi) return -1;
  const i = last ? t.lastIndexOf(x) : t.indexOf(x);
  return i < 0 ? -1 : lo + (hasAstral(t) ? strLen(t.slice(0, i)) : i);
}
sm('find', (_vm, s, a) => find(s, a, false, 'find'), 1, 3);
sm('rfind', (_vm, s, a) => find(s, a, true, 'rfind'), 1, 3);
sm('index', (_vm, s, a) => { const i = find(s, a, false, 'index'); if (i < 0) throw err('ValueError', 'substring not found'); return i; }, 1, 3);
sm('rindex', (_vm, s, a) => { const i = find(s, a, true, 'rindex'); if (i < 0) throw err('ValueError', 'substring not found'); return i; }, 1, 3);
sm('count', (vm, s, a) => {
  const x = strArg(a[0], 'must be str');
  const [lo, hi, t] = bounds(s, a[1], a[2]);
  if (lo > hi) return 0;
  vm.charge(t.length >> 3);
  return x ? t.split(x).length - 1 : strLen(t) + 1;
}, 1, 3);
const every = (name: string, re: RegExp) => sm(name, (_vm, s) => re.test(s));
every('isdigit', /^[\p{Nd}²³¹⁰-⁹₀-₉]+$/u);
every('isdecimal', /^\p{Nd}+$/u);
every('isnumeric', /^\p{N}+$/u);
every('isalpha', /^\p{L}+$/u);
every('isalnum', /^[\p{L}\p{N}]+$/u);
every('isspace', /^[\s\x1c-\x1f]+$/);
every('isascii', /^[\0-\x7f]*$/);
every('isidentifier', /^[\p{L}\p{Nl}_][\p{L}\p{Nl}\p{Mn}\p{Mc}\p{Nd}\p{Pc}]*$/u);
sm('isupper', (_vm, s) => /\p{Lu}/u.test(s) && !/[\p{Ll}\p{Lt}]/u.test(s));
sm('islower', (_vm, s) => /\p{Ll}/u.test(s) && !/[\p{Lu}\p{Lt}]/u.test(s));
sm('istitle', (_vm, s) => /\p{Lu}/u.test(s) && !/\p{L}\p{Lu}|(?:^|\P{L})\p{Ll}/u.test(s));
sm('isprintable', (_vm, s) => strRepr(s).slice(1, -1).replace(/\\(['"\\])/g, '$1') === s || /^[ -~]*$/.test(s));
for (const [name, align] of [['ljust', '<'], ['rjust', '>'], ['center', '^']] as const) {
  sm(name, (vm, s, a) => {
    const w = intArg(a[0]);
    const fill = a[1] === undefined ? ' ' : strArg(a[1], 'The fill character must be a unicode character');
    if (strLen(fill) !== 1) throw err('TypeError', 'The fill character must be exactly one character long');
    vm.alloc(Math.max(0, w) + 24);
    vm.charge(Math.max(0, w) >> 5);
    if (align !== '^') return pad(s, w, align, fill);
    const n = w - strLen(s);
    if (n <= 0) return s;
    const left = (n >> 1) + (n & w & 1); // CPython puts the odd space on the left when the width is odd
    return fill.repeat(left) + s + fill.repeat(n - left);
  }, 1, 2);
}
sm('zfill', (vm, s, a) => { const w = intArg(a[0]); vm.alloc(Math.max(0, w)); const sign = /^[+-]/.test(s) ? s[0] : ''; return sign + pad(s.slice(sign.length), w - sign.length, '>', '0'); }, 1);
sm('partition', (_vm, s, a) => { const x = strArg(a[0], 'must be str'); if (!x) throw err('ValueError', 'empty separator'); const i = s.indexOf(x); return new PyTuple(i < 0 ? [s, '', ''] : [s.slice(0, i), x, s.slice(i + x.length)]); }, 1);
sm('rpartition', (_vm, s, a) => { const x = strArg(a[0], 'must be str'); if (!x) throw err('ValueError', 'empty separator'); const i = s.lastIndexOf(x); return new PyTuple(i < 0 ? ['', '', s] : [s.slice(0, i), x, s.slice(i + x.length)]); }, 1);
sm('removeprefix', (_vm, s, a) => (s.startsWith(S(a[0])) ? s.slice(S(a[0]).length) : s), 1);
sm('removesuffix', (_vm, s, a) => (a[0] !== '' && s.endsWith(S(a[0])) ? s.slice(0, s.length - S(a[0]).length) : s), 1);
sm('expandtabs', (vm, s, a) => {
  const n = intArg(a[0] ?? 8);
  if (n > 10_000) throw err('OverflowError', 'result too long');
  let col = 0; let out = '';
  for (const c of s) {
    if (c === '\t') { const k = n > 0 ? n - (col % n) : 0; vm.alloc(k); out += ' '.repeat(k); col += k; } else { out += c; col = c === '\n' || c === '\r' ? 0 : col + 1; }
  }
  return out;
}, 0, 1);
sm('translate', (vm, s, a) => {
  vm.charge(s.length);
  let out = '';
  for (const c of s) {
    let r: Value;
    try { r = ops.getItem(vm, a[0], c.codePointAt(0)!); } catch (e) { if (!vm.isExc(e, 'LookupError')) throw e; r = c; }
    if (r !== null) { const t = typeof r === 'number' ? String.fromCodePoint(r) : S(r); vm.alloc(t.length); out += t; }
  }
  return out;
}, 1);
m(T.str, 'maketrans', (vm, args) => {
  const a = typeof args[0] === 'string' && args.length > 1 && args.length === 4 ? args.slice(1) : args;
  const d = new PyDict();
  if (a.length === 1) {
    if (!(a[0] instanceof PyDict)) throw err('TypeError', 'if you give only one argument to maketrans it must be a dict');
    a[0].t.keys.forEach((k, i) => { if (k !== undefined) ops.setItem(vm, d, typeof k === 'string' ? k.codePointAt(0)! : k, (a[0] as PyDict).t.vals[i]); });
    return d;
  }
  const x = Array.from(S(a[0])); const y = Array.from(S(a[1]));
  if (x.length !== y.length) throw err('ValueError', 'the first two maketrans arguments must have equal length');
  x.forEach((c, i) => ops.setItem(vm, d, c.codePointAt(0)!, y[i].codePointAt(0)!));
  if (a[2]) for (const c of S(a[2])) ops.setItem(vm, d, c.codePointAt(0)!, null);
  return d;
});

function strFormat(vm: VM, s: string, args: Value[], get: (k: string) => Value, auto: { n: number }, depth = 0): string {
  if (depth > 2) throw err('ValueError', 'Max string recursion exceeded');
  let out = '';
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === '{' && s[i + 1] === '{') { out += '{'; i += 2; continue; }
    if (c === '}') { if (s[i + 1] !== '}') throw err('ValueError', "Single '}' encountered in format string"); out += '}'; i += 2; continue; }
    if (c !== '{') { const j = s.slice(i).search(/[{}]/); const e = j < 0 ? s.length : i + j; out += s.slice(i, e); i = e; continue; }
    let j = i + 1; let n = 1;
    for (; j < s.length && n; j++) { if (s[j] === '{') n++; else if (s[j] === '}') n--; }
    if (n) throw err('ValueError', i + 1 >= s.length ? "Single '{' encountered in format string" : "expected '}' before end of string");
    const f = /^([^!:.[]*)((?:\.[^.[!:]+|\[[^\]]+\])*)(?:!([rsa]))?(?::([^]*))?$/.exec(s.slice(i + 1, j - 1));
    if (!f) throw err('ValueError', 'invalid replacement field in format string');
    i = j;
    let v: Value;
    if (f[1] === '') { if (auto.n < 0) throw err('ValueError', 'cannot switch from manual field specification to automatic field numbering'); v = pickArg(args, auto.n++); }
    else if (/^\d+$/.test(f[1])) { if (auto.n > 0) throw err('ValueError', 'cannot switch from automatic field numbering to manual field specification'); auto.n = -1; v = pickArg(args, Number(f[1])); }
    else v = get(f[1]);
    for (const p of f[2].match(/\.[^.[]+|\[[^\]]+\]/g) ?? []) v = p[0] === '.' ? ops.getAttr(vm, v, p.slice(1)) : ops.getItem(vm, v, /^\d+$/.test(p.slice(1, -1)) ? Number(p.slice(1, -1)) : p.slice(1, -1));
    if (f[3]) v = f[3] === 's' ? ops.str(vm, v) : ops.repr(vm, v);
    const piece = vm.format(v, f[4] ? strFormat(vm, f[4], args, get, auto, depth + 1) : '');
    vm.alloc(piece.length);
    vm.charge(1);
    out += piece;
  }
  return out;
}
function pickArg(args: Value[], i: number): Value { if (i >= args.length) throw err('IndexError', `Replacement index ${i} out of range for positional args tuple`); return args[i]; }
sm('format', (vm, s, a, kw) => strFormat(vm, s, a, (k) => { const v = kw?.get(k); if (v === undefined) throw err('KeyError', k); return v; }, { n: 0 }), 0, Infinity);
sm('format_map', (vm, s, a) => strFormat(vm, s, [], (k) => ops.getItem(vm, a[0], k), { n: 0 }), 1);

// ---- list ----

/** Registers a method, checking the receiver type so `list.append("x", 1)` is an error rather than corruption. */
function tm<O>(c: PyClass, k: new (...a: never[]) => O, name: string, fn: (vm: VM, self: O, args: Value[], kw: Map<string, Value> | null) => Value, min = 0, max = min, drain: number[] = []) {
  m(c, name, (vm, args, kw) => {
    const self = args[0];
    if (!(self instanceof k)) throw err('TypeError', `descriptor '${name}' for '${c.name}' objects doesn't apply to a '${typeName(self ?? null)}' object`);
    const rest = args.slice(1);
    arity(name, rest, min, max);
    return fn(vm, self, rest, kw);
  }, drain);
}
const lm = (name: string, fn: Parameters<typeof tm<PyList>>[3], min = 0, max = min, drain: number[] = []) => tm(T.list, PyList, name, fn, min, max, drain);
T.list.ns.m.set('append', def('list.append', (vm, args) => {
  if (args.length !== 2) throw err('TypeError', `list.append() takes exactly one argument (${args.length - 1} given)`);
  if (!(args[0] instanceof PyList)) throw err('TypeError', `descriptor 'append' for 'list' objects doesn't apply to a '${typeName(args[0])}' object`);
  vm.alloc(8);
  args[0].items.push(args[1]);
  return null;
}));
lm('extend', (vm, l, a) => { ops.extend(vm, l, a[0]); return null; }, 1, 1, [1]);
lm('insert', (vm, l, a) => { vm.alloc(8); vm.charge(l.items.length >> 5); l.items.splice(intArg(a[0]), 0, a[1]); return null; }, 2);
lm('pop', (vm, l, a) => {
  const n = l.items.length;
  if (!n) throw err('IndexError', 'pop from empty list');
  if (!a.length) return l.items.pop()!;
  let i = intArg(a[0]);
  if (i < 0) i += n;
  if (i < 0 || i >= n) throw err('IndexError', 'pop index out of range');
  vm.charge((n - i) >> 5);
  return l.items.splice(i, 1)[0];
}, 0, 1);
function indexOf(vm: VM, xs: Value[], v: Value, lo = 0, hi = xs.length): number {
  for (let i = lo; i < Math.min(hi, xs.length); i++) { vm.charge(1); if (xs[i] === v || ops.eq(vm, xs[i], v)) return i; }
  return -1;
}
const count = (vm: VM, xs: Value[], v: Value) => { let n = 0; for (const x of xs) { vm.charge(1); if (x === v || ops.eq(vm, x, v)) n++; } return n; };
const at = (v: Value | undefined, n: number, d: number) => { if (v === undefined) return d; const i = intArg(v); return i < 0 ? Math.max(0, i + n) : i; };
lm('remove', (vm, l, a) => { const i = indexOf(vm, l.items, a[0]); if (i < 0) throw err('ValueError', 'list.remove(x): x not in list'); l.items.splice(i, 1); return null; }, 1);
lm('index', (vm, l, a) => { const n = l.items.length; const i = indexOf(vm, l.items, a[0], at(a[1], n, 0), at(a[2], n, n)); if (i < 0) throw err('ValueError', `${ops.repr(vm, a[0])} is not in list`); return i; }, 1, 3);
lm('count', (vm, l, a) => count(vm, l.items, a[0]), 1);
lm('clear', (_vm, l) => { l.items = []; return null; });
lm('copy', (vm, l) => { vm.alloc(56 + l.items.length * 8); vm.charge(l.items.length >> 4); return new PyList(l.items.slice()); });
lm('reverse', (vm, l) => { vm.charge(l.items.length >> 4); l.items.reverse(); return null; });
lm('sort', (vm, l, _a, kw) => {
  const [key, rev] = kwargs('sort', kw, 'key', 'reverse');
  const reverse = rev !== undefined && ops.truth(vm, rev);
  if (key !== undefined && key !== null) return vm.call(vm.prelude('_list_sort_key'), [l, key, reverse], null);
  l.items = ops.sortBy(vm, l.items, l.items, reverse);
  return null;
});
tm(T.tuple, PyTuple, 'index', (vm, t, a) => { const n = t.items.length; const i = indexOf(vm, t.items, a[0], at(a[1], n, 0), at(a[2], n, n)); if (i < 0) throw err('ValueError', 'tuple.index(x): x not in tuple'); return i; }, 1, 3);
tm(T.tuple, PyTuple, 'count', (vm, t, a) => count(vm, t.items, a[0]), 1);

// ---- dict ----

const dm = (name: string, fn: Parameters<typeof tm<PyDict>>[3], min = 0, max = min, drain: number[] = []) => tm(T.dict, PyDict, name, fn, min, max, drain);
dm('get', (vm, d, a) => { const v = d.t.get(ops.hashKey(vm, a[0])); return v === undefined ? (a[1] ?? null) : v; }, 1, 2);
for (const k of ['keys', 'values', 'items'] as const) dm(k, (_vm, d) => new PyDictView(d, k));
dm('pop', (vm, d, a) => { const v = d.t.delete(ops.hashKey(vm, a[0])); if (v !== undefined) return v; if (a.length > 1) return a[1]; throw err('KeyError', a[0]); }, 1, 2);
dm('popitem', (vm, d, a, kw) => {
  if (!d.t.size) throw err('KeyError', `${d.kind === 'OrderedDict' ? 'dictionary' : 'popitem(): dictionary'} is empty`);
  const last = ops.truth(vm, a[0] ?? kwargs('popitem', kw, 'last')[0] ?? true);
  let i = last ? d.t.keys.length - 1 : 0;
  while (d.t.keys[i] === undefined) i += last ? -1 : 1;
  vm.charge(Math.abs((last ? d.t.keys.length : 0) - i) >> 3);
  const k = d.t.keys[i]!;
  return new PyTuple([k, d.t.delete(d.t.ckeys[i]!)!]);
}, 0, 1);
dm('setdefault', (vm, d, a) => { const h = ops.hashKey(vm, a[0]); const v = d.t.get(h); if (v !== undefined) return v; vm.alloc(40); d.t.set(h, a[0], a[1] ?? null); return a[1] ?? null; }, 1, 2);
dm('update', (vm, d, a, kw) => { if (d.kind === 'Counter') countInto(vm, d, a[0], kw, 1); else updateDict(vm, d, a[0], kw); return null; }, 0, 1, [1]);
dm('clear', (_vm, d) => { d.t.clear(); return null; });
dm('copy', (vm, d) => { vm.alloc(120 + d.t.size * 40); vm.charge(d.t.size >> 1); const o = new PyDict(d.t.copy()); o.kind = d.kind; o.factory = d.factory; return o; });
m(T.dict, 'fromkeys', (vm, args) => {
  const a = args[0] instanceof PyDict && args.length > 1 && ops.isIterable(args[1]) ? args.slice(1) : args;
  const d = new PyDict();
  for (const k of ops.toArray(vm, a[0])) ops.setItem(vm, d, k, a[1] ?? null);
  return d;
}, [0]);
tm(T.OrderedDict, PyDict, 'move_to_end', (vm, d, a, kw) => {
  const h = ops.hashKey(vm, a[0]);
  const v = d.t.delete(h);
  if (v === undefined) throw err('KeyError', a[0]);
  if (ops.truth(vm, a[1] ?? kwargs('move_to_end', kw, 'last')[0] ?? true)) { d.t.set(h, a[0], v); return null; }
  vm.charge(d.t.size);
  const old = d.t.copy();
  d.t.clear();
  d.t.set(h, a[0], v);
  old.keys.forEach((k, i) => d.t.set(old.ckeys[i]!, k!, old.vals[i]));
  return null;
}, 1, 2);
tm(T.Counter, PyDict, 'most_common', (vm, d, a) => {
  const ks = d.t.liveKeys(); const vs = d.t.liveVals();
  const out = ops.sortBy(vm, ks.map((k, i) => new PyTuple([k, vs[i]])), vs, true);
  vm.alloc(ks.length * 80);
  return new PyList(a.length && a[0] !== null ? out.slice(0, Math.max(0, intArg(a[0]))) : out);
}, 0, 1);
tm(T.Counter, PyDict, 'elements', (vm, d) => {
  const out: Value[] = [];
  d.t.keys.forEach((k, i) => { if (k === undefined) return; const n = intArg(d.t.vals[i]); vm.alloc(Math.max(0, n) * 8); vm.charge(Math.max(0, n) >> 2); for (let j = 0; j < n; j++) out.push(k); });
  return ops.getIter(vm, new PyList(out));
});
tm(T.Counter, PyDict, 'subtract', (vm, d, a, kw) => { countInto(vm, d, a[0], kw, -1); return null; }, 0, 1, [1]);
tm(T.Counter, PyDict, 'total', (vm, d) => d.t.liveVals().reduce((x, y) => arith(vm, Bin.ADD, x, y), 0 as Value));

// ---- set ----

for (const c of [T.set, T.frozenset]) {
  const xm = (name: string, fn: Parameters<typeof tm<PySet>>[3], min = 0, max = min, drain: number[] = []) => tm(c, PySet, name, fn, min, max, drain);
  const other = (vm: VM, v: Value): Table => ops.asSet(vm, v) ?? ops.tableOf(vm, ops.toArray(vm, v));
  const mutable = c === T.set;
  for (const [name, op, upd] of [['union', Bin.OR, 'update'], ['intersection', Bin.AND, 'intersection_update'], ['difference', Bin.SUB, 'difference_update'], ['symmetric_difference', Bin.XOR, 'symmetric_difference_update']] as const) {
    const run = (vm: VM, s: PySet, a: Value[]) => a.reduce((t: Table, x) => ops.setOp(vm, op, t, other(vm, x)), s.t);
    xm(name, (vm, s, a) => new PySet(a.length ? run(vm, s, a) : s.t.copy(), s.frozen), 0, Infinity, [1]);
    if (mutable) xm(upd, (vm, s, a) => { if (upd === 'update') { for (const x of a) for (const v of ops.toArray(vm, x)) { vm.alloc(24); vm.charge(1); s.t.set(ops.hashKey(vm, v), v, null); } } else s.t = run(vm, s, a); return null; }, 0, Infinity, [1]);
  }
  xm('issubset', (vm, s, a) => ops.compare(vm, Cmp.LE, s, new PySet(other(vm, a[0]))), 1, 1, [1]);
  xm('issuperset', (vm, s, a) => ops.compare(vm, Cmp.GE, s, new PySet(other(vm, a[0]))), 1, 1, [1]);
  xm('isdisjoint', (vm, s, a) => ops.setOp(vm, Bin.AND, s.t, other(vm, a[0])).size === 0, 1, 1, [1]);
  xm('copy', (vm, s) => { vm.alloc(s.t.size * 24); vm.charge(s.t.size >> 1); return new PySet(s.t.copy(), s.frozen); });
  if (!mutable) continue;
  xm('add', (vm, s, a) => { vm.alloc(24); s.t.set(ops.hashKey(vm, a[0]), a[0], null); return null; }, 1);
  xm('discard', (vm, s, a) => { s.t.delete(ops.hashKey(vm, a[0])); return null; }, 1);
  xm('remove', (vm, s, a) => { const h: Key = ops.hashKey(vm, a[0]); if (!s.t.has(h)) throw err('KeyError', a[0]); s.t.delete(h); return null; }, 1);
  xm('clear', (_vm, s) => { s.t.clear(); return null; });
  xm('pop', (vm, s) => {
    if (!s.t.size) throw err('KeyError', 'pop from an empty set');
    let i = 0;
    while (s.t.keys[i] === undefined) i++;
    vm.charge(i >> 3);
    const k = s.t.keys[i]!;
    s.t.delete(s.t.ckeys[i]!);
    if (i > 64) s.t.compact();
    return k;
  });
}

// ---- numbers ----

m(T.int, 'bit_length', (_vm, a) => bitLength(typeof a[0] === 'boolean' ? Number(a[0]) : (a[0] as number)));
m(T.int, 'bit_count', (vm, a) => { const s = (isInt(a[0]) ? (a[0] < 0 ? -a[0] : a[0]) : Number(a[0])).toString(2); vm.charge(s.length >> 3); return s.length - s.replaceAll('1', '').length; });
m(T.int, 'conjugate', (_vm, a) => a[0]);
m(T.int, 'is_integer', () => true);
m(T.int, 'as_integer_ratio', (_vm, a) => new PyTuple([a[0], 1]));
m(T.float, 'is_integer', (_vm, a) => Number.isInteger((a[0] as PyFloat).v));
m(T.float, 'conjugate', (_vm, a) => a[0]);
m(T.float, 'as_integer_ratio', (_vm, a) => {
  let v = (a[0] as PyFloat).v;
  if (!Number.isFinite(v)) throw err(Number.isNaN(v) ? 'ValueError' : 'OverflowError', `cannot convert ${Number.isNaN(v) ? 'NaN' : 'Infinity'} to integer ratio`);
  let d = 1n;
  while (!Number.isInteger(v)) { v *= 2; d *= 2n; }
  return new PyTuple([norm(BigInt(v)), norm(d)]);
});

// ---- generators ----

const G = (v: Value) => v as PyGenerator;
m(T.generator, 'send', (vm, a) => {
  if (!vm.resumeGen(G(a[0]), a[1] ?? null, Ret.NEXT)) throw err('StopIteration');
  vm.frames[vm.frames.length - 1].rd = new PyTuple([]);
  return PUSHED;
});
m(T.generator, '__next__', (vm, a) => vm.pushNextCall(a[0], []));
m(T.generator, '__iter__', (_vm, a) => a[0]);
m(T.generator, 'throw', (vm, a) => {
  const g = G(a[0]);
  const e = a[1] instanceof PyException ? a[1] : a[1] instanceof PyClass && a[1].isExc ? new PyException(a[1], a.slice(2)) : null;
  if (!e) throw err('TypeError', 'exceptions must be classes or instances deriving from BaseException');
  if (g.running) throw err('ValueError', 'generator already executing');
  if (!g.frame) throw new PyError(e);
  // Put the generator on top of the stack; the loop then unwinds from there.
  g.started = g.running = true;
  g.frame.ret = Ret.NEXT;
  g.frame.rd = new PyTuple([]);
  vm.frames.push(g.frame);
  throw new PyError(e);
});
m(T.generator, 'close', (vm, a) => {
  const g = G(a[0]);
  if (!g.frame) return null;
  if (!g.started || !g.frame.blocks.length) { g.frame = null; return null; }
  return vm.call(vm.prelude('_gen_close'), [g], null);
});

// ---- re.Pattern and re.Match ----

const P = (v: Value) => v as PyPattern;
export function program(p: PyPattern): Program {
  try { return programOf(p); } catch (e) { if (e instanceof RegexError) throw err('ValueError', e.message); throw e; }
}
const subject = (v: Value) => strArg(v ?? null, 'expected string or bytes-like object, got') ;
const mk = (s: string, r: number[] | null, p: PyPattern): Value => (r ? new PyMatch(s, r, p) : null);
for (const [name, anchored, full] of [['match', true, false], ['search', false, false], ['fullmatch', true, true]] as const) {
  m(T.pattern, name, (vm, a) => { const p = P(a[0]); program(p); const s = subject(a[1]); return mk(s, search(vm, p, s, Math.max(0, intArg(a[2] ?? 0)), anchored, full), p); });
}
/** All non-overlapping matches. After an empty match, the next one may start at the same place but must not be empty. */
function* scan(vm: VM, p: PyPattern, s: string): Generator<number[]> {
  program(p);
  let pos = 0; let empty = false;
  while (pos <= s.length) {
    const r = search(vm, p, s, pos, false, false, empty);
    vm.charge(2);
    if (!r) return;
    yield r;
    empty = r[0] === r[1];
    pos = r[1];
  }
}
const groupOf = (s: string, r: number[], i: number): Value => (r[i * 2] < 0 || r[i * 2 + 1] < 0 ? null : s.slice(r[i * 2], r[i * 2 + 1]));
m(T.pattern, 'findall', (vm, a) => {
  const p = P(a[0]); const s = subject(a[1]);
  const n = program(p).groups;
  const out: Value[] = [];
  for (const r of scan(vm, p, s)) {
    vm.alloc(32);
    const gs = Array.from({ length: n }, (_, i) => groupOf(s, r, i + 1) ?? '');
    out.push(n === 0 ? groupOf(s, r, 0) : n === 1 ? gs[0] : new PyTuple(gs));
  }
  return new PyList(out);
});
m(T.pattern, 'finditer', (vm, a) => { const p = P(a[0]); const s = subject(a[1]); const out: Value[] = []; for (const r of scan(vm, p, s)) { vm.alloc(120); out.push(new PyMatch(s, r, p)); } return ops.getIter(vm, new PyList(out)); });
m(T.pattern, 'split', (vm, a, kw) => {
  const p = P(a[0]); const s = subject(a[1]);
  const max = intArg(a[2] ?? kwargs('split', kw, 'maxsplit')[0] ?? 0);
  const n = program(p).groups;
  const out: Value[] = [];
  let last = 0; let k = 0;
  for (const r of scan(vm, p, s)) {
    if (max && k >= max) break;
    vm.alloc(32);
    out.push(s.slice(last, r[0]));
    for (let i = 1; i <= n; i++) out.push(groupOf(s, r, i));
    last = r[1];
    k++;
  }
  out.push(s.slice(last));
  return new PyList(out);
});
function expand(vm: VM, tpl: string, s: string, r: number[], p: Program): string {
  if (!tpl.includes('\\')) return tpl;
  vm.charge(tpl.length >> 3);
  return tpl.replace(/\\(?:g<([^>]*)>|([1-9]\d?)|([\s\S]))/g, (_all, name: string | undefined, num: string | undefined, c: string | undefined) => {
    if (c !== undefined) {
      const e: Record<string, string> = { n: '\n', t: '\t', r: '\r', '\\': '\\', a: '\x07', b: '\b', f: '\f', v: '\v', 0: '\0' };
      if (Object.hasOwn(e, c)) return e[c];
      if (/[a-zA-Z]/.test(c)) throw err('ValueError', `bad escape \\${c}`);
      return '\\' + c;
    }
    const i = num !== undefined ? Number(num) : /^\d+$/.test(name!) ? Number(name) : p.names.get(name!) ?? -1;
    if (i < 0) throw err('IndexError', `unknown group name '${name}'`);
    if (i > p.groups) throw err('ValueError', `invalid group reference ${i}`);
    return (groupOf(s, r, i) as string | null) ?? '';
  });
}
function sub(vm: VM, a: Value[], kw: Map<string, Value> | null): [Value, number] | Value {
  const p = P(a[0]);
  const s = subject(a[2]);
  const max = intArg(a[3] ?? kwargs('sub', kw, 'count')[0] ?? 0);
  if (typeof a[1] !== 'string') return vm.call(vm.prelude('_re_sub_fn'), [p, a[1], s, max], null);
  const prog = program(p);
  let out = ''; let last = 0; let n = 0;
  for (const r of scan(vm, p, s)) {
    if (max && n >= max) break;
    const x = s.slice(last, r[0]) + expand(vm, a[1], s, r, prog);
    vm.alloc(x.length);
    out += x;
    last = r[1];
    n++;
  }
  return [out + s.slice(last), n];
}
m(T.pattern, 'sub', (vm, a, kw) => { const r = sub(vm, a, kw); return Array.isArray(r) ? r[0] : r; });
m(T.pattern, 'subn', (vm, a, kw) => { const r = sub(vm, a, kw); if (!Array.isArray(r)) throw err('TypeError', 'subn() with a function is not supported'); return new PyTuple(r); });

const M = (v: Value) => v as PyMatch;
function groupIndex(vm: VM, x: PyMatch, v: Value | undefined): number {
  const p = program(x.pat);
  const i = v === undefined ? 0 : typeof v === 'string' ? (p.names.get(v) ?? -1) : intArg(v);
  if (i < 0 || i > p.groups) throw err('IndexError', 'no such group');
  vm.charge(1);
  return i;
}
m(T.match, 'group', (vm, a) => {
  const x = M(a[0]);
  if (a.length <= 2) return groupOf(x.s, x.groups, groupIndex(vm, x, a[1]));
  return new PyTuple(a.slice(1).map((v) => groupOf(x.s, x.groups, groupIndex(vm, x, v))));
});
m(T.match, 'groups', (_vm, a) => { const x = M(a[0]); const n = program(x.pat).groups; return new PyTuple(Array.from({ length: n }, (_, i) => groupOf(x.s, x.groups, i + 1) ?? a[1] ?? null)); });
m(T.match, 'groupdict', (vm, a) => { const x = M(a[0]); const d = new PyDict(); for (const [k, i] of program(x.pat).names) ops.setItem(vm, d, k, groupOf(x.s, x.groups, i)); return d; });
m(T.match, 'start', (vm, a) => M(a[0]).groups[groupIndex(vm, M(a[0]), a[1]) * 2]);
m(T.match, 'end', (vm, a) => M(a[0]).groups[groupIndex(vm, M(a[0]), a[1]) * 2 + 1]);
m(T.match, 'span', (vm, a) => { const i = groupIndex(vm, M(a[0]), a[1]) * 2; return new PyTuple([M(a[0]).groups[i], M(a[0]).groups[i + 1]]); });
