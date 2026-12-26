/** Integer and float arithmetic with Python semantics. */
import { NOT_IMPLEMENTED, PyFloat, type Value } from './objects.ts';
import { strRepr } from './format.ts';
import { Bin } from './opcodes.ts';
import { err } from './types.ts';
import type { VM } from './vm.ts';

export type Int = number | bigint;

/** Integers above this size are refused, because one native operation on them could stall the host. */
export const MAX_INT_BITS = 1_000_000;

/** Restores the invariant that safe integers are numbers and all others are bigints. */
export function norm(b: bigint): Int {
  return b >= -9007199254740991n && b <= 9007199254740991n ? Number(b) : b;
}
export function bitLength(v: Int): number {
  if (typeof v === 'number') { const a = Math.abs(v); return a === 0 ? 0 : a < 4294967296 ? 32 - Math.clz32(a) : 64 - Math.clz32(Math.floor(a / 4294967296)); }
  const h = (v < 0n ? -v : v).toString(16);
  return h.length * 4 - (Math.clz32(parseInt(h[0], 16)) - 28);
}
/** Checks the size of an integer result, and bills the work that produced it. */
function big(vm: VM, r: bigint): Int {
  const n = norm(r);
  if (typeof n === 'bigint') {
    const bits = bitLength(n);
    if (bits > MAX_INT_BITS) tooBig(vm);
    vm.charge(bits >> 8);
    vm.alloc(16 + (bits >> 3));
  }
  return n;
}
function tooBig(vm: VM): never { vm.intCapHits++; throw err('OverflowError', `integer exceeds the sandbox limit of ${MAX_INT_BITS} bits`); }

export function toFloat(v: Int): number {
  const n = Number(v);
  if (!Number.isFinite(n)) throw err('OverflowError', 'int too large to convert to float');
  return n;
}

export function add(vm: VM, a: Int, b: Int): Int {
  if (typeof a === 'number' && typeof b === 'number') { const r = a + b; if (Number.isSafeInteger(r)) return r; }
  return big(vm, BigInt(a) + BigInt(b));
}
export function sub(vm: VM, a: Int, b: Int): Int {
  if (typeof a === 'number' && typeof b === 'number') { const r = a - b; if (Number.isSafeInteger(r)) return r; }
  return big(vm, BigInt(a) - BigInt(b));
}
export function mul(vm: VM, a: Int, b: Int): Int {
  if (typeof a === 'number' && typeof b === 'number') { const r = a * b; if (Number.isSafeInteger(r)) return r + 0; }
  const x = bitLength(a); const y = bitLength(b);
  if (x + y > MAX_INT_BITS + 64) tooBig(vm);
  vm.charge(Math.floor(((x >> 6) * Math.sqrt(y >> 6)) / 8));
  return big(vm, BigInt(a) * BigInt(b));
}
const LIM = 2251799813685248; // 2**51: below this the float shortcuts for division are exact
export function floordiv(vm: VM, a: Int, b: Int): Int {
  if (b === 0) throw err('ZeroDivisionError', 'integer division or modulo by zero');
  if (typeof a === 'number' && typeof b === 'number' && a < LIM && a > -LIM && b < LIM && b > -LIM) {
    let m = a % b;
    if (m !== 0 && m < 0 !== b < 0) m += b;
    return (a - m) / b + 0;
  }
  const x = BigInt(a); const y = BigInt(b);
  billDiv(vm, a, b);
  let q = x / y;
  const r = x % y;
  if (r !== 0n && r < 0n !== y < 0n) q -= 1n;
  return big(vm, q);
}
export function mod(vm: VM, a: Int, b: Int): Int {
  if (b === 0) throw err('ZeroDivisionError', 'integer modulo by zero');
  if (typeof a === 'number' && typeof b === 'number') {
    let m = a % b;
    if (m !== 0 && m < 0 !== b < 0) m += b;
    return m + 0;
  }
  const y = BigInt(b);
  billDiv(vm, a, b);
  let r = BigInt(a) % y;
  if (r !== 0n && r < 0n !== y < 0n) r += y;
  return big(vm, r);
}
function billDiv(vm: VM, a: Int, b: Int) { vm.charge(Math.floor(((bitLength(a) >> 6) * Math.sqrt(bitLength(b) >> 6)) / 4)); }

