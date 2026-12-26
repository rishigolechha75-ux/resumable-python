import { describe, expect, test } from 'vitest';
import { Sandbox, seal, SnapshotError, unseal } from '../src/index.ts';

/** Saves and restores before every single instruction. */
function everyStep(src: string) {
  let sb = Sandbox.create(src);
  let n = 0;
  for (;;) {
    const r = sb.run(1);
    if (r.status !== 'paused') return { r, n };
    sb = Sandbox.restore(sb.snapshot());
    n++;
  }
}

describe('restoring at every instruction', () => {
  const cases: Record<string, string> = {
    'try/finally and handled exceptions': `
out = []
for i in range(3):
    try:
        try: {}[i]
        finally: out.append('f')
    except KeyError as e:
        try: raise ValueError(i)
        except ValueError as v: out.append((repr(v), repr(v.__context__)))
out`,
    'generators, yield from and send': `
def a():
    x = yield 1
    try: yield x
    finally: log.append('closed')
def b():
    r = yield from a()
    yield 'end'
log = []
g = b()
[next(g), g.send(5), next(g), log]`,
    'cycles and shared references': `
a = [1]; a.append(a); d = {'a': a, 'b': a}
d['a'][0] = 2
[d['b'][0], a[1] is a, d['a'] is d['b']]`,
    'dict iteration over deleted slots': `
d = {i: i for i in range(8)}
del d[0], d[1], d[4]
out = []
for k in d:
    out.append(k)
    d[k] = -k
[out, list(d.items())]`,
    'classes, super, properties and closures': `
def make(n):
    class A:
        def __init__(self): self.v = n
        @property
        def p(self): return self.v + n
    class B(A):
        def __init__(self): super().__init__(); self.v += 1
    return B
x = make(5)()
[x.p, type(x).__name__, [c.__name__ for c in type(x).__mro__][:2]]`,
    'user callbacks inside sorted, map and min': `
def key(x): return -x
[sorted([3, 1, 2], key=key), list(map(key, [1, 2])), min([3, 1], key=key), sum(key(i) for i in range(4))]`,
    'identity keys, big ints and floats': `
class K: pass
k = K()
d = {k: 1, (k, 2): 2, 1.5: 3, 2**70: 4, None: 5, float('inf'): -0.0}
[d[k], d[(k, 2)], d[1.5], d[2**70], d[None], str(d[float('inf')]), k in d]`,
    'context managers': `
log = []
class C:
    def __enter__(self): log.append('in'); return 7
    def __exit__(self, t, e, tb): log.append(str(e)); return True
with C() as v:
    log.append(v)
    raise ValueError('x')
log`,
  };
  for (const [name, src] of Object.entries(cases)) {
    test(name, () => {
      const whole = Sandbox.create(src).run();
      expect(whole.status).toBe('done');
      const { r, n } = everyStep(src);
      expect(r).toEqual(whole);
      expect(n).toBeGreaterThan(30);
    });
  }
});

test('a snapshot can be taken before the first step and after the last', () => {
  const sb = Sandbox.restore(Sandbox.create('x = 1\nx + 1').snapshot());
  expect(sb.run()).toMatchObject({ status: 'done', value: 2 });
  expect(() => Sandbox.restore(sb.snapshot()).run()).toThrow('already finished');
});

test('one snapshot can be resumed many times independently', () => {
  const sb = Sandbox.create('log = [1]\nlog.append(ask())\nlog', { externals: ['ask'] });
  sb.run();
  const s = sb.snapshot();
  expect([10, 20].map((v) => Sandbox.restore(s).resume(v))).toMatchObject([{ value: [1, 10] }, { value: [1, 20] }]);
});

test('limits carry over: a restored program cannot reset its budget', () => {
  let sb = Sandbox.create('while True: pass', { limits: { maxSteps: 1000 } });
  let r = sb.run(100);
  let hops = 0;
  while (r.status === 'paused') { sb = Sandbox.restore(sb.snapshot()); r = sb.run(100); hops++; }
  expect(r).toMatchObject({ status: 'limit', limit: 'steps' });
  expect(hops).toBeLessThan(11);
});

test('malformed snapshots are rejected', () => {
  const good = Sandbox.create('1').snapshot();
  expect(() => Sandbox.restore('nope')).toThrow(SnapshotError);
  expect(() => Sandbox.restore('{}')).toThrow(SnapshotError);
  expect(() => Sandbox.restore(good.replace('"version":1', '"version":99'))).toThrow('version 99');
  const doc = JSON.parse(good);
  doc.nodes = doc.nodes.slice(0, 1);
  expect(() => Sandbox.restore(JSON.stringify(doc))).toThrow(SnapshotError);
});

test('sealed snapshots detect tampering and wrong keys', () => {
  const s = Sandbox.create('1 + 1').snapshot();
  const b = seal(s, 'key');
  expect(unseal(b, 'key')).toBe(s);
  expect(() => unseal(b, 'other')).toThrow('signature');
  b[b.length - 1] ^= 1;
  expect(() => unseal(b, 'key')).toThrow('signature');
  expect(() => unseal(Buffer.from('junk'), 'key')).toThrow('not a snapshot');
});
