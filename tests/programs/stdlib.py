import re, json, math, itertools as it, functools as ft, collections, heapq, bisect, operator as op, copy, string, statistics
from collections import OrderedDict, defaultdict, Counter, deque
from contextlib import contextmanager, suppress
from dataclasses import dataclass, asdict, FrozenInstanceError
print(re.split(r'[,;]\s*', 'a, b;c'), re.split(r'(-)', 'a-b-c', 1), re.findall(r'(a)(b)?', 'abaa'), re.match(r'(?P<y>\d{4})-(?P<m>\d\d)', '2024-05-01').groupdict())
m = re.search(r'b+', 'aabbbcc'); print(m.span(), m.group(), m, bool(re.match('b', 'ab')), re.fullmatch(r'\w+', 'abc!'))
print(re.sub(r'(?i)HELLO', 'bye', 'Hello hello'), re.sub(r'(?P<a>x)(y)', r'\g<2>\g<a>', 'xyxy'), re.findall(r'(?<=\$)\d+(?!\d|\.)', '$12 $34.5 x7'), re.findall(r'\bfoo\b', 'foo food foo'))
print(re.findall(r'^\w+$', 'one\ntwo x\nthree', re.M), re.findall(r'<.+?>', '<a><b>'), re.findall(r'(\w)\1', 'aabbcd'), re.escape('a.b*c'), re.split(r'\s*', 'a b'), re.findall('a|ab', 'abab'), re.sub(r'', '-', 'ab'))
print(json.dumps({'z': 1, 'a': [1.5, None, True, 'é\n']}, sort_keys=True), json.dumps([1, [2, {}], []], indent=1), json.dumps('é', ensure_ascii=False), json.dumps({1: 2, None: 3}, separators=(',', ':')))
print(json.loads('[1, -2.5, 1e3, "\\u0041", {"k": [true, false, null]}, 12345678901234567890]'))
for bad in ['{"a" 1}', '[1,]', '', '{"a": 1} x', "{'a': 1}"]:
    try: json.loads(bad)
    except json.JSONDecodeError as e: print(e)
print(math.gcd(12, 18), math.lcm(4, 6), math.comb(10, 3), math.perm(5, 2), math.factorial(20), math.isqrt(10**20), math.floor(-2.5), math.ceil(2.1), math.trunc(-2.7), math.hypot(3, 4), math.log2(8), math.log(100, 10), math.isclose(0.1 + 0.2, 0.3), math.prod([1, 2, 3]), math.fsum([0.1] * 10), math.copysign(1, -0.0), math.inf, -math.inf, math.nan)
print(list(it.accumulate([1, 2, 3], op.mul)), list(it.chain([1], (2,), 'a')), list(it.chain.from_iterable([[1], [2, 3]])), list(it.islice(it.count(5, 2), 1, 6, 2)), list(it.takewhile(lambda x: x < 3, [1, 2, 3, 1])), list(it.dropwhile(lambda x: x < 3, [1, 2, 3, 1])))
print(list(it.combinations('abc', 2)), list(it.combinations_with_replacement('ab', 2)), list(it.zip_longest([1, 2], 'a', fillvalue='-')), list(it.starmap(pow, [(2, 3), (3, 2)])), [(k, list(g)) for k, g in it.groupby('aabc')], list(it.pairwise([1, 2, 3])), list(it.compress('abc', [1, 0, 1])), list(it.repeat(1, 2)), len(list(it.permutations(range(4)))))
h = [5, 3, 8, 1]; heapq.heapify(h); heapq.heappush(h, 2); print(h, heapq.heappop(h), heapq.nsmallest(2, h), heapq.nlargest(2, h), heapq.heappushpop(h, 0), list(heapq.merge([1, 4], [2, 3])))
print(bisect.bisect([1, 2, 2, 3], 2), bisect.bisect_left([1, 2, 2, 3], 2)); z = [1, 3]; bisect.insort(z, 2); print(z)
dq = deque([1, 2, 3]); dq.appendleft(0); dq.rotate(1); print(dq, dq.popleft(), dq.pop(), len(dq), list(dq), dq[0], 1 in dq, deque('ab') == deque('ab'))
dd = defaultdict(list); dd['a'].append(1); print(dd, dd.get('q'), 'q' in dd); c = Counter('hello'); c.update('lo'); print(c, c['zz'], c - Counter('l'), sum(c.values()), c.most_common(1))
od = OrderedDict(a=1, b=2); od.move_to_end('a'); print(od, od.popitem(last=False))
@contextmanager
def ctx(n):
    print('in', n)
    try: yield n * 2
    except ValueError as e: print('caught', e)
    finally: print('out')
with ctx(4) as v: print(v)
with ctx(1): raise ValueError('x')
with suppress(KeyError, IndexError): [][1]
@dataclass(frozen=True)
class Pt:
    x: int
    y: int = 0
p = Pt(1); print(p, {p: 'v'}[Pt(1, 0)], asdict(p), p == Pt(1), p != Pt(2))
try: p.x = 3
except FrozenInstanceError as e: print(e)
a = [1, [2, 3], {'k': [4]}]; b = copy.deepcopy(a); s = copy.copy(a); a[1].append(9); print(b, s)
print(ft.partial(int, base=2)('101'), sorted([3, 1, 2], key=ft.cmp_to_key(lambda a, b: b - a)), ft.reduce(op.add, [[1], [2]], []), op.itemgetter(1)([5, 6]), op.itemgetter(0, 2)('abc'), op.attrgetter('x')(p), string.digits, statistics.mean([1, 2, 3, 4]), statistics.median([3, 1, 2]))
@ft.wraps(ctx)
def w(): pass
print(w.__name__, list(map(op.add, [1, 2], [3, 4])))
