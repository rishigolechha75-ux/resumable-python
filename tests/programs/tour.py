from collections import deque, Counter, namedtuple, defaultdict
from dataclasses import dataclass, field
import re, math, json, itertools, functools, heapq
def fib(n): return n if n < 2 else fib(n-1) + fib(n-2)
print(fib(15), 2**100, 7//-2, -7%3, 1/3, 1e16, 1e-5, 0.1+0.2, 5.0)
class A:
    x = 1
    def __init__(self, a, *r, k=2, **kw): self.a, self.r, self.k, self.kw = a, r, k, kw
    @property
    def p(self): return self.a * 2
    @staticmethod
    def s(q): return q
    @classmethod
    def c(cls, v): return cls(v)
    def __repr__(self): return f"A({self.a!r}, {self.r}, {self.k}, {self.kw})"
class B(A):
    def __init__(self, a): super().__init__(a, 1, 2, z=3); self.b = [i*i for i in range(a) if i % 2]
print(B(5), B(5).p, B.c(3).b, A.s(3), isinstance(B(1), A))
def g():
    try:
        r = yield 1
        print('got', r)
        yield from [2, 3]
        return 9
    finally: print('fin')
def h():
    v = yield from g()
    print('v', v)
it = h(); print(next(it), it.send('hi'), list(it))
try:
    try: 1/0
    except ZeroDivisionError as e: raise ValueError('bad') from e
    finally: print('f')
except ValueError as e: print(repr(e), repr(e.__cause__))
P = namedtuple('P', 'x y'); p = P(1, y=2); print(p, p.x, {p: 1}[P(1,2)], {p:1}[(1,2)])
@dataclass(order=True)
class D:
    a: int
    b: list = field(default_factory=list)
    c: str = 'q'
print(D(1), D(1) == D(1), D(1) < D(2), sorted([D(3), D(1)]))
print(Counter('abracadabra').most_common(2), Counter('aab'), deque([1,2,3], maxlen=2))
print(sorted('hello world'.split(), key=lambda w: (-len(w), w)), max([3,1,2], key=lambda x: -x))
print(re.sub(r'(\w+) (\w+)', r'\2 \1', 'hello world'), re.findall(r'\d+', 'a1b22'), re.sub('x*', '-', 'abxd'), re.sub(r'\d', lambda m: str(int(m.group())*2), 'a1b2'))
print(json.dumps({'a': [1, 2.0, None, True], 'b': {'c': 'é"'}}, indent=2), json.loads('{"a": [1, 2.5e3, "x\\u00e9"]}'))
print(list(itertools.permutations([1,2,3], 2)), list(itertools.product('ab', repeat=2)), list(itertools.groupby([1,1,2]))[0][0])
print(f"{3.14159:.2f} {42:>8} {'x':^5}| {1234567:,} {255:#x} {0.5:%} {1e10:g} {-5:05d} {'a'=}")
print("%5.2f|%-5s|%05d|%r" % (3.14159, 'ab', 42, 'q'), "{:>5} {0}".format(1) if False else "{1} {0} {k}".format(1, 2, k=3))
a, *b, c = range(6); print(a, b, c, [*b, *{1:2}], {**{'a': 1}, 'b': 2})
print([x for x in range(20) if x % 3 == 0][::-1], 'abcdef'[1:-1:2], (1,), {1, 2} | {3}, {}, set())
@functools.lru_cache(maxsize=None)
def f2(n): return n if n < 2 else f2(n-1) + f2(n-2)
print(f2(90), functools.reduce(lambda a, b: a*b, [1,2,3,4]))
for i in range(5):
    if i == 3: break
else: print('no')
while True:
    try: break
    finally: print('w')
print(any(x > 3 for x in itertools.count()), next((x for x in [1] if x > 1), None), list(zip([1,2],(x for x in 'ab'))), dict(a=1))
x = [3,1,2]; x.sort(key=lambda v: v); print(x, sum([0.1]*10), round(2.5), round(2.675, 2), (y := 5) + y)
def outer():
    n = 0
    def inc():
        nonlocal n; n += 1; return n
    inc(); inc(); return n
print(outer(), (lambda *a, **k: (a, k))(1, z=2))
