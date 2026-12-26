/**
 * A backtracking regular-expression engine for the `re` module.
 *
 * The host's RegExp is deliberately not used: a pattern such as (a+)+$ can keep
 * it busy for minutes inside a single native call, where no step limit applies.
 * Here every matcher step is billed to the program's step budget.
 */
import { LimitError, type PyPattern } from './objects.ts';
import type { VM } from './vm.ts';

export class RegexError extends Error {}

export const FLAGS = { I: 2, L: 4, M: 8, S: 16, U: 32, X: 64, A: 256 };

type CharTest = (c: number) => boolean;
type Node =
  | { t: 'char'; c: number; ic: boolean }
  | { t: 'set'; f: CharTest }
  | { t: 'seq'; xs: Node[] }
  | { t: 'alt'; xs: Node[] }
  | { t: 'rep'; x: Node; min: number; max: number; lazy: boolean }
  | { t: 'cap'; n: number; x: Node }
  | { t: 'ref'; n: number }
  | { t: 'at'; k: AtKind }
  | { t: 'look'; x: Node; neg: boolean; behind: boolean };
type AtKind = 'bol' | 'eol' | 'mbol' | 'meol' | 'b' | 'B' | 'A' | 'Z';

enum I { CHAR, ICHAR, SET, SPLIT, JMP, SAVE, AT, LOOK, REF, MARK, CHECK, MATCH }
interface Inst { op: I; x: number; y: number; f: CharTest | null; at: AtKind | null }

export interface Program { insts: Inst[]; groups: number; names: Map<string, number>; regs: number; icase: boolean }

