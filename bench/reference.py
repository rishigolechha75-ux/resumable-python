"""Runs programs under real CPython: JSON lines {id, src} in, {id, out, err, ms} out.

Every program gets a fresh namespace. This executes the given code with full
privileges, so only feed it trusted corpora and generated tests.
"""
import contextlib, io, json, signal, sys, time

TIMEOUT_S = 10


class Timeout(BaseException):
    pass


def on_alarm(*_):
    raise Timeout()


signal.signal(signal.SIGALRM, on_alarm)

sys.setrecursionlimit(1000)
for line in sys.stdin:
    job = json.loads(line)
    buf = io.StringIO()
    err = None
    signal.alarm(TIMEOUT_S)
    t = time.perf_counter()
    try:
        with contextlib.redirect_stdout(buf):
            exec(compile(job["src"], "<program>", "exec"), {"__name__": "__main__"})
    except BaseException as e:
        # SyntaxError appends "(file, line n)" to its text; compare the message alone.
        try:
            text = e.msg if isinstance(e, SyntaxError) else str(e)
        except ValueError:  # an argument was an int too long to print
            text = "<error while formatting exception>"
        err = f"{type(e).__name__}: {text}"
    signal.alarm(0)
    ms = (time.perf_counter() - t) * 1000
    print(json.dumps({"id": job["id"], "out": buf.getvalue(), "err": err, "ms": ms}), flush=True)
