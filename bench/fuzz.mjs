// Differential fuzzing: random programs are run here and in CPython and must
// print the same text and end with the same exception, message included.
import { pathToFileURL } from 'node:url';

/** Small deterministic PRNG (mulberry32). */
export function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

export function generate(seed) {
  const r = rng(seed);
  const n = (k) => Math.floor(r() * k);
  const pick = (xs) => xs[n(xs.length)];
  const lines = [];
  let ind = 0;
  let uid = 0;
  const emit = (s) => lines.push('    '.repeat(ind) + s);
  const block = (f) => { ind++; const k = lines.length; f(); if (lines.length === k) emit('pass'); ind--; };

  const INTS = ['0', '1', '2', '3', '-1', '7', '10', '-5', '255', '4096', '2**31', '10**18', '-(3**40)', 'True'];
  const FLOATS = ['0.0', '1.5', '-2.25', '0.1', '3.0', '1e20', '1e-7', '123456.789', '2.675'];
  const STRS = ["''", "'a'", "'abc'", "'Hello, World'", "'  pad '", "'a,b,,c'", "'it\\'s'", "'x\\ny'", "'éß'", "'123'", "'aXbXc'"];
  let vars = { int: ['a', 'b'], float: ['f'], str: ['s'], list: ['xs'], dict: ['d'] };
  let funcs = [];

  function int(d) {
    if (d <= 0) return r() < 0.6 ? pick(vars.int) : pick(INTS);
    switch (n(22)) {
      case 0: case 1: case 2: case 3: return `(${int(d - 1)} ${pick(['+', '-', '*'])} ${int(d - 1)})`;
      case 4: return `(${int(d - 1)} ${pick(['//', '%'])} ${int(d - 1)})`;
      case 5: return `(${int(d - 1)} ${pick(['&', '|', '^'])} ${int(d - 1)})`;
      case 6: return `(${int(d - 1)} ${pick(['<<', '>>'])} ${n(70)})`;
      case 7: return `len(${pick([str, list, dict])(d - 1)})`;
      case 8: return `${list(d - 1)}[${int(0)}]`;
      case 9: return `sum(${list(d - 1)})`;
      case 10: return `${dict(d - 1)}.get(${str(d - 1)}, ${int(d - 1)})`;
      case 11: return `(${int(d - 1)} if ${bool(d - 1)} else ${int(d - 1)})`;
      case 12: return `abs(${int(d - 1)})`;
      case 13: return `${pick(['min', 'max'])}(${int(d - 1)}, ${int(d - 1)})`;
      case 14: return `int(${pick([str, float])(d - 1)})`;
      case 15: return `${str(d - 1)}.${pick(['find', 'count'])}(${str(0)})`;
      case 16: return funcs.length ? `${pick(funcs)}(${int(d - 1)}, ${int(d - 1)})` : int(d - 1);
      case 17: return `round(${float(d - 1)})`;
      case 18: return `(${pick(['-', '~', '+'])}${int(d - 1)})`;
      case 19: return `${pick(['min', 'max'])}(${list(d - 1)}, key=lambda v: ${pick(['-v', 'v % 3', 'str(v)'])}, default=${int(0)})`;
      case 20: return `(${int(d - 1)} ** ${n(6)})`;
      default: return `hash(${int(d - 1)})`;
    }
  }
  function float(d) {
    if (d <= 0) return r() < 0.5 ? pick(vars.float) : pick(FLOATS);
    switch (n(8)) {
      case 0: case 1: return `(${float(d - 1)} ${pick(['+', '-', '*'])} ${pick([float, int])(d - 1)})`;
      case 2: return `(${pick([int, float])(d - 1)} / ${pick([int, float])(d - 1)})`;
      case 3: return `(${float(d - 1)} ${pick(['//', '%'])} ${pick([float, int])(d - 1)})`;
      case 4: return `round(${float(d - 1)}, ${n(5) - 1})`;
      case 5: return `float(${pick([int, str])(d - 1)})`;
      case 6: return `sum([${float(d - 1)}, ${float(d - 1)}, ${int(0)}])`;
      default: return `(-${float(d - 1)})`;
    }
  }
  function str(d) {
    if (d <= 0) return r() < 0.5 ? pick(vars.str) : pick(STRS);
    switch (n(17)) {
      case 0: case 1: return `(${str(d - 1)} + ${str(d - 1)})`;
      case 2: return `(${str(d - 1)} * ${n(4)})`;
      case 3: return `str(${any(d - 1)})`;
      case 4: return `repr(${any(d - 1)})`;
      case 5: return `${str(d - 1)}.${pick(['upper', 'lower', 'title', 'strip', 'swapcase', 'capitalize'])}()`;
      case 6: return `${str(d - 1)}[${pick(['', int(0)])}:${pick(['', int(0)])}${pick(['', ':-1', ':2'])}]`;
      case 7: return `f"{(${int(d - 1)}):${pick(['d', '>8', '05d', 'x', ',', '+d', '^9', 'b'])}}|{(${any(0)})!r}"`;
      case 8: return `f"{(${float(d - 1)}):${pick(['.2f', '.3e', 'g', '10.1f', '.0f', '%', ',.2f', ''])}}"`;
      case 9: return `${str(d - 1)}.replace(${str(0)}, ${str(0)})`;
      case 10: return `${pick(["','", "''", "'-'"])}.join(str(q) for q in ${list(d - 1)})`;
      case 11: return `'%s|%5d|%-4s|%.2f' % (${any(0)}, ${pick(vars.int)} % 1000, ${str(0)}, ${pick(['1.5', '2.675', 'f'])})`;
      case 12: return `${str(d - 1)}.${pick(['ljust', 'rjust', 'center', 'zfill'])}(${n(14)})`;
      case 13: return `'{0}-{1:>6}-{k!r}'.format(${any(0)}, ${str(0)}, k=${any(0)})`;
      case 14: return `${str(d - 1)}[${int(0)}]`;
      case 15: return `re.sub(r'${pick(['\\d', '[a-c]+', '(\\w)(\\w)', 'x*', '^.', '\\b'])}', '${pick(['-', '', '<\\\\g<0>>'])}', ${str(d - 1)})`;
      default: return `type(${any(d - 1)}).__name__`;
    }
  }
  function list(d) {
    if (d <= 0) return r() < 0.6 ? pick(vars.list) : pick(['[]', '[3, 1, 2]', '[0]', 'list(range(5))']);
    switch (n(13)) {
      case 0: return `[${Array.from({ length: n(4) }, () => int(d - 1)).join(', ')}]`;
      case 1: case 2: return `[${int(1).replace(/\ba\b/g, 'q')} for q in ${list(d - 1)}${pick(['', ' if q % 2', ' if q > 1'])}]`;
      case 3: return `(${list(d - 1)} + ${list(d - 1)})`;
      case 4: return `sorted(${list(d - 1)}${pick(['', ', reverse=True', ', key=lambda v: (v % 3, v)', ', key=str'])})`;
      case 5: return `${list(d - 1)}[${pick(['', int(0)])}:${pick(['', int(0)])}${pick(['', ':-1', ':2', ':-2'])}]`;
      case 6: return `list(${pick(['reversed', 'set', 'tuple'])}(${list(d - 1)}))`.replace(/^list\(set/, 'sorted(set');
      case 7: return `list(${dict(d - 1)}.values())`;
      case 8: return `list(map(lambda v: ${pick(['v + 1', '-v', 'v * v', 'v // 2'])}, ${list(d - 1)}))`;
      case 9: return `[p * q for p, q in zip(${list(d - 1)}, ${list(d - 1)})]`;
      case 10: return `[i + v for i, v in enumerate(${list(d - 1)}, ${n(3)})]`;
      case 11: return `(${list(d - 1)} * ${n(3)})`;
      default: return `list(filter(lambda v: ${pick(['v', 'v > 2', 'v % 2 == 0'])}, ${list(d - 1)}))`;
    }
  }
  function dict(d) {
    if (d <= 0) return r() < 0.7 ? pick(vars.dict) : pick(['{}', "{'k': 1, 'a': 2}"]);
    switch (n(5)) {
      case 0: return `{str(q): q for q in ${list(d - 1)}}`;
      case 1: return `{**${dict(d - 1)}, ${str(0)}: ${int(d - 1)}}`;
      case 2: return `dict(zip(${str(d - 1)}, ${list(d - 1)}))`;
      case 3: return `(${dict(d - 1)} | ${dict(d - 1)})`;
      default: return `{${str(0)}: ${int(d - 1)}, ${str(0)}: ${int(d - 1)}}`;
    }
  }
  function bool(d) {
    if (d <= 0) return pick(['True', 'False', 'a > b', 'not xs', 'a == 1']);
    switch (n(8)) {
      case 0: case 1: return `(${int(d - 1)} ${pick(['<', '<=', '==', '!=', '>', '>='])} ${pick([int, float])(d - 1)})`;
      case 2: return `(${bool(d - 1)} ${pick(['and', 'or'])} ${bool(d - 1)})`;
      case 3: return `(not ${any(d - 1)})`;
      case 4: return `(${int(d - 1)} ${pick(['in', 'not in'])} ${list(d - 1)})`;
      case 5: return `(${str(d - 1)} ${pick(['<', '==', 'in'])} ${str(d - 1)})`;
      case 6: return `(${int(d - 1)} < ${int(d - 1)} <= ${int(d - 1)})`;
      default: return `${pick(['any', 'all'])}(q > ${n(4)} for q in ${list(d - 1)})`;
    }
  }
  const TYPES = { int, float, str, list, dict };
  function any(d) { return r() < 0.04 ? pick(['None', '(1, 2)', '(1,)', '()', 'range(3)', "{'z'}", '[None, [1.0]]', 'int', 'len']) : TYPES[pick(Object.keys(TYPES))](d); }

  const EXC = ['ValueError', 'KeyError', 'IndexError', 'ZeroDivisionError', 'TypeError', '(ValueError, TypeError)', 'ArithmeticError', 'LookupError', 'Exception'];
  /** ctx: whether break/continue, return and yield are allowed here. */
  function stmt(d, ctx) {
    const k = n(27);
    if (k < 6 || d <= 0) {
      const t = pick(Object.keys(TYPES));
      const v = pick(vars[t]);
      if (r() < 0.25 && t !== 'dict') emit(`${v} ${t === 'str' || t === 'list' ? '+=' : pick(['+=', '-=', '*='])} ${TYPES[t](1)}`);
      else emit(`${v} = ${TYPES[t](d > 0 ? 2 : 1)}`);
      // Keep values small: repeated squaring or doubling would make CPython, which has no limits, run for minutes.
      if (t === 'int') emit(`if abs(${v}) > 1 << 200: ${v} %= 1000003`);
      else if (t === 'str' || t === 'list') emit(`${v} = ${v}[:60]`);
      return;
    }
    if (k < 10) { emit(`print(${Array.from({ length: 1 + n(3) }, () => any(2)).join(', ')})`); return; }
    switch (k) {
      case 10: case 11: emit(`if ${bool(2)}:`); block(() => body(d - 1, ctx)); if (r() < 0.5) { emit('else:'); block(() => body(d - 1, ctx)); } return;
      case 12: case 13: {
        const v = pick(vars.int);
        emit(`for ${v} in ${pick([`range(${n(5)})`, `${list(1)}[:4]`])}:`);
        block(() => { emit('tick()'); body(d - 1, { ...ctx, loop: true }); });
        if (r() < 0.3) { emit('else:'); block(() => body(d - 1, ctx)); }
        return;
      }
      case 14: { const c = `w${uid++}`; emit(`${c} = 0`); emit(`while ${c} < ${1 + n(4)}:`); block(() => { emit(`${c} += 1`); emit('tick()'); body(d - 1, { ...ctx, loop: true }); }); return; }
      case 15: case 16: case 17: {
        emit('try:'); block(() => body(d - 1, ctx));
        const fin = r() < 0.4;
        if (!fin || r() < 0.6) {
          emit(`except ${pick(EXC)} as e:`);
          block(() => { emit('print(type(e).__name__, e)'); if (r() < 0.3) body(d - 1, ctx); if (r() < 0.12) emit('raise'); });
          if (r() < 0.25) { emit('else:'); block(() => body(d - 1, ctx)); }
        }
        if (fin) { emit('finally:'); block(() => { emit(`print('fin', ${pick(vars.int)})`); body(d - 1, r() < 0.3 ? ctx : { ...ctx, loop: false, ret: false }); }); }
        return;
      }
      case 18: emit(`raise ${pick(['ValueError', 'KeyError', 'RuntimeError', 'IndexError'])}(${any(1)})${r() < 0.2 ? ' from None' : ''}`); return;
      case 19: if (ctx.loop) emit(pick(['break', 'continue'])); else emit(`print(${any(2)})`); return;
      case 20: if (ctx.ret) emit(`return ${ctx.gen ? '' : int(2)}`); else emit(`xs.append(${int(1)})`); return;
      case 21: emit(pick([`${pick(vars.list)}[${int(0)}] = ${int(1)}`, `${pick(vars.dict)}[${str(1)}] = ${int(1)}`, `${pick(vars.list)}.${pick(['append(4)', 'pop()', 'insert(1, 9)', 'reverse()', 'sort()', 'extend([7, 8])', 'remove(1)', 'clear()'])}`, `del ${pick(vars.list)}[${int(0)}]`, `${pick(vars.list)}[1:2] = ${list(1)}`])); return;
      case 22: emit(`a, *${pick(vars.list)}, b = ${list(2)}`); return;
      case 23: emit(`with Ctx(${pick(['0', '1'])}) as cm:`); block(() => body(d - 1, ctx)); return;
      case 24: if (ctx.gen) emit(r() < 0.7 ? `a = (yield ${int(1)}) or ${n(3)}` : `yield from ${list(1)}`); else emit(`p = Pt(${int(1)}, ${int(1)}); print(p, p + Pt(1, 2), p == Pt(1, 1), p < Pt(2, 2), len(p), p[0], abs(p))`); return;
      case 25: {
        const g = `g${uid++}`;
        if (ctx.nest > 0) { emit('b = a'); return; }
        emit(`def ${g}(a, b=2):`);
        const saved = vars; vars = { int: ['a', 'b'], float: ['ff'], str: ['ss'], list: ['ys'], dict: ['dd'] };
        block(() => { emit("ff, ss, ys, dd = 0.5, 'gen', [a, 1], {'q': b}"); emit('yield b'); body(d - 1, { gen: true, ret: true, loop: false, nest: 1 }); });
        vars = saved;
        emit(`print([q for _, q in zip(range(12), ${g}(${int(0)}))])`);
        return;
      }
      case 26: if (r() < 0.6) { // iterate a dict that has a hole where its first key was
        const v = pick(vars.dict); const q = pick(vars.str);
        emit(`${v}['t'] = 0; ${v}['u'] = 1; ${v}.pop(next(iter(${v})))`);
        emit(`for ${q} in ${pick([v, `${v}.keys()`])}:`);
        block(() => { emit('tick()'); emit(`print(${q}, ${v}[${q}], len(${v}))`); });
        return;
      } // otherwise fall through
      default: emit(`print(sorted({${int(1)}, ${int(1)}, ${int(1)}} ${pick(['|', '&', '-', '^'])} set(${list(1)})))`);
    }
  }
  function body(d, ctx) { for (let i = 1 + n(3); i > 0; i--) stmt(d, ctx); }

  emit(PRELUDE.trim());
  for (let i = n(3); i > 0; i--) {
    const name = `fn${uid++}`;
    const saved = vars; vars = { int: ['a', 'b'], float: ['ff'], str: ['ss'], list: ['ys'], dict: ['dd'] };
    emit(`def ${name}(a, b=${pick(INTS)}):`);
    block(() => { emit('tick()'); emit(`ff, ss, ys, dd = ${float(0).replace('ff', '1.0')}, 'loc', [b, a], {'k': a}`); body(2, { ret: true, loop: false, gen: false, nest: 0 }); emit(`return ${int(1)}`); });
    vars = saved;
    funcs.push(name);
  }
  // Most statements are guarded so that one exception does not end the program; the last ones are not.
  for (let i = 5 + n(8); i > 0; i--) {
    emit('try:');
    block(() => { emit('ticks = 0'); body(2, { ret: false, loop: false, gen: false, nest: 0 }); });
    emit('except Exception as e:');
    block(() => { emit('print(type(e).__name__, e, repr(e.__context__))'); emit("a, xs, d, s, f = 5, [4, 1, 3], {'a': 1}, 'reset', 0.5"); });
  }
  body(3, { ret: false, loop: false, gen: false, nest: 0 });
  emit('print(a, b, f, s, xs, d)');
  return lines.join('\n') + '\n';
}

const PRELUDE = `
import re
class Stop(Exception): pass
ticks = 0
def tick():
    global ticks
    ticks += 1
    if ticks > 400: raise Stop('too many ticks')
class Ctx:
    def __init__(self, swallow): self.swallow = swallow
    def __enter__(self): print('enter'); return self
    def __exit__(self, t, e, tb): print('exit', t.__name__ if t else None); return bool(self.swallow)
class Base:
    def __init__(self, x): self.x = x
    def __len__(self): return 2
class Pt(Base):
    def __init__(self, x, y):
        super().__init__(x)
        self.y = y
    def __repr__(self): return f'Pt({self.x}, {self.y})'
    def __add__(self, o): return Pt(self.x + o.x, self.y + o.y)
    def __eq__(self, o): return (self.x, self.y) == (o.x, o.y)
    def __lt__(self, o): return (self.x, self.y) < (o.x, o.y)
    def __getitem__(self, i): return (self.x, self.y)[i]
    def __abs__(self): return abs(self.x) + abs(self.y)
a, b, f, s, xs, d = 5, -3, 2.5, 'Hey you', [4, 1, 3], {'a': 1, 'b': 2}
`;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { cpython } = await import('./run_cpython.mjs');
  const { runHere, mask } = await import('./conformance.mjs');
  const { writeFileSync } = await import('node:fs');
  const out = process.argv[4];
  const from = Number(process.argv[2] ?? 0); const count = Number(process.argv[3] ?? 2000);
  const jobs = Array.from({ length: count }, (_, i) => ({ id: `s${from + i}`, src: generate(from + i) }));
  const ref = await cpython(jobs);
  let same = 0; let raised = 0; let skipped = 0; let capped = 0; let bytes = 0; const bad = [];
  for (const j of jobs) {
    const y = ref.get(j.id);
    if (y.err?.startsWith('Timeout')) { skipped++; continue; }
    const x = runHere(j.src);
    if (y.err) raised++;
    bytes += y.out.length;
    // A program that meets the documented integer-size cap legitimately diverges from there on.
    if (x.capped) { capped++; continue; }
    if (mask(x.out) === mask(y.out) && mask(x.err) === mask(y.err)) same++; else bad.push({ id: j.id, x, y });
  }
  for (const { id, x, y } of bad.slice(0, Number(process.env.SHOW ?? 10))) {
    const a = x.out.split('\n'); const b = y.out.split('\n');
    const i = b.findIndex((l, k) => l !== a[k]);
    console.log(`${id}: line ${i}\n  here:    ${JSON.stringify(a[i])} ${x.err}\n  cpython: ${JSON.stringify(b[i])} ${y.err}`);
  }
  const summary = { from, programs: count, identical: same, skippedAsTooSlowInCPython: skipped, skippedAtIntegerSizeCap: capped, mismatched: bad.length, endedWithException: raised, outputBytesCompared: bytes };
  if (out) writeFileSync(out, JSON.stringify({ ...summary, mismatches: bad.map((b) => ({ id: b.id, here: b.x.err, cpython: b.y.err })) }));
  console.log(summary);
  if (process.argv.includes('--strict') && bad.length) process.exitCode = 1;
}
