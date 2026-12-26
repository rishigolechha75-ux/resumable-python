print(round(-0.4), round(-0.4, 0), -0.0 + 0, 0.0 * -1, -0.0 // 5, 0 / -5, 0 // -5, -0.0 % 3, sum([-0.0]), sum([-0.0, -0.0]), sum([-0.0,-0.0,0]), float('-0'), 0 * -1.0, -0.0 ** 3, (-0.0)**2)
print(-0.0 * 5, -5 * 0.0, float(-0), abs(-0.0), min(0.0, -0.0), -(0.0), f"{-0.0:.2f} {-0.001:.1f} {0.0:+}", -0.0 == 0, int(-0.5), 5 % -5.0, -5.0 // -5)
f=-0.0
print(f*3, f+(-0.0), f-0.0, f//1.5, f%1.5, -4.5%1.5, -4.5//1e20, 4.5//-1e20, -1e-7%3.0, sum([f,-0.0,0]), sum([-0.0]), sum([f, f, True]), round(-1e-7,2), round(-0.0,3), -2.25 % 0.75, (-0.0)%-3, 3.0%-3, -0.0/7, float('-0.0'), -7.5 // 2.5, 0.0 // -2.0, -0.0//-2.0, 1e-7//-3)
def g():
    yield 1
    yield 2
it = g()
print(sum(x for x in it if x))
print(next(it, 'd'))
from itertools import islice
def c():
    i = 0
    while True:
        yield i; i += 1
z = c()
print(next(islice(z, 3, 4)), next(z), next(islice(z, 0, 1)))
print(next(islice((x for x in [5,6,7]), 2, None)))
try: int('9x' * 300)
except ValueError as e: print(len(str(e)), str(e)[-9:])
print(sum([1e-7, 0.5, -(3**40)]), sum([0.1]*3 + [2**62]), sum([0.1, 0.2, 2**70, 0.3]))