/** Correctly rounded int / int, even when neither operand fits in a double. */
export function truediv(a: Int, b: Int): number {
  if (b === 0) throw err('ZeroDivisionError', 'division by zero');
  if (typeof a === 'number' && typeof b === 'number') return a / b;
  let x = BigInt(a); let y = BigInt(b);
  const neg = x < 0n !== y < 0n;
  if (x < 0n) x = -x;
  if (y < 0n) y = -y;
  if (x === 0n) return neg ? -0 : 0;
  const shift = Math.max(66 - (bitLength(x) - bitLength(y)), -bitLength(x));
  if (shift >= 0) x <<= BigInt(shift); else y <<= BigInt(-shift);
  let q = x / y;
  if (q * y !== x) q |= 1n; // sticky bit keeps the final rounding correct
  const qb = bitLength(q);
  const exp = qb - shift;
  if (exp > 1025) throw err('OverflowError', 'integer division result too large for a float');
  let r: number;
  if (exp > -1000) r = Number(q) * 2 ** (-shift / 2 | 0) * 2 ** (-shift - (-shift / 2 | 0));
  else { // subnormal range: round once, at the final precision
    const drop = BigInt(Math.max(0, shift - 1074));
    const half = drop > 0n ? 1n << (drop - 1n) : 0n;
    let m = q >> drop;
    const rest = q - (m << drop);
    if (drop > 0n && (rest > half || (rest === half && (m & 1n)))) m += 1n;
    r = Number(m) * 5e-324;
  }
  if (!Number.isFinite(r)) throw err('OverflowError', 'integer division result too large for a float');
  return neg ? -r : r;
}

export function powInt(vm: VM, a: Int, b: Int, m?: Int): Int {
  if (m !== undefined) {
    if (m === 0) throw err('ValueError', 'pow() 3rd argument cannot be 0');
    const mm = BigInt(m);
    let base = ((BigInt(a) % mm) + mm) % mm;
    let e = BigInt(b);
    if (e < 0n) { base = inverse(base, mm < 0n ? -mm : mm); e = -e; }
    let r = 1n;
    const bits = bitLength(norm(e));
    const w = (bitLength(m) >> 6) + 1;
    for (let i = 0; i < bits; i++) {
      vm.charge(1 + Math.floor((w * Math.sqrt(w)) / 2));
      if ((e >> BigInt(i)) & 1n) r = (r * base) % mm;
      base = (base * base) % mm;
    }
    r %= mm;
    if (r !== 0n && r < 0n !== mm < 0n) r += mm;
    return norm(r);
  }
  if (a === 0 || a === 1) return b === 0 ? 1 : a;
  if (a === -1) return mod(vm, b, 2) === 0 ? 1 : -1;
  if (typeof b === 'bigint' || (bitLength(a) - 1) * b > MAX_INT_BITS) tooBig(vm);
  vm.charge((bitLength(a) * b) >> 8);
  return big(vm, BigInt(a) ** BigInt(b));
}
function inverse(a: bigint, m: bigint): bigint {
  let [r0, r1, s0, s1] = [m, a, 0n, 1n];
  while (r1 !== 0n) { const q = r0 / r1; [r0, r1] = [r1, r0 - q * r1]; [s0, s1] = [s1, s0 - q * s1]; }
  if (r0 !== 1n) throw err('ValueError', 'base is not invertible for the given modulus');
  return ((s0 % m) + m) % m;
}

