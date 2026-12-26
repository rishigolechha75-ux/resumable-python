"""Runs programs under pydantic-monty with the protocol of reference.py: JSON lines {id, src} in, {id, out, err, ms} out."""
import json, sys, time

import pydantic_monty as m

with m.Monty() as pool:
    for line in sys.stdin:
        job = json.loads(line)
        buf = m.CollectString()
        err = None
        t = time.perf_counter()
        try:
            with pool.checkout(limits={"max_feed_duration_secs": 10}) as s:
                s.feed_run(job["src"], print_callback=buf)
        except m.MontyError as e:
            inner = e.exception() if hasattr(e, "exception") else e
            err = f"{type(inner).__name__}: {inner}"
        ms = (time.perf_counter() - t) * 1000
        print(json.dumps({"id": job["id"], "out": buf.output, "err": err, "ms": ms}), flush=True)
