import { describe, expect, test } from 'vitest';
import { Float, type Options, PySyntaxError, Sandbox } from '../src/index.ts';

const run = (src: string, o?: Options) => Sandbox.create(src, o).run();
const value = (src: string, o?: Options) => { const r = run(src, o); if (r.status !== 'done') throw new Error(JSON.stringify(r)); return r.value; };

describe('external calls', () => {
  test('pause with converted arguments and resume with a value', () => {
    const sb = Sandbox.create("r = fetch('u', n=[1, 2.5, None])\nr['k'] + 1", { externals: ['fetch'] });
    expect(sb.run()).toMatchObject({ status: 'call', name: 'fetch', args: ['u'], kwargs: { n: [1, 2.5, null] } });
    expect(sb.resume({ k: 41 })).toMatchObject({ status: 'done', value: 42 });
  });
  test('can fail with an exception the program catches', () => {
    const sb = Sandbox.create("try: f()\nexcept ValueError as e: m = str(e)\nm", { externals: ['f'] });
    sb.run();
    expect(sb.fail('ValueError', 'nope')).toMatchObject({ status: 'done', value: 'nope' });
  });
  test('an uncaught host failure ends the program', () => {
    const sb = Sandbox.create('f()', { externals: ['f'] });
    sb.run();
    expect(sb.fail('TimeoutError', 'slow')).toMatchObject({ status: 'error', error: { type: 'TimeoutError', message: 'slow', line: 1 } });
  });
  test('work from inside map, sorted keys, generators and methods', () => {
    const sb = Sandbox.create('class A:\n    def m(self, x): return f(x)\ndef g():\n    for i in range(2): yield f(i)\n[list(map(f, [1, 2])), sorted([1, 2], key=lambda v: f(v)), list(g()), A().m(5)]', { externals: ['f'] });
    let r = sb.run(); let calls = 0;
    while (r.status === 'call') { calls++; r = sb.resume(-(r.args[0] as number)); }
    expect(r).toMatchObject({ status: 'done', value: [[-1, -2], [2, 1], [0, -1], -5] });
    expect(calls).toBe(7);
  });
  test('are refused where native code is waiting, with an explanation', () => {
    const src = 'class A:\n    def __eq__(self, o): return f()\n[A()].index(3)';
    expect(run(src, { externals: ['f'] })).toMatchObject({ status: 'error', error: { type: 'RuntimeError', message: expect.stringContaining('cannot be paused') } });
  });
  test('misuse of the API is reported', () => {
    const sb = Sandbox.create('f()', { externals: ['f'] });
    expect(() => sb.resume(1)).toThrow('no external call');
    sb.run();
    expect(() => sb.run()).toThrow('waiting');
  });
});

describe('host values', () => {
  test('inputs arrive with Python types', () => {
    expect(value('[type(x).__name__ for x in (a, b, c, d, e, f)]', { inputs: { a: 1, b: 1.5, c: new Float(1), d: 2n ** 70n, e: [1], f: { k: null } } })).toEqual(['int', 'float', 'float', 'int', 'list', 'dict']);
  });
  test('a __proto__ key stays data in both directions', () => {
    const v = value("d = {'__proto__': {'polluted': 1}}\nd") as Record<string, unknown>;
    expect(Object.keys(v)).toEqual(['__proto__']);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(value('list(x)', { inputs: { x: JSON.parse('{"__proto__": 1}') } })).toEqual(['__proto__']);
  });
  test('values are copies', () => {
    const x = [1];
    const sb = Sandbox.create('x.append(2)\nx', { inputs: { x } });
    expect(sb.run()).toMatchObject({ value: [1, 2] });
    expect(x).toEqual([1]);
  });
});

describe('metering', () => {
  test('is deterministic and independent of slicing', () => {
    const src = 't = 0\nfor i in range(500): t += sum([i, 1])\nt';
    const a = Sandbox.create(src); a.run();
    const b = Sandbox.create(src); while (b.run(17).status === 'paused');
    expect(b.steps).toBe(a.steps);
  });
  test('memory limit counts live data, not total allocation', () => {
    const limits = { maxMemory: 2 << 20 };
    expect(run('for i in range(2000): x = [i] * 1000', { limits })).toMatchObject({ status: 'done' });
    expect(run('l = []\nfor i in range(2000): l.append([i] * 1000)', { limits })).toMatchObject({ status: 'limit', limit: 'memory' });
  });
  test('a string shared many times is counted once', () => {
    expect(run("s = 'x' * 100000\nl = [s] * 1000\nfor i in range(300): t = [0] * 1000", { limits: { maxMemory: 1 << 20 } })).toMatchObject({ status: 'done' });
  });
  test('limits cannot be caught by the program', () => {
    expect(run('while True:\n    try:\n        while True: pass\n    except BaseException: pass\n    finally: pass', { limits: { maxSteps: 5000 } })).toMatchObject({ status: 'limit', limit: 'steps' });
  });
  test('bad limits are rejected', () => { expect(() => run('1', { limits: { maxSteps: Infinity } })).toThrow('maxSteps'); });
});

test('sandboxes in one process are isolated', () => {
  run("import collections\nclass X(collections.deque): pass\nX.append = None\nmath = 5\nprint = 1");
  expect(value('from collections import deque\nd = deque([1])\nd.append(2)\nlist(d)')).toEqual([1, 2]);
});

describe('errors', () => {
  test('tracebacks name lines and functions', () => {
    const r = run('def f(x):\n    return 1 / x\n\ndef g():\n    f(0)\ng()');
    expect(r.status === 'error' && r.error.traceback).toBe('Traceback (most recent call last):\n  File "<program>", line 6, in <module>\n  File "<program>", line 5, in g\n  File "<program>", line 2, in f\nZeroDivisionError: division by zero');
  });
  test('syntax errors carry a line', () => {
    for (const [src, line, msg] of [['x = 1\nif x\n  y', 2, "expected ':'"], ['a = (1,\n', 2, 'never closed'], ['async def f(): pass', 1, 'not supported'], ['def f():\nreturn 1', 2, 'indented block'], ['break', 1, 'outside loop']] as const) {
      try { Sandbox.create(src); expect.unreachable(); } catch (e) { expect(e).toBeInstanceOf(PySyntaxError); expect((e as PySyntaxError).message).toContain(msg); expect((e as PySyntaxError).line).toBe(line); }
    }
  });
  test('unsupported features say so instead of misbehaving', () => {
    for (const src of ['class A(dict): pass', 'class A:\n    def __new__(cls): pass', 'class A:\n    def __hash__(self): return 1\n{A()}']) {
      expect(run(src)).toMatchObject({ status: 'error', error: { type: 'TypeError', message: expect.stringMatching(/not support/) } });
    }
  });
});