const MAX_PROGRAM = 20_000;
const isDigit: CharTest = (c) => (c >= 48 && c <= 57) || (c > 127 && /\p{Nd}/u.test(String.fromCharCode(c)));
const isSpace: CharTest = (c) => c === 32 || (c >= 9 && c <= 13) || (c >= 28 && c <= 31) || (c > 127 && /\s/.test(String.fromCharCode(c)));
export const isWord: CharTest = (c) => (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95 || (c > 127 && /[\p{L}\p{N}]/u.test(String.fromCharCode(c)));
const lower = (c: number) => (c < 128 ? (c >= 65 && c <= 90 ? c + 32 : c) : String.fromCharCode(c).toLowerCase().charCodeAt(0));

class RegexParser {
  s: string; flags: number;
  i = 0;
  groups = 0;
  names = new Map<string, number>();
  open = new Set<number>();
  depth = 0;
  constructor(s: string, flags: number) { this.s = s; this.flags = flags; }
  fail(m: string): never { throw new RegexError(`${m} at position ${this.i}`); }
  has(f: number) { return (this.flags & f) !== 0; }

  alt(): Node {
    if (++this.depth > 100) this.fail('pattern nested too deeply');
    const xs = [this.seq()];
    while (this.s[this.i] === '|') { this.i++; xs.push(this.seq()); }
    this.depth--;
    return xs.length === 1 ? xs[0] : { t: 'alt', xs };
  }

  seq(): Node {
    const xs: Node[] = [];
    while (this.i < this.s.length && this.s[this.i] !== '|' && this.s[this.i] !== ')') {
      if (this.has(FLAGS.X)) {
        if (/\s/.test(this.s[this.i])) { this.i++; continue; }
        if (this.s[this.i] === '#') { while (this.i < this.s.length && this.s[this.i] !== '\n') this.i++; continue; }
      }
      const a = this.atom();
      if (a) xs.push(this.quant(a));
    }
    return xs.length === 1 ? xs[0] : { t: 'seq', xs };
  }

  quant(x: Node): Node {
    for (let first = true; ; first = false) {
      const c = this.s[this.i];
      let min: number; let max: number;
      const start = this.i;
      if (c === '*') { min = 0; max = Infinity; this.i++; }
      else if (c === '+') { min = 1; max = Infinity; this.i++; }
      else if (c === '?') { min = 0; max = 1; this.i++; }
      else if (c === '{') {
        const m = /^\{(\d*)(?:(,)(\d*))?\}/.exec(this.s.slice(this.i, this.i + 24));
        if (!m || (!m[1] && !m[3] && !m[2])) return x;
        if (!m[1] && !m[2]) return x;
        min = Number(m[1] || 0);
        max = m[2] ? (m[3] ? Number(m[3]) : Infinity) : min;
        if (max < min) this.fail('min repeat greater than max repeat');
        this.i += m[0].length;
      } else return x;
      if (!first) { this.i = start; this.fail('multiple repeat'); }
      if (x.t === 'at') this.fail('nothing to repeat');
      const lazy = this.s[this.i] === '?';
      if (lazy) this.i++;
      else if (this.s[this.i] === '+') this.fail('possessive quantifiers are not supported');
      x = { t: 'rep', x, min, max, lazy };
    }
  }

  atom(): Node | null {
    const c = this.s[this.i++];
    switch (c) {
      case '.': return { t: 'set', f: this.has(FLAGS.S) ? () => true : (k) => k !== 10 };
      case '^': return { t: 'at', k: this.has(FLAGS.M) ? 'mbol' : 'bol' };
      case '$': return { t: 'at', k: this.has(FLAGS.M) ? 'meol' : 'eol' };
      case '[': return { t: 'set', f: this.set() };
      case '(': return this.group();
      case '\\': return this.escape();
      case '*': case '+': case '?': this.i--; return this.fail('nothing to repeat');
      default: return { t: 'char', c: c.charCodeAt(0), ic: this.has(FLAGS.I) };
    }
  }

  group(): Node | null {
    let cap = -1;
    let look: { neg: boolean; behind: boolean } | null = null;
    const saved = this.flags; // (?i:...) applies only inside the group
    if (this.s[this.i] === '?') {
      const rest = this.s.slice(this.i + 1, this.i + 80);
      let m: RegExpExecArray | null;
      if (rest[0] === ':') this.i += 2;
      else if (rest[0] === '=' || rest[0] === '!') { look = { neg: rest[0] === '!', behind: false }; this.i += 2; }
      else if (rest.startsWith('<=') || rest.startsWith('<!')) { look = { neg: rest[1] === '!', behind: true }; this.i += 3; }
      else if ((m = /^P<([A-Za-z_]\w*)>/.exec(rest))) {
        if (this.names.has(m[1])) this.fail(`redefinition of group name '${m[1]}'`);
        cap = ++this.groups;
        this.names.set(m[1], cap);
        this.i += 1 + m[0].length;
      } else if ((m = /^P=([A-Za-z_]\w*)\)/.exec(rest))) {
        const n = this.names.get(m[1]);
        if (n === undefined) this.fail(`unknown group name '${m[1]}'`);
        this.i += 1 + m[0].length;
        return { t: 'ref', n: n! };
      } else if (rest[0] === '#') { while (this.i < this.s.length && this.s[this.i] !== ')') this.i++; this.i++; return null; }
      else if ((m = /^([aimsux]*)(?:-([imsx]+))?([:)])/.exec(rest))) {
        for (const f of m[1]) this.flags |= FLAGS[f.toUpperCase() as keyof typeof FLAGS];
        for (const f of m[2] ?? '') this.flags &= ~FLAGS[f.toUpperCase() as keyof typeof FLAGS];
        this.i += 1 + m[0].length;
        if (m[3] === ')') return null;
      } else this.fail('unknown extension');
    } else cap = ++this.groups;
    if (cap > 0) this.open.add(cap);
    const x = this.alt();
    if (this.s[this.i] !== ')') this.fail('missing ), unterminated subpattern');
    this.i++;
    this.open.delete(cap);
    this.flags = saved;
    if (look) return { t: 'look', x, ...look };
    return cap > 0 ? { t: 'cap', n: cap, x } : { t: 'seq', xs: [x] };
  }

  escape(): Node {
    const c = this.s[this.i++];
    if (c === undefined) this.fail('bad escape (end of pattern)');
    switch (c) {
      case 'b': return { t: 'at', k: 'b' };
      case 'B': return { t: 'at', k: 'B' };
      case 'A': return { t: 'at', k: 'A' };
      case 'Z': return { t: 'at', k: 'Z' };
    }
    const cls = CLASS[c];
    if (cls) return { t: 'set', f: cls };
    if (c >= '1' && c <= '9') {
      let n = Number(c);
      if (/\d/.test(this.s[this.i] ?? '')) n = n * 10 + Number(this.s[this.i++]);
      if (n > this.groups) this.fail(`invalid group reference ${n}`);
      if (this.open.has(n)) this.fail('cannot refer to an open group');
      return { t: 'ref', n };
    }
    return { t: 'char', c: this.charEscape(c), ic: this.has(FLAGS.I) };
  }

  charEscape(c: string): number {
    const simple: Record<string, number> = { n: 10, t: 9, r: 13, f: 12, v: 11, a: 7, 0: 0 };
    if (c in simple) return simple[c];
    if (c === 'x' || c === 'u') {
      const len = c === 'x' ? 2 : 4;
      const h = this.s.slice(this.i, this.i + len);
      if (!/^[0-9a-fA-F]+$/.test(h) || h.length < len) this.fail(`incomplete escape \\${c}${h}`);
      this.i += len;
      return parseInt(h, 16);
    }
    if (/[a-zA-Z]/.test(c)) this.fail(`bad escape \\${c}`);
    return c.charCodeAt(0);
  }

  set(): CharTest {
    const neg = this.s[this.i] === '^';
    if (neg) this.i++;
    const singles = new Set<number>();
    const ranges: [number, number][] = [];
    const tests: CharTest[] = [];
    const item = (): number | CharTest => {
      const c = this.s[this.i++];
      if (c !== '\\') return c.charCodeAt(0);
      const e = this.s[this.i++];
      if (e === undefined) this.fail('unterminated character set');
      if (e === 'b') return 8;
      return CLASS[e] ?? this.charEscape(e);
    };
    for (let first = true; ; first = false) {
      if (this.i >= this.s.length) this.fail('unterminated character set');
      if (this.s[this.i] === ']' && !first) { this.i++; break; }
      const a = item();
      if (this.s[this.i] === '-' && this.s[this.i + 1] !== undefined && this.s[this.i + 1] !== ']') {
        this.i++;
        const b = item();
        if (typeof a !== 'number' || typeof b !== 'number' || b < a) this.fail('bad character range');
        ranges.push([a, b]);
      } else if (typeof a === 'number') singles.add(a);
      else tests.push(a);
    }
    const icase = this.has(FLAGS.I);
    const base: CharTest = (c) => singles.has(c) || ranges.some((r) => c >= r[0] && c <= r[1]) || tests.some((t) => t(c));
    const f: CharTest = icase ? (c) => { const s = String.fromCharCode(c); return base(c) || base(s.toLowerCase().charCodeAt(0)) || base(s.toUpperCase().charCodeAt(0)); } : base;
    return neg ? (c) => !f(c) : f;
  }
}
const CLASS: Record<string, CharTest | undefined> = {
  __proto__: null as never,
  d: isDigit, D: (c) => !isDigit(c), w: isWord, W: (c) => !isWord(c), s: isSpace, S: (c) => !isSpace(c),
};

