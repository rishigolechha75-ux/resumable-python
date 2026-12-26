/** String conversion of scalars and the format-spec mini-language, with exact decimal rounding. */
import { PyFloat, type Value } from './objects.ts';
import { type Int, intToStr, isInt, toFloat } from './numbers.ts';
import { err, typeName } from './types.ts';
import type { VM } from './vm.ts';

const ASTRAL = /[\ud800-\udfff]/;
let lastChecked = '';
let lastAstral = false;
/** True if indexing by UTF-16 unit would differ from indexing by code point. */
export function hasAstral(s: string): boolean {
  if (s.length < 16) return ASTRAL.test(s);
  if (s !== lastChecked) { lastChecked = s; lastAstral = ASTRAL.test(s); }
  return lastAstral;
}
export const strLen = (s: string): number => (hasAstral(s) ? Array.from(s).length : s.length);

const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]/u;
export function strRepr(s: string, ascii = false): string {
  const q = s.includes("'") && !s.includes('"') ? '"' : "'";
  if (/^[ !#-&(-[\]-~]*$/.test(s)) return q + s + q;
  let out = q;
  for (const c of s) {
    if (c === q || c === '\\') out += '\\' + c;
    else if (c === '\n') out += '\\n';
    else if (c === '\r') out += '\\r';
    else if (c === '\t') out += '\\t';
    else if (c >= ' ' && c <= '~') out += c;
    else {
      const cp = c.codePointAt(0)!;
      if (!ascii && !UNPRINTABLE.test(c)) out += c;
      else out += cp < 256 ? '\\x' + cp.toString(16).padStart(2, '0') : cp < 65536 ? '\\u' + cp.toString(16).padStart(4, '0') : '\\U' + cp.toString(16).padStart(8, '0');
    }
  }
  return out + q;
}

function special(v: number): string | null {
  return Number.isNaN(v) ? 'nan' : v === Infinity ? 'inf' : v === -Infinity ? '-inf' : null;
}

export function floatRepr(v: number): string {
  const sp = special(v);
  if (sp) return sp;
  if (Object.is(v, -0)) return '-0.0';
  const a = Math.abs(v);
  if (a >= 1e-4 && a < 1e16) { const s = String(v); if (!s.includes('e')) return s.includes('.') ? s : s + '.0'; }
  if (v === 0) return '0.0';
  const [m, e] = v.toExponential().split('e');
  const x = Number(e);
  if (x >= -4 && x < 16) { // only reached when String() chose exponent form
    const digits = m.replace(/[-.]/g, '');
    const body = x < 0 ? '0.' + '0'.repeat(-x - 1) + digits : digits.slice(0, x + 1).padEnd(x + 1, '0') + '.' + (digits.slice(x + 1) || '0');
    return (v < 0 ? '-' : '') + body;
  }
  return `${m}e${x < 0 ? '-' : '+'}${String(Math.abs(x)).padStart(2, '0')}`;
}

/** Splits a finite positive double into integer mantissa and binary exponent. */
function decompose(v: number): [bigint, number] {
  const buf = new DataView(new ArrayBuffer(8));
  buf.setFloat64(0, v);
  const bits = buf.getBigUint64(0);
  const e = Number((bits >> 52n) & 0x7ffn);
  const f = bits & 0xfffffffffffffn;
  return e === 0 ? [f, -1074] : [f | 0x10000000000000n, e - 1075];
}

/** round-half-even(v * 10**p) computed on the exact binary value of v >= 0. */
export function scaled(v: number, p: number): bigint {
  const [m, e] = decompose(v);
  let num = m; let den = 1n;
  if (e >= 0) num <<= BigInt(e); else den <<= BigInt(-e);
  if (p >= 0) num *= 10n ** BigInt(p); else den *= 10n ** BigInt(-p);
  let q = num / den;
  const r2 = (num - q * den) * 2n;
  if (r2 > den || (r2 === den && (q & 1n))) q += 1n;
  return q;
}

export function fixed(v: number, p: number): string {
  const s = scaled(v, p).toString().padStart(p + 1, '0');
  return p === 0 ? s : s.slice(0, -p) + '.' + s.slice(-p);
}
/** Returns p+1 significant digits and the decimal exponent. */
function digitsExp(v: number, p: number): [string, number] {
  if (v === 0) return ['0'.repeat(p + 1), 0];
  let e = Number(v.toExponential().split('e')[1]);
  let n = scaled(v, p - e).toString();
  if (n.length <= p) { e--; n = scaled(v, p - e).toString(); }
  if (n.length > p + 1) { e++; n = scaled(v, p - e).toString(); }
  return [n, e];
}
const expStr = (e: number) => (e < 0 ? '-' : '+') + String(Math.abs(e)).padStart(2, '0');

function floatBody(v: number, type: string, prec: number, alt: boolean): string {
  if (type === 'f') return fixed(v, prec) + (alt && prec === 0 ? '.' : '');
  if (type === 'e') {
    const [d, e] = digitsExp(v, prec);
    return d[0] + (prec || alt ? '.' : '') + d.slice(1) + 'e' + expStr(e);
  }
  // 'g', or '' for the default float format with an explicit precision.
  const p = prec || 1;
  const [d, e] = digitsExp(v, p - 1);
  const trim = (s: string) => (alt || !s.includes('.') ? s : s.replace(/\.?0+$/, ''));
  if (e >= -4 && e < p) {
    const s = trim(fixed(v, Math.max(0, p - 1 - e)));
    return type === '' && !s.includes('.') ? s + '.0' : s;
  }
  return trim(d[0] + (d.length > 1 ? '.' + d.slice(1) : '')) + 'e' + expStr(e);
}

interface Spec { fill: string; align: string; sign: string; alt: boolean; zero: boolean; width: number; group: string; prec: number; type: string }
const SPEC = /^(?:([\s\S])?([<>=^]))?([-+ ])?(z)?(#)?(0)?(\d+)?([,_])?(?:\.(\d+))?([bcdeEfFgGnosxX%])?$/u;
export const MAX_WIDTH = 1_000_000;

function parseSpec(vm: VM, spec: string, v: Value): Spec {
  const m = SPEC.exec(spec);
  if (!m) throw err('ValueError', spec.endsWith('.') ? 'Format specifier missing precision' : `Invalid format specifier '${spec}' for object of type '${typeName(v)}'`);
  const width = Number(m[7] ?? 0); const prec = m[9] === undefined ? -1 : Number(m[9]);
  if (width > MAX_WIDTH || prec > 5000) throw err('ValueError', 'width or precision exceeds the sandbox limit');
  vm.charge(width >> 4);
  vm.alloc(width);
  return { fill: m[1] ?? '', align: m[2] ?? '', sign: m[3] ?? '-', alt: !!m[5], zero: !!m[6], width, group: m[8] ?? '', prec, type: m[10] ?? '' };
}

export function pad(s: string, width: number, align: string, fill: string): string {
  const n = width - strLen(s);
  if (n <= 0) return s;
  if (align === '<') return s + fill.repeat(n);
  if (align === '^') return fill.repeat(n >> 1) + s + fill.repeat(n - (n >> 1));
  return fill.repeat(n) + s;
}

function group(digits: string, sep: string, every: number): string {
  let out = '';
  let i = digits.length;
  for (; i > every; i -= every) out = sep + digits.slice(i - every, i) + out;
  return digits.slice(0, i) + out;
}

/** Joins sign, prefix and body, applying grouping, zero padding and alignment. */
function number(s: Spec, neg: boolean, prefix: string, body: string): string {
  const sign = neg ? '-' : s.sign === '-' ? '' : s.sign;
  const fill = s.fill || (s.zero ? '0' : ' ');
  const align = s.align || (s.zero ? '=' : '>');
  if (s.group) {
    const parts = (s.type === 'x' || s.type === 'X' ? /^([0-9a-fA-F]*)([^]*)$/ : /^(\d*)([^]*)$/).exec(body)!;
    let int = parts[1];
    const rest = parts[2];
    const every = 'xXbo'.includes(s.type) && s.type ? 4 : 3;
    if (align === '=' && fill === '0') {
      const room = s.width - sign.length - prefix.length - rest.length;
      while (group(int, s.group, every).length < room) int = '0' + int;
      body = group(int, s.group, every) + rest;
    } else body = group(int, s.group, every) + rest;
  }
  if (align === '=') return sign + prefix + pad(body, s.width - sign.length - prefix.length, '>', fill);
  return pad(sign + prefix + body, s.width, align, fill);
}

export function formatValue(vm: VM, v: Value, spec: string): string {
  if (typeof v === 'boolean' && spec) v = v ? 1 : 0;
  if (typeof v === 'string') {
    if (!spec) return v;
    const s = parseSpec(vm, spec, v);
    if (s.type && s.type !== 's') throw err('ValueError', `Unknown format code '${s.type}' for object of type 'str'`);
    if (s.sign !== '-') throw err('ValueError', 'Sign not allowed in string format specifier');
    if (s.align === '=') throw err('ValueError', "'=' alignment not allowed in string format specifier");
    if (s.group) throw err('ValueError', `Cannot specify '${s.group}' with 's'.`);
    const body = s.prec >= 0 ? Array.from(v).slice(0, s.prec).join('') : v;
    return pad(body, s.width, s.align || '<', s.fill || (s.zero ? '0' : ' '));
  }
  if (isInt(v)) {
    if (!spec) return intToStr(vm, v);
    const s = parseSpec(vm, spec, v);
    if ('eEfFgG%'.includes(s.type) && s.type) return formatFloat(s, toFloat(v));
    if (s.type === 's') throw err('ValueError', "Unknown format code 's' for object of type 'int'");
    if (s.prec >= 0) throw err('ValueError', 'Precision not allowed in integer format specifier');
    if (s.type === 'c') {
      if (v < 0 || v > 0x10ffff) throw err('OverflowError', '%c arg not in range(0x110000)');
      return pad(String.fromCodePoint(Number(v)), s.width, s.align || '<', s.fill || ' ');
    }
    if (s.group === ',' && 'xXbo'.includes(s.type) && s.type) throw err('ValueError', `Cannot specify ',' with '${s.type}'.`);
    const a: Int = v < 0 ? -v : v;
    const base = { b: 2, o: 8, x: 16, X: 16 }[s.type];
    let body = base ? a.toString(base) : intToStr(vm, a);
    if (s.type === 'X') body = body.toUpperCase();
    return number(s, v < 0, base && s.alt ? '0' + s.type : '', body);
  }
  if (v instanceof PyFloat) {
    if (!spec) return floatRepr(v.v);
    const s = parseSpec(vm, spec, v);
    if (s.type && !'eEfFgGn%'.includes(s.type)) throw err('ValueError', `Unknown format code '${s.type}' for object of type 'float'`);
    return formatFloat(s, v.v);
  }
  throw err('TypeError', `unsupported format string passed to ${typeName(v)}.__format__`);
}

function formatFloat(s: Spec, v: number): string {
  const neg = v < 0 || Object.is(v, -0);
  const lower = s.type.toLowerCase();
  let a = Math.abs(v);
  let body: string;
  const sp = special(a);
  if (sp) body = sp;
  else if (lower === '%') { a *= 100; body = Number.isFinite(a) ? fixed(a, s.prec < 0 ? 6 : s.prec) : 'inf'; }
  else if (s.type === '' && s.prec < 0) body = floatRepr(a);
  else body = floatBody(a, lower === 'n' ? 'g' : lower, s.prec < 0 ? 6 : s.prec, s.alt);
  if (lower === '%') body += '%';
  if (s.type && s.type !== lower) body = body.toUpperCase();
  return number(s, neg, '', body);
}

/** The `str % args` operator. `str` and `repr` convert arbitrary values. */
export function percentFormat(vm: VM, fmt: string, args: Value[], single: Value, lookup: ((k: string) => Value) | null, str: (v: Value) => string, repr: (v: Value) => string): string {
  let next = 0;
  let out = '';
  let last = 0;
  const RE = /%(?:\(([^)]*)\))?([-+ #0]*)(\*|\d+)?(?:\.(\*|\d+))?([\s\S])?/g;
  const take = (): Value => { if (next >= args.length) throw err('TypeError', 'not enough arguments for format string'); return args[next++]; };
  for (let m = RE.exec(fmt); m; m = RE.exec(fmt)) {
    out += fmt.slice(last, m.index);
    last = RE.lastIndex;
    const [, key, flags, w, p, c] = m;
    if (c === undefined) throw err('ValueError', 'incomplete format');
    if (c === '%') { out += '%'; continue; }
    const num = (x: string | undefined) => (x === '*' ? Number(take()) : x === undefined ? -1 : Number(x));
    let width = num(w); const prec = num(p);
    let left = flags.includes('-');
    if (width < -1) { left = true; width = -width; }
    if (width > MAX_WIDTH || prec > 5000) throw err('ValueError', 'width or precision exceeds the sandbox limit');
    vm.alloc(Math.max(0, width));
    let v: Value;
    if (key !== undefined) { if (!lookup) throw err('TypeError', 'format requires a mapping'); v = lookup(key); } else v = take();
    let s: string;
    if (c === 's' || c === 'r' || c === 'a') { s = c === 's' ? str(v) : repr(v); if (prec >= 0) s = Array.from(s).slice(0, prec).join(''); }
    else if (c === 'c') s = typeof v === 'string' ? v : String.fromCodePoint(Number(v));
    else if ('diuxXofFeEgG'.includes(c)) {
      if (typeof v === 'boolean') v = v ? 1 : 0;
      if (!isInt(v) && !(v instanceof PyFloat)) {
        throw err('TypeError', 'xXo'.includes(c) ? `%${c} format: an integer is required, not ${typeName(v)}` : 'diu'.includes(c) ? `%${c} format: a real number is required, not ${typeName(v)}` : `must be real number, not ${typeName(v)}`);
      }
      let type = c;
      if ('diu'.includes(c)) { type = 'd'; if (v instanceof PyFloat) { if (!Number.isFinite(v.v)) throw err(Number.isNaN(v.v) ? 'ValueError' : 'OverflowError', `cannot convert float ${Number.isNaN(v.v) ? 'NaN' : 'infinity'} to integer`); v = Number.isSafeInteger(Math.trunc(v.v)) ? Math.trunc(v.v) + 0 : BigInt(Math.trunc(v.v)); } }
      else if ('xXo'.includes(c) && v instanceof PyFloat) throw err('TypeError', `%${c} format: an integer is required, not float`);
      const sign = flags.includes('+') ? '+' : flags.includes(' ') ? ' ' : '';
      const zero = flags.includes('0') && !left && width > 0;
      s = formatValue(vm, v, `${sign}${flags.includes('#') ? '#' : ''}${zero ? '0' + width : ''}${prec >= 0 && type !== 'd' && !'xXo'.includes(type) ? '.' + prec : ''}${type}`);
    } else throw err('ValueError', `unsupported format character '${c}' (0x${c.charCodeAt(0).toString(16)}) at index ${last - 1}`);
    out += width > 0 ? pad(s, width, left ? '<' : '>', ' ') : s;
  }
  if (next < args.length && !lookup && (args.length !== 1 || args[0] !== single || next === 0)) throw err('TypeError', 'not all arguments converted during string formatting');
  return out + fmt.slice(last);
}
