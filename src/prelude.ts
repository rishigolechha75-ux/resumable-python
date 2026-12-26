/**
 * The part of the standard library written in Python and compiled by this
 * interpreter's own compiler. Anything that calls back into user code belongs
 * here where possible: as bytecode it can be paused mid-call like any program.
 */
import './builtins.ts';
import './methods.ts';
import './modules.ts';
import { compile } from './compiler.ts';
import { STATIC } from './heap.ts';
import { ELLIPSIS, NOT_IMPLEMENTED, PyClass, PyFunction, PyObj, type Value } from './objects.ts';
import { BUILTINS, CLASSES, T } from './types.ts';
import { BUILTIN_NS, DEFAULT_LIMITS, MODULES, NO_SELF, PRELUDE, VM } from './vm.ts';

const SOURCE = `
def _drain(it):
    out = []
    for x in it:
        out.append(x)
    return out

def _getitem_iter(o):
    i = 0
    while True:
        try:
            v = o[i]
        except IndexError:
            return
        yield v
        i += 1

def _enumerate(it, n):
    for x in it:
        yield (n, x)
        n += 1

def _zip(its, strict):
    its = [iter(i) for i in its]
    if not its:
        return
    while True:
        row = []
        for n, i in enumerate(its):
            try:
                row.append(next(i))
            except StopIteration:
                if strict:
                    if n:
                        raise ValueError(f"zip() argument {n + 1} is shorter than argument{'s 1-' if n > 1 else ' '}{n}") from None
                    for k in range(1, len(its)):
                        try:
                            next(its[k])
                        except StopIteration:
                            continue
                        raise ValueError(f"zip() argument {k + 1} is longer than argument{'s 1-' if k > 1 else ' '}{k}") from None
                return
        yield tuple(row)

def map(func, *its):
    if not its:
        raise TypeError("map() must have at least two arguments.")
    if len(its) == 1:
        return _map1(func, iter(its[0]))
    return _mapn(func, zip(*its))

def _map1(func, it):
    for x in it:
        yield func(x)

def _mapn(func, it):
    for x in it:
        yield func(*x)

def filter(func, it):
    return _filter(func, iter(it))

def _filter(func, it):
    if func is None:
        for x in it:
            if x:
                yield x
    else:
        for x in it:
            if func(x):
                yield x

def _any(it):
    for x in it:
        if x:
            return True
    return False

def _all(it):
    for x in it:
        if not x:
            return False
    return True

def _iter_sentinel(f, end):
    while True:
        v = f()
        if v == end:
            return
        yield v

def _sorted_key(xs, key, reverse):
    ks = []
    for x in xs:
        ks.append(key(x))
    return _sort_by(xs, ks, reverse)

def _list_sort_key(xs, key, reverse):
    _list_assign(xs, _sorted_key(xs, key, reverse))

def _min_key(xs, key):
    first = True
    for x in xs:
        k = key(x)
        if first or k < bk:
            best = x
            bk = k
            first = False
    return best

def _max_key(xs, key):
    first = True
    for x in xs:
        k = key(x)
        if first or k > bk:
            best = x
            bk = k
            first = False
    return best

def _gen_close(g):
    try:
        g.throw(GeneratorExit)
    except (GeneratorExit, StopIteration):
        return None
    raise RuntimeError("generator ignored GeneratorExit")

def _re_sub_fn(p, fn, s, count):
    out = []
    last = 0
    n = 0
    for m in p.finditer(s):
        if count and n >= count:
            break
        out.append(s[last:m.start()])
        out.append(fn(m))
        last = m.end()
        n += 1
    out.append(s[last:])
    return "".join(out)

# ---- functools ----

_missing = object()

def functools_reduce(func, it, initial=_missing):
    it = iter(it)
    if initial is _missing:
        try:
            acc = next(it)
        except StopIteration:
            raise TypeError("reduce() of empty iterable with no initial value") from None
    else:
        acc = initial
    for x in it:
        acc = func(acc, x)
    return acc

def functools_partial(func, *args, **kw):
    def call(*more, **kw2):
        return func(*args, *more, **{**kw, **kw2})
    return call

def functools_wraps(f):
    def deco(g):
        g.__name__ = f.__name__
        return g
    return deco

def functools_cache(func):
    memo = {}
    def wrapper(*args, **kw):
        key = (args, tuple(kw.items())) if kw else args
        if key in memo:
            return memo[key]
        r = func(*args, **kw)
        memo[key] = r
        return r
    def cache_clear():
        memo.clear()
    wrapper.cache_clear = cache_clear
    return wrapper

def functools_lru_cache(maxsize=128, typed=False):
    if callable(maxsize):
        return functools_cache(maxsize)
    if maxsize is None:
        return functools_cache
    def deco(func):
        memo = collections_OrderedDict()
        def wrapper(*args, **kw):
            key = (args, tuple(kw.items())) if kw else args
            if key in memo:
                memo.move_to_end(key)
                return memo[key]
            r = func(*args, **kw)
            memo[key] = r
            if len(memo) > maxsize:
                memo.popitem(False)
            return r
        def cache_clear():
            memo.clear()
        wrapper.cache_clear = cache_clear
        return wrapper
    return deco

def functools_cmp_to_key(cmp):
    class K:
        def __init__(self, obj):
            self.obj = obj
        def __lt__(self, other):
            return cmp(self.obj, other.obj) < 0
        def __gt__(self, other):
            return cmp(self.obj, other.obj) > 0
        def __eq__(self, other):
            return cmp(self.obj, other.obj) == 0
    return K

# ---- itertools ----

def itertools_count(start=0, step=1):
    while True:
        yield start
        start += step

def itertools_cycle(it):
    saved = []
    for x in it:
        yield x
        saved.append(x)
    while saved:
        for x in saved:
            yield x

def itertools_repeat(x, times=None):
    if times is None:
        while True:
            yield x
    for _ in range(times):
        yield x

def itertools_chain(*its):
    for it in its:
        for x in it:
            yield x

def _chain_from_iterable(its):
    for it in its:
        for x in it:
            yield x

def itertools_islice(it, *args):
    s = slice(*args)
    start, stop, step = s.start or 0, s.stop, 1 if s.step is None else s.step
    i = 0
    if stop is not None and stop <= 0:
        return
    want = start
    for x in it:
        if stop is not None and i >= stop:
            return
        if i == want:
            yield x
            want += step
        i += 1
        if stop is not None and i >= stop:
            return

def itertools_takewhile(f, it):
    for x in it:
        if not f(x):
            return
        yield x

def itertools_dropwhile(f, it):
    it = iter(it)
    for x in it:
        if not f(x):
            yield x
            break
    for x in it:
        yield x

def itertools_filterfalse(f, it):
    for x in it:
        if not (x if f is None else f(x)):
            yield x

def itertools_starmap(f, it):
    for args in it:
        yield f(*args)

def itertools_compress(data, sel):
    for d, s in zip(data, sel):
        if s:
            yield d

def itertools_accumulate(it, func=None, *, initial=None):
    it = iter(it)
    acc = initial
    if initial is None:
        try:
            acc = next(it)
        except StopIteration:
            return
    yield acc
    for x in it:
        acc = acc + x if func is None else func(acc, x)
        yield acc

def itertools_zip_longest(*its, fillvalue=None):
    its = [iter(i) for i in its]
    live = len(its)
    done = [False] * live
    while live:
        row = []
        for n, i in enumerate(its):
            v = fillvalue
            if not done[n]:
                try:
                    v = next(i)
                except StopIteration:
                    done[n] = True
                    live -= 1
                    if not live:
                        return
            row.append(v)
        yield tuple(row)

def itertools_pairwise(it):
    prev = _missing
    for x in it:
        if prev is not _missing:
            yield (prev, x)
        prev = x

def itertools_tee(it, n=2):
    xs = list(it)
    return tuple([iter(xs) for _ in range(n)])

def itertools_groupby(it, key=None):
    group = None
    cur = _missing
    for x in it:
        k = x if key is None else key(x)
        if group is None or not (k == cur):
            if group is not None:
                yield (cur, iter(group))
            group = []
            cur = k
        group.append(x)
    if group is not None:
        yield (cur, iter(group))

def itertools_product(*its, repeat=1):
    pools = [tuple(i) for i in its] * repeat
    n = len(pools)
    if any([not p for p in pools]):
        return
    idx = [0] * n
    row = [p[0] for p in pools]
    while True:
        yield tuple(row)
        i = n - 1
        while i >= 0:
            idx[i] += 1
            if idx[i] < len(pools[i]):
                row[i] = pools[i][idx[i]]
                break
            idx[i] = 0
            row[i] = pools[i][0]
            i -= 1
        if i < 0:
            return

def itertools_permutations(it, r=None):
    pool = tuple(it)
    n = len(pool)
    r = n if r is None else r
    if r > n:
        return
    idx = list(range(n))
    cycles = list(range(n, n - r, -1))
    yield tuple([pool[i] for i in idx[:r]])
    while n:
        for i in range(r - 1, -1, -1):
            cycles[i] -= 1
            if cycles[i] == 0:
                idx[i:] = idx[i + 1:] + idx[i:i + 1]
                cycles[i] = n - i
            else:
                j = cycles[i]
                idx[i], idx[-j] = idx[-j], idx[i]
                yield tuple([pool[k] for k in idx[:r]])
                break
        else:
            return

def itertools_combinations(it, r):
    pool = tuple(it)
    n = len(pool)
    if r > n:
        return
    idx = list(range(r))
    yield tuple([pool[i] for i in idx])
    while True:
        for i in range(r - 1, -1, -1):
            if idx[i] != i + n - r:
                break
        else:
            return
        idx[i] += 1
        for j in range(i + 1, r):
            idx[j] = idx[j - 1] + 1
        yield tuple([pool[i] for i in idx])

def itertools_combinations_with_replacement(it, r):
    pool = tuple(it)
    n = len(pool)
    if not n and r:
        return
    idx = [0] * r
    yield tuple([pool[i] for i in idx])
    while True:
        for i in range(r - 1, -1, -1):
            if idx[i] != n - 1:
                break
        else:
            return
        idx[i:] = [idx[i] + 1] * (r - i)
        yield tuple([pool[i] for i in idx])

# ---- heapq and bisect (same algorithms as CPython, so equal inputs give equal heaps) ----

def _siftdown(heap, start, pos):
    item = heap[pos]
    while pos > start:
        parent = (pos - 1) >> 1
        if item < heap[parent]:
            heap[pos] = heap[parent]
            pos = parent
            continue
        break
    heap[pos] = item

def _siftup(heap, pos):
    end = len(heap)
    start = pos
    item = heap[pos]
    child = 2 * pos + 1
    while child < end:
        right = child + 1
        if right < end and not heap[child] < heap[right]:
            child = right
        heap[pos] = heap[child]
        pos = child
        child = 2 * pos + 1
    heap[pos] = item
    _siftdown(heap, start, pos)

def heapq_heappush(heap, item):
    heap.append(item)
    _siftdown(heap, 0, len(heap) - 1)

def heapq_heappop(heap):
    if not heap:
        raise IndexError("index out of range")
    last = heap.pop()
    if heap:
        r = heap[0]
        heap[0] = last
        _siftup(heap, 0)
        return r
    return last

def heapq_heapify(heap):
    for i in range(len(heap) // 2 - 1, -1, -1):
        _siftup(heap, i)

def heapq_heappushpop(heap, item):
    if heap and heap[0] < item:
        item, heap[0] = heap[0], item
        _siftup(heap, 0)
    return item

def heapq_heapreplace(heap, item):
    if not heap:
        raise IndexError("index out of range")
    r = heap[0]
    heap[0] = item
    _siftup(heap, 0)
    return r

def heapq_nlargest(n, it, key=None):
    return sorted(it, key=key, reverse=True)[:max(n, 0)]

def heapq_nsmallest(n, it, key=None):
    return sorted(it, key=key)[:max(n, 0)]

def heapq_merge(*its, key=None, reverse=False):
    rows = []
    for it in [iter(i) for i in its]:
        for v in it:
            rows.append([v if key is None else key(v), v, it])
            break
    while rows:
        best = 0
        for i in range(1, len(rows)):
            if (rows[best][0] < rows[i][0]) if reverse else (rows[i][0] < rows[best][0]):
                best = i
        row = rows[best]
        yield row[1]
        for v in row[2]:
            row[0] = v if key is None else key(v)
            row[1] = v
            break
        else:
            del rows[best]

def bisect_bisect_right(a, x, lo=0, hi=None, *, key=None):
    hi = len(a) if hi is None else hi
    while lo < hi:
        mid = (lo + hi) // 2
        if x < (a[mid] if key is None else key(a[mid])):
            hi = mid
        else:
            lo = mid + 1
    return lo

def bisect_bisect_left(a, x, lo=0, hi=None, *, key=None):
    hi = len(a) if hi is None else hi
    while lo < hi:
        mid = (lo + hi) // 2
        if (a[mid] if key is None else key(a[mid])) < x:
            lo = mid + 1
        else:
            hi = mid
    return lo

def bisect_insort_right(a, x, lo=0, hi=None):
    a.insert(bisect_bisect_right(a, x, lo, hi), x)

def bisect_insort_left(a, x, lo=0, hi=None):
    a.insert(bisect_bisect_left(a, x, lo, hi), x)

# ---- operator, collections ----

def operator_itemgetter(*keys):
    if len(keys) == 1:
        k = keys[0]
        return lambda o: o[k]
    return lambda o: tuple([o[k] for k in keys])

def operator_attrgetter(*names):
    if len(names) == 1:
        n = names[0]
        return lambda o: getattr(o, n)
    return lambda o: tuple([getattr(o, n) for n in names])

def operator_methodcaller(name, *args, **kw):
    return lambda o: getattr(o, name)(*args, **kw)

class collections_deque:
    def __init__(self, it=(), maxlen=None):
        self._a = []
        self._h = 0
        self.maxlen = maxlen
        for x in it:
            self.append(x)
    def _norm(self):
        if self._h:
            del self._a[:self._h]
            self._h = 0
        return self._a
    def append(self, x):
        self._a.append(x)
        if self.maxlen is not None and len(self._a) - self._h > self.maxlen:
            self.popleft()
    def appendleft(self, x):
        if self.maxlen is not None and len(self) >= self.maxlen:
            if not self.maxlen:
                return
            self._a.pop()
        if self._h:
            self._h -= 1
            self._a[self._h] = x
        else:
            pad = len(self._a) + 8
            self._a[:0] = [None] * pad
            self._h = pad - 1
            self._a[self._h] = x
    def pop(self):
        if len(self._a) == self._h:
            raise IndexError("pop from an empty deque")
        return self._a.pop()
    def popleft(self):
        h = self._h
        if len(self._a) == h:
            raise IndexError("pop from an empty deque")
        x = self._a[h]
        self._a[h] = None
        self._h = h + 1
        if self._h > 64 and self._h * 2 > len(self._a):
            self._norm()
        return x
    def extend(self, it):
        for x in list(it):
            self.append(x)
    def extendleft(self, it):
        for x in list(it):
            self.appendleft(x)
    def rotate(self, n=1):
        a = self._norm()
        if a:
            n %= len(a)
            if n:
                self._a = a[-n:] + a[:-n]
    def clear(self):
        self._a = []
        self._h = 0
    def copy(self):
        return collections_deque(self, self.maxlen)
    def count(self, x):
        return self._norm().count(x)
    def index(self, x):
        a = self._norm()
        if x not in a:
            raise ValueError(f"{x!r} is not in deque")
        return a.index(x)
    def remove(self, x):
        a = self._norm()
        if x not in a:
            raise ValueError("deque.remove(x): x not in deque")
        a.remove(x)
    def insert(self, i, x):
        self._norm().insert(i, x)
    def reverse(self):
        self._norm().reverse()
    def __len__(self):
        return len(self._a) - self._h
    def __iter__(self):
        return iter(self._norm())
    def __reversed__(self):
        return reversed(self._norm())
    def __contains__(self, x):
        return x in self._norm()
    def _at(self, i):
        n = len(self._a) - self._h
        if i < 0:
            i += n
        if i < 0 or i >= n:
            raise IndexError("deque index out of range")
        return i + self._h
    def __getitem__(self, i):
        return self._a[self._at(i)]
    def __setitem__(self, i, v):
        self._a[self._at(i)] = v
    def __delitem__(self, i):
        del self._a[self._at(i)]
    def __eq__(self, other):
        return isinstance(other, collections_deque) and self._norm() == other._norm()
    def __add__(self, other):
        return collections_deque(self._norm() + other._norm(), self.maxlen)
    def __repr__(self):
        m = "" if self.maxlen is None else f", maxlen={self.maxlen}"
        return f"deque({self._norm()!r}{m})"

def collections_namedtuple(typename, field_names, *, rename=False, defaults=()):
    if isinstance(field_names, str):
        field_names = field_names.replace(",", " ").split()
    fields = tuple(field_names)
    required = len(fields) - len(defaults)
    class NT:
        _fields = fields
        def __init__(self, *args, **kw):
            if len(args) > len(fields):
                raise TypeError(f"{typename}.__new__() takes {len(fields) + 1} positional arguments but {len(args) + 1} were given")
            vals = list(args)
            for i in range(len(args), len(fields)):
                f = fields[i]
                if f in kw:
                    vals.append(kw.pop(f))
                elif i >= required:
                    vals.append(defaults[i - required])
                else:
                    raise TypeError(f"{typename}.__new__() missing 1 required positional argument: {f!r}")
            if kw:
                raise TypeError(f"{typename}.__new__() got an unexpected keyword argument {list(kw)[0]!r}")
            self._t = tuple(vals)
            for f, v in zip(fields, vals):
                setattr(self, f, v)
        def __iter__(self):
            return iter(self._t)
        def __len__(self):
            return len(self._t)
        def __getitem__(self, i):
            return self._t[i]
        def __key__(self):
            return self._t
        def _key(self, o):
            return o._t if hasattr(o, "_t") else o
        def __eq__(self, o):
            return self._t == self._key(o)
        def __lt__(self, o):
            return self._t < self._key(o)
        def __gt__(self, o):
            return self._t > self._key(o)
        def __repr__(self):
            return typename + "(" + ", ".join([f"{f}={v!r}" for f, v in zip(fields, self._t)]) + ")"
        def _asdict(self):
            return dict(zip(fields, self._t))
        def _replace(self, **kw):
            return type(self)(**{**self._asdict(), **kw})
    NT.__name__ = typename
    return NT

class json_JSONDecodeError(ValueError):
    pass

class re_error(Exception):
    pass

# ---- dataclasses, contextlib, statistics ----

class _Field:
    def __init__(self, default, default_factory):
        self.default = default
        self.default_factory = default_factory

class dataclasses_FrozenInstanceError(AttributeError):
    pass

def dataclasses_field(*, default=_missing, default_factory=_missing, repr=True, compare=True, init=True):
    return _Field(default, default_factory)

def dataclasses_dataclass(cls=None, *, order=False, eq=True, repr=True, frozen=False):
    if cls is None:
        return lambda c: dataclasses_dataclass(c, order=order, eq=eq, repr=repr, frozen=frozen)
    fields = {}
    for base in reversed(cls.__mro__):
        if base is not cls and hasattr(base, "__dataclass_fields__"):
            fields.update(base.__dataclass_fields__)
    for name in getattr(cls, "__annotations__", {}):
        d = getattr(cls, name, _missing)
        fields[name] = d if isinstance(d, _Field) else _Field(d, _missing)
    names = list(fields)
    cls.__dataclass_fields__ = fields
    def __init__(self, *args, **kw):
        if len(args) > len(names):
            raise TypeError(f"{cls.__name__}.__init__() takes {len(names) + 1} positional arguments but {len(args) + 1} were given")
        missing = []
        for i, n in enumerate(names):
            if i < len(args):
                if n in kw:
                    raise TypeError(f"{cls.__name__}.__init__() got multiple values for argument {n!r}")
                v = args[i]
            elif n in kw:
                v = kw.pop(n)
            elif fields[n].default is not _missing:
                v = fields[n].default
            elif fields[n].default_factory is not _missing:
                v = fields[n].default_factory()
            else:
                missing.append(repr_(n))
                continue
            _set_field(self, n, v)
        if missing:
            s = missing[0] if len(missing) == 1 else (" and ".join(missing) if len(missing) == 2 else ", ".join(missing[:-1]) + ", and " + missing[-1])
            raise TypeError(f"{cls.__name__}.__init__() missing {len(missing)} required positional argument{'s' if len(missing) > 1 else ''}: {s}")
        if kw:
            raise TypeError(f"{cls.__name__}.__init__() got an unexpected keyword argument {list(kw)[0]!r}")
        if hasattr(self, "__post_init__"):
            self.__post_init__()
    def key(o):
        return tuple([getattr(o, n) for n in names])
    if frozen:
        cls.__frozen__ = True
        cls.__key__ = key
    if not _own(cls, "__init__"):
        cls.__init__ = __init__
    if repr and not _own(cls, "__repr__"):
        cls.__repr__ = lambda self: type(self).__name__ + "(" + ", ".join([f"{n}={getattr(self, n)!r}" for n in names]) + ")"
    if eq and not _own(cls, "__eq__"):
        cls.__eq__ = lambda self, o: key(self) == key(o) if type(o) is type(self) else NotImplemented
    if order:
        cls.__lt__ = lambda self, o: key(self) < key(o) if type(o) is type(self) else NotImplemented
        cls.__le__ = lambda self, o: key(self) <= key(o) if type(o) is type(self) else NotImplemented
        cls.__gt__ = lambda self, o: key(self) > key(o) if type(o) is type(self) else NotImplemented
        cls.__ge__ = lambda self, o: key(self) >= key(o) if type(o) is type(self) else NotImplemented
    return cls

def _own(cls, name):
    return getattr(cls, name, None) is not getattr(cls.__mro__[1], name, None)

def repr_(x):
    return f"{x!r}"

def dataclasses_asdict(o):
    if hasattr(o, "__dataclass_fields__"):
        return {n: dataclasses_asdict(getattr(o, n)) for n in o.__dataclass_fields__}
    if isinstance(o, list):
        return [dataclasses_asdict(x) for x in o]
    if isinstance(o, tuple):
        return tuple([dataclasses_asdict(x) for x in o])
    if isinstance(o, dict):
        return {k: dataclasses_asdict(v) for k, v in o.items()}
    return o

class _GenCtx:
    def __init__(self, gen):
        self.gen = gen
    def __enter__(self):
        return next(self.gen)
    def __exit__(self, t, e, tb):
        if t is None:
            try:
                next(self.gen)
            except StopIteration:
                return False
            raise RuntimeError("generator didn't stop")
        try:
            self.gen.throw(e)
        except StopIteration:
            return True
        except BaseException as x:
            if x is e:
                return False
            raise
        raise RuntimeError("generator didn't stop after throw()")

def contextlib_contextmanager(f):
    def make(*a, **k):
        return _GenCtx(f(*a, **k))
    make.__name__ = f.__name__
    return make

class contextlib_suppress:
    def __init__(self, *types):
        self.types = types
    def __enter__(self):
        return None
    def __exit__(self, t, e, tb):
        return t is not None and issubclass(t, self.types)

def _nums(data, name):
    xs = list(data)
    if not xs:
        raise ValueError(f"{name} requires at least one data point")
    return xs

def statistics_mean(data):
    xs = _nums(data, "mean")
    s = sum(xs)
    if type(s) is int and s % len(xs) == 0:
        return s // len(xs)
    return s / len(xs)

def statistics_median(data):
    xs = sorted(data)
    if not xs:
        raise ValueError("no median for empty data")
    n = len(xs)
    return xs[n // 2] if n % 2 else (xs[n // 2 - 1] + xs[n // 2]) / 2

def statistics_mode(data):
    return collections_Counter(_nums(data, "mode")).most_common(1)[0][0]

class abc_ABC:
    pass

def abc_abstractmethod(f):
    return f
`;