/** Fixed width of a lookbehind body, or an error. */
function width(n: Node): number {
  switch (n.t) {
    case 'char': case 'set': return 1;
    case 'seq': return n.xs.reduce((a, x) => a + width(x), 0);
    case 'cap': return width(n.x);
    case 'at': case 'look': return 0;
    case 'alt': { const w = n.xs.map(width); if (w.every((x) => x === w[0])) return w[0]; break; }
    case 'rep': if (n.min === n.max) return n.min * width(n.x); break;
  }
  throw new RegexError('look-behind requires fixed-width pattern');
}
function canBeEmpty(n: Node): boolean {
  switch (n.t) {
    case 'char': case 'set': return false;
    case 'seq': return n.xs.every(canBeEmpty);
    case 'alt': return n.xs.some(canBeEmpty);
    case 'cap': return canBeEmpty(n.x);
    case 'rep': return n.min === 0 || canBeEmpty(n.x);
    default: return true;
  }
}

export function compileRegex(source: string, flags: number): Program {
  if (source.length > 10_000) throw new RegexError('pattern is too long');
  const p = new RegexParser(source, flags);
  const tree = p.alt();
  if (p.i < source.length) p.fail('unbalanced parenthesis');
  const insts: Inst[] = [];
  let regs = (p.groups + 1) * 2;
  const icase = (p.flags & FLAGS.I) !== 0;
  const emit = (op: I, x = 0, y = 0, f: CharTest | null = null, at: AtKind | null = null) => {
    if (insts.length > MAX_PROGRAM) throw new RegexError('pattern expands to too many states');
    insts.push({ op, x, y, f, at });
    return insts.length - 1;
  };
  const gen = (n: Node) => {
    switch (n.t) {
      case 'char': if (n.ic) emit(I.ICHAR, lower(n.c)); else emit(I.CHAR, n.c); break;
      case 'set': emit(I.SET, 0, 0, n.f); break;
      case 'seq': n.xs.forEach(gen); break;
      case 'cap': emit(I.SAVE, n.n * 2); gen(n.x); emit(I.SAVE, n.n * 2 + 1); break;
      case 'ref': emit(I.REF, n.n); break;
      case 'at': emit(I.AT, 0, 0, null, n.k); break;
      case 'look': {
        const at = emit(I.LOOK, 0, n.behind ? width(n.x) : -1);
        if (n.neg) insts[at].f = () => true; // marks negation
        gen(n.x);
        emit(I.MATCH);
        insts[at].x = insts.length;
        break;
      }
      case 'alt': {
        const ends: number[] = [];
        n.xs.forEach((x, i) => {
          if (i === n.xs.length - 1) { gen(x); return; }
          const s = emit(I.SPLIT);
          insts[s].x = insts.length;
          gen(x);
          ends.push(emit(I.JMP));
          insts[s].y = insts.length;
        });
        for (const e of ends) insts[e].x = insts.length;
        break;
      }
      case 'rep': {
        for (let i = 0; i < n.min; i++) gen(n.x);
        const split = () => emit(I.SPLIT);
        const aim = (s: number, body: number, out: number) => { insts[s].x = n.lazy ? out : body; insts[s].y = n.lazy ? body : out; };
        if (n.max === Infinity) {
          const guard = canBeEmpty(n.x) ? regs++ : -1;
          const s = split();
          const body = insts.length;
          if (guard >= 0) emit(I.MARK, guard);
          gen(n.x);
          if (guard >= 0) emit(I.CHECK, guard);
          emit(I.JMP, s);
          aim(s, body, insts.length);
        } else {
          const ss: [number, number][] = [];
          for (let i = n.min; i < n.max; i++) { const s = split(); ss.push([s, insts.length]); gen(n.x); }
          for (const [s, body] of ss) aim(s, body, insts.length);
        }
        break;
      }
    }
  };
  gen(tree);
  emit(I.MATCH);
  return { insts, groups: p.groups, names: p.names, regs, icase };
}

