"""Snapshot size and speed of pydantic-monty for snap_state.py at several sizes. Prints JSON."""
import json, statistics, time

import pydantic_monty as m

src = open("bench/snap_state.py").read()
rows = []
with m.Monty() as pool:
    for n in (10, 1000, 10000):
        save, load = [], []
        for _ in range(15):
            with pool.checkout() as s:
                f = s.feed_start(src.replace("range(N)", f"range({n})"), print_callback=m.CollectString())
                t = time.perf_counter()
                data = f.dump()
                save.append((time.perf_counter() - t) * 1000)
            buf = m.CollectString()
            with pool.checkout() as s2:
                t = time.perf_counter()
                g = s2.load_snapshot(data, print_callback=buf)
                g.resume({"return_value": "yes"})
                load.append((time.perf_counter() - t) * 1000)
            assert buf.output.startswith("yes")
        rows.append({"records": n, "bytes": len(data), "saveMs": statistics.median(save), "restoreMs": statistics.median(load)})
print(json.dumps(rows))