export function shift(vm: VM, a: Int, b: Int, left: boolean): Int {
  if (b < 0) throw err('ValueError', 'negative shift count');
  if (left) {
    if (a === 0) return 0;
    if (typeof b === 'bigint' || bitLength(a) + b > MAX_INT_BITS) tooBig(vm);
    return big(vm, BigInt(a) << BigInt(b));
  }
  if (typeof b === 'bigint' || b > MAX_INT_BITS) return a < 0 ? -1 : 0;
  return big(vm, BigInt(a) >> BigInt(b));
}

function bits(vm: VM, op: Bin, a: Int, b: Int): Int {
  if (typeof a === 'number' && typeof b === 'number' && (a | 0) === a && (b | 0) === b) return op === Bin.AND ? a & b : op === Bin.OR ? a | b : a ^ b;
  const x = BigInt(a); const y = BigInt(b);
  return big(vm, op === Bin.AND ? x & y : op === Bin.OR ? x | y : x ^ y);
}

export function floatMod(a: number, b: number): number {
  if (b === 0) throw err('ZeroDivisionError', 'float modulo');
  let m = a % b;
  if (m !== 0) { if (b < 0 !== m < 0) m += b; } else m = b < 0 ? -0 : 0;
  return m;
}
export function floatFloorDiv(a: number, b: number): number {
  if (b === 0) throw err('ZeroDivisionError', 'float floor division by zero');
  let m = a % b;
  let d = (a - m) / b;
  if (m !== 0 && b < 0 !== m < 0) { m += b; d -= 1; }
  if (d === 0) return a / b < 0 || Object.is(a / b, -0) ? -0 : 0;
  const f = Math.floor(d);
  return d - f > 0.5 ? f + 1 : f;
}
export function floatPow(a: number, b: number): number {
  if (b === 0 || a === 1) return 1;
  if (a === 0 && b < 0) throw err('ZeroDivisionError', '0.0 cannot be raised to a negative power');
  if (a < 0 && Number.isFinite(a) && Number.isFinite(b) && !Number.isInteger(b)) throw err('ValueError', 'complex results are not supported');
  if (a === -1 && !Number.isFinite(b)) return 1;
  // Repeated multiplication is exact for small integral cases where Math.pow may be off by one ulp.
  const r = b === 2 ? a * a : b === 0.5 && a >= 0 ? Math.sqrt(a) : b === -1 ? 1 / a : Math.pow(a, b);
  if (!Number.isFinite(r) && Number.isFinite(a) && Number.isFinite(b)) throw err('OverflowError', '(34, \'Result too large\')');
  return r;
}

export const isInt = (v: Value): v is Int => typeof v === 'number' || typeof v === 'bigint';

/** Arithmetic on two numbers (bools included). Returns NOT_IMPLEMENTED if either operand is not a number. */
export function arith(vm: VM, op: Bin, a: Value, b: Value): Value {
  if (typeof a === 'boolean') {
    if (typeof b === 'boolean' && op >= Bin.AND && op <= Bin.XOR) return op === Bin.AND ? a && b : op === Bin.OR ? a || b : a !== b;
    a = a ? 1 : 0;
  }
  if (typeof b === 'boolean') b = b ? 1 : 0;
  if (isInt(a) && isInt(b)) {
    switch (op) {
      case Bin.ADD: return add(vm, a, b);
      case Bin.SUB: return sub(vm, a, b);
      case Bin.MUL: return mul(vm, a, b);
      case Bin.DIV: return new PyFloat(truediv(a, b));
      case Bin.FLOORDIV: return floordiv(vm, a, b);
      case Bin.MOD: return mod(vm, a, b);
      case Bin.POW:
        if (b < 0) { if (a === 0) throw err('ZeroDivisionError', '0.0 cannot be raised to a negative power'); return new PyFloat(floatPow(toFloat(a), toFloat(b))); }
        return powInt(vm, a, b);
      case Bin.SHL: return shift(vm, a, b, true);
      case Bin.SHR: return shift(vm, a, b, false);
      case Bin.AND: case Bin.OR: case Bin.XOR: return bits(vm, op, a, b);
    }
    return NOT_IMPLEMENTED;
  }
  const x = a instanceof PyFloat ? a.v : isInt(a) && b instanceof PyFloat ? toFloat(a) : undefined;
  if (x === undefined) return NOT_IMPLEMENTED;
  const y = b instanceof PyFloat ? b.v : isInt(b) ? toFloat(b) : undefined;
  if (y === undefined) return NOT_IMPLEMENTED;
  switch (op) {
    case Bin.ADD: return new PyFloat(x + y);
    case Bin.SUB: return new PyFloat(x - y);
    case Bin.MUL: return new PyFloat(x * y);
    case Bin.DIV: if (y === 0) throw err('ZeroDivisionError', 'float division by zero'); return new PyFloat(x / y);
    case Bin.FLOORDIV: return new PyFloat(floatFloorDiv(x, y));
    case Bin.MOD: return new PyFloat(floatMod(x, y));
    case Bin.POW: return new PyFloat(floatPow(x, y));
  }
  return NOT_IMPLEMENTED;
}