export function programOf(p: PyPattern): Program { return (p.prog ??= compileRegex(p.source, p.flags)) as Program; }

function at(k: AtKind, s: string, i: number): boolean {
  switch (k) {
    case 'bol': case 'A': return i === 0;
    case 'Z': return i === s.length;
    case 'eol': return i === s.length || (i === s.length - 1 && s[i] === '\n');
    case 'mbol': return i === 0 || s[i - 1] === '\n';
    case 'meol': return i === s.length || s[i] === '\n';
    default: {
      const a = i > 0 && isWord(s.charCodeAt(i - 1));
      const b = i < s.length && isWord(s.charCodeAt(i));
      return (a !== b) === (k === 'b');
    }
  }
}

/** Runs the program at one start position. Returns the register file on success. */
function exec(vm: VM, p: Program, s: string, start: number, pc0: number, regs0: number[], full: boolean, notEmpty = false): number[] | null {
  const { insts } = p;
  // Each saved alternative is (pc, position, registers); register files are copied on write.
  const stack: (number | number[])[] = [];
  let high = 3072;
  let pc = pc0; let i = start; let regs = regs0;
  let steps = 0;
  for (;;) {
    if (++steps === 256) { vm.charge(64); steps = 0; }
    const x = insts[pc];
    let ok = true;
    switch (x.op) {
      case I.CHAR: ok = i < s.length && s.charCodeAt(i) === x.x; i++; pc++; break;
      case I.ICHAR: ok = i < s.length && lower(s.charCodeAt(i)) === x.x; i++; pc++; break;
      case I.SET: ok = i < s.length && x.f!(s.charCodeAt(i)); i++; pc++; break;
      case I.SPLIT:
        stack.push(x.y, i, regs);
        if (stack.length > high) { vm.alloc(high * 8); high *= 2; if (high > 1 << 26) throw new LimitError('memory', 'regular expression backtracking stack is too large'); }
        pc = x.x;
        break;
      case I.JMP: pc = x.x; break;
      case I.SAVE: case I.MARK: regs = regs.slice(); regs[x.x] = i; pc++; break;
      case I.CHECK: ok = regs[x.x] !== i; pc++; if (!ok) { ok = true; pc++; } break;
      case I.AT: ok = at(x.at!, s, i); pc++; break;
      case I.REF: {
        const a = regs[x.x * 2]; const b = regs[x.x * 2 + 1];
        if (a < 0 || b < 0) { ok = false; break; }
        const t = s.slice(a, b);
        const u = s.slice(i, i + t.length);
        steps += t.length >> 4;
        if (steps >= 256) steps = 255;
        ok = u === t || (p.icase && u.toLowerCase() === t.toLowerCase());
        i += t.length;
        pc++;
        break;
      }
      case I.LOOK: {
        const from = x.y >= 0 ? i - x.y : i;
        const r = from < 0 ? null : exec(vm, p, s, from, pc + 1, regs, false);
        ok = (r !== null) !== (x.f !== null);
        if (ok && r) regs = r;
        pc = x.x;
        break;
      }
      case I.MATCH:
        if ((full && i !== s.length) || (notEmpty && i === start)) { ok = false; break; }
        vm.charge(1 + (steps >> 2));
        regs = regs.slice();
        regs[1] = i;
        return regs;
    }
    if (!ok) {
      if (!stack.length) { vm.charge(1 + (steps >> 2)); return null; }
      regs = stack.pop() as number[];
      i = stack.pop() as number;
      pc = stack.pop() as number;
    }
  }
}

/** Searches from `pos`; `anchored` tries only that position; `mustAdvance` rejects an empty match there. Returns [start, end, g1start, g1end, ...] with -1 for unset groups. */
export function search(vm: VM, pat: PyPattern, s: string, pos: number, anchored: boolean, full = false, mustAdvance = false): number[] | null {
  const p = programOf(pat);
  const regs = new Array<number>(p.regs).fill(-1);
  const first = p.insts[0];
  for (let i = pos; i <= s.length; i++) {
    if (!anchored && first.op === I.CHAR) { // skip ahead to a possible first character
      const j = s.indexOf(String.fromCharCode(first.x), i);
      vm.charge(((j < 0 ? s.length : j) - i) >> 6);
      if (j < 0) return null;
      i = j;
    }
    regs[0] = i;
    const r = exec(vm, p, s, i, 0, regs, full, mustAdvance && i === pos);
    if (r) { r.length = (p.groups + 1) * 2; return r; }
    if (anchored) return null;
  }
  return null;
}
