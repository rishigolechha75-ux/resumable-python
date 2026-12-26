def show(f, *a):
    try:
        print('ok', f(*a))
    except BaseException as e:
        print(type(e).__name__, '|', e, '|', repr(e.__cause__), '|', repr(e.__context__))

class AppError(Exception):
    def __init__(self, code, msg='boom'):
        super().__init__(msg)
        self.code = code
class Child(AppError): pass

def order():
    log = []
    try:
        try:
            log.append(1); raise Child(7)
        except KeyError:
            log.append('no')
        else:
            log.append('else')
        finally:
            log.append(2)
    except AppError as e:
        log.append((e.code, str(e), e.args))
    return log
show(order)
def ret_finally():
    for i in range(3):
        try:
            return i
        finally:
            if i == 0: continue
def override():
    try: return 1
    finally: return 2
def nested():
    out = []
    for i in range(4):
        try:
            if i == 1: continue
            if i == 3: break
            out.append(i)
        finally:
            for j in range(2):
                if j: break
            out.append(-i)
    else: out.append('else')
    return out
show(ret_finally); show(override); show(nested)
show(lambda: 1 / 0); show(lambda: {}['k']); show(lambda: [][3]); show(lambda: int('x')); show(lambda: 'a' + 1)
show(lambda: undefined_name); show(lambda: (1).foo); show(lambda: None.x); show(lambda: len(5)); show(lambda: [1] < ['a'])
show(lambda a, b: 0); show(lambda a, *, k: 0, 1); show(lambda: (lambda x: x)(1, 2)); show(lambda: (lambda x: x)(y=2)); show(lambda: 3())
show(lambda: 'abc'.index('z')); show(lambda: [1].remove(2)); show(lambda: {}.pop('q')); show(lambda: [].pop()); show(lambda: next(iter([])))
show(lambda: {[]: 1}); show(lambda: {1, {2}}); show(lambda: sorted([1, 'a'])); show(lambda: max([])); show(lambda: ''.join([1])); show(lambda: chr(-1))
def unbound():
    print(zz); zz = 1
show(unbound)
def chain():
    try: raise KeyError('a')
    except KeyError: raise ValueError('b')
def chain_from():
    try: raise KeyError('a')
    except KeyError as e: raise ValueError('b') from e
def reraise():
    try: 1 / 0
    except ZeroDivisionError:
        try: raise
        finally: print('cleanup')
show(chain); show(chain_from); show(reraise)
def unpack(): a, b = [1, 2, 3]
def unpack2(): a, b, *c = [1]
def unpack3(): a, b = 5
show(unpack); show(unpack2); show(unpack3)
class CM:
    def __init__(self, n, swallow=False): self.n, self.swallow = n, swallow
    def __enter__(self): print('enter', self.n); return self
    def __exit__(self, t, e, tb): print('exit', self.n, t and t.__name__, e); return self.swallow
def withs():
    with CM(1, True) as a, CM(2) as b:
        print(a.n, b.n)
        raise RuntimeError('inside')
    return 'after'
def with_return():
    for i in range(3):
        with CM(i):
            if i == 1: return i
show(withs); show(with_return)
e = 'outer'
try: raise ValueError('v')
except ValueError as e: pass
print('e' in globals() if False else 'done')
def deep(n): return deep(n + 1)
try: deep(0)
except RecursionError as e: print('RecursionError', e)
assert True
try: assert 1 == 2, 'message'
except AssertionError as e: print(repr(e))
raise AppError(3, 'final')