/** Orders two numbers exactly, without losing precision between big ints and floats. NaN gives NaN. */
export function cmpNum(a: Int | PyFloat, b: Int | PyFloat): number {
  const x = a instanceof PyFloat ? a.v : a;
  const y = b instanceof PyFloat ? b.v : b;
  // JS compares number with bigint by mathematical value.
  return x < y ? -1 : x > y ? 1 : x == y ? 0 : NaN; // eslint-disable-line eqeqeq
}

export function intToStr(vm: VM, v: Int): string {
  if (typeof v === 'number') return String(v);
  const bits = bitLength(v);
  if (bits > 14280) {
    const s = v.toString();
    vm.charge(s.length);
    if (s.length - (v < 0n ? 1 : 0) > 4300) throw err('ValueError', 'Exceeds the limit (4300 digits) for integer string conversion; use sys.set_int_max_str_digits() to increase the limit');
    return s;
  }
  return v.toString();
}

export function parseInt10(vm: VM, text: string, base: number): Int {
  const bad = () => err('ValueError', `invalid literal for int() with base ${base}: ${strRepr(text).slice(0, 200)}`);
  let s = text.trim().toLowerCase().replace(/(?<=[0-9a-z])_(?=[0-9a-z])/g, '');
  let neg = false;
  if (s[0] === '+' || s[0] === '-') { neg = s[0] === '-'; s = s.slice(1); }
  const pre = { 'x': 16, 'o': 8, 'b': 2 }[s[1]];
  if (s[0] === '0' && pre && (base === pre || base === 0)) { base = pre; s = s.slice(2); } else if (base === 0) base = 10;
  if (!s) throw bad();
  s = s.replace(/[\u0660-\u0669\u0966-\u096f]/g, (c) => String((c.charCodeAt(0) - (c < '\u0700' ? 0x660 : 0x966))));
  if (base === 10 && s.length > 4300) throw err('ValueError', `Exceeds the limit (4300 digits) for integer string conversion: value has ${s.length} digits; use sys.set_int_max_str_digits() to increase the limit`);
  if (s.length > 300_000) tooBig(vm);
  vm.charge(s.length);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const d = c >= 48 && c <= 57 ? c - 48 : c >= 97 && c <= 122 ? c - 87 : 99;
    if (d >= base) throw bad();
  }
  let r: bigint;
  if (base === 10) r = BigInt(s);
  else if (base === 16 || base === 8 || base === 2) r = BigInt({ 16: '0x', 8: '0o', 2: '0b' }[base] + s);
  else { r = 0n; const B = BigInt(base); if (s.length > 10_000) tooBig(vm); for (const ch of s) r = r * B + BigInt(parseInt(ch, 36)); }
  return norm(neg ? -r : r);
}
