class Meta1:
    count = 0
    def __init__(self): Meta1.count += 1; type(self).tag = type(self).__name__
class A(Meta1):
    def who(self): return 'A'
    def __eq__(self, o): return isinstance(o, A)
class B(A):
    def who(self): return 'B' + super().who()
class C(A):
    def who(self): return 'C' + super().who()
class D(B, C):
    def who(self): return 'D' + super().who()
d = D(); print(d.who(), [k.__name__ for k in D.__mro__], d.tag, Meta1.count, d == A(), d != A(), d == 1)
class Temp:
    unit = 'C'
    def __init__(self, v): self._v = v
    @property
    def v(self): return self._v
    @v.setter
    def v(self, x):
        if x < -273: raise ValueError('too cold')
        self._v = x
    @classmethod
    def make(cls, *a): return [cls(x) for x in a]
    @staticmethod
    def f(c): return c * 9 / 5 + 32
t = Temp(3); t.v = 10; print(t.v, Temp.f(t.v), [x.v for x in Temp.make(1, 2)])
try: t.v = -300
except ValueError as e: print(e)
class Ro:
    @property
    def x(self): return 1
try: Ro().x = 2
except AttributeError as e: print(e)
class Vec:
    def __init__(self, *c): self.c = c
    def __add__(self, o): return Vec(*[a + b for a, b in zip(self.c, o.c)]) if isinstance(o, Vec) else NotImplemented
    def __radd__(self, o): return self if o == 0 else NotImplemented
    def __mul__(self, k): return Vec(*[a * k for a in self.c])
    __rmul__ = __mul__
    def __iadd__(self, o): self.c = tuple(a + 1 for a in self.c); return self
    def __neg__(self): return self * -1
    def __bool__(self): return any(self.c)
    def __len__(self): return len(self.c)
    def __iter__(self): return iter(self.c)
    def __contains__(self, x): return x in self.c
    def __getitem__(self, i): return self.c[i]
    def __call__(self, x): return x + self.c[0]
    def __str__(self): return '<' + ' '.join(map(str, self.c)) + '>'
    def __repr__(self): return f'Vec{self.c}'
    def __format__(self, spec): return '|'.join(format(x, spec) for x in self.c)
    def __lt__(self, o): return self.c < o.c
v = Vec(1, 2); w = Vec(3, 4)
print(v + w, sum([v, w]), 3 * v, -v, bool(Vec(0)), len(v), list(v), 2 in v, v[1], v[-1:], v(10), f'{v:.1f} {v} {v!r}', max(v, w), sorted([w, v]))
x = v; v += w; print(x, x is v)
try: v + 1
except TypeError as e: print(e)
class Seq:
    def __getitem__(self, i):
        if i > 3: raise IndexError
        return i * i
print(list(Seq()), 9 in Seq(), [a for a in Seq()])
class Count:
    def __init__(self, n): self.n = n
    def __iter__(self): return self
    def __next__(self):
        if not self.n: raise StopIteration
        self.n -= 1; return self.n
print(list(Count(3)), sum(Count(4)), max(Count(5)), [*Count(2)], dict(zip('ab', Count(9))), next(Count(1)), next(Count(0), 'none'))
class Dyn:
    def __getattr__(self, n): return n.upper()
q = Dyn(); q.a = 1; print(q.a, q.b, getattr(q, 'c'), hasattr(q, 'zz'), hasattr(5, 'zz'))
del q.a; print(q.a)
class Plain: z = [1]
print(Plain.z is Plain().z, isinstance(True, int), issubclass(bool, int), type(1) is int, type('') == str, isinstance([], (int, list)))
print({Plain: 1}[Plain], callable(Plain), callable(3), Plain.__name__)
def counter():
    n = 0
    class K:
        def inc(self): nonlocal n; n += 1; return n
    return K()
k = counter(); k.inc(); print(k.inc())