const EXTRA: Record<string, Record<string, string>> = {
  bisect: { bisect: 'bisect_bisect_right', insort: 'bisect_insort_right' },
  itertools: {},
};

function load() {
  const vm = new VM({ ...DEFAULT_LIMITS });
  vm.globals = PRELUDE.ns;
  for (const n of ['_sort_by', '_list_assign', '_set_field']) PRELUDE.ns.m.set(n, vm.builtin(n));
  PRELUDE.ns.m.set('collections_OrderedDict', T.OrderedDict);
  PRELUDE.ns.m.set('collections_Counter', T.Counter);
  PRELUDE.codes = compile(SOURCE);
  vm.start(PRELUDE.codes[PRELUDE.codes.length - 1]);
  vm.run();
  const ns = PRELUDE.ns.m;
  for (const [name, v] of ns) {
    const m = /^([a-z]+)_([A-Za-z]\w*)$/.exec(name);
    const target = m && MODULES.get(m[1]);
    if (target) {
      target.ns.m.set(m[2], v);
      if (v instanceof PyClass) v.name = m[2];
      if (v instanceof PyFunction) v.code.name = v.code.qualname = m[2];
    }
  }
  for (const [mod, names] of Object.entries(EXTRA)) for (const [k, v] of Object.entries(names)) MODULES.get(mod)!.ns.m.set(k, ns.get(v)!);
  (ns.get('itertools_chain') as PyFunction).attrs = vm.newNS();
  (ns.get('itertools_chain') as PyFunction).attrs!.m.set('from_iterable', ns.get('_chain_from_iterable')!);
  MODULES.get('__future__')!.ns.m.set('annotations', null);
  BUILTIN_NS.set('map', ns.get('map')!);
  BUILTIN_NS.set('filter', ns.get('filter')!);

  // Freeze: everything reachable from here is shared by every VM in the process.
  const mark = (v: Value | undefined, id: string) => {
    if (!(v instanceof PyObj) || STATIC.has(v)) return;
    STATIC.set(v, id);
    if (v instanceof PyClass) {
      v.builtin = true;
      STATIC.set(v.ns, `${id}.ns`);
      v.ns.m.forEach((x, k) => mark(x, `${id}.${k}`));
    }
  };
  for (const [k, v] of [['Ellipsis', ELLIPSIS], ['NotImplemented', NOT_IMPLEMENTED], ['no_self', NO_SELF]] as const) mark(v, k);
  STATIC.set(PRELUDE.ns, 'prelude');
  for (const [k, b] of BUILTINS) mark(b, `builtin:${k}`);
  for (const [k, c] of CLASSES) mark(c, `class:${k}`);
  ns.forEach((v, k) => mark(v, `prelude:${k}`));
  for (const [k, m] of MODULES) { mark(m, `module:${k}`); STATIC.set(m.ns, `module:${k}.ns`); m.ns.m.forEach((v, n) => mark(v, `module:${k}.${n}`)); }
}
load();
