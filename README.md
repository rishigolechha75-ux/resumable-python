# resumable-python

A Python interpreter, written from scratch in TypeScript, for running code you do not trust. A running program can be stopped between any two bytecode instructions, saved as bytes, and continued later in another process. Every step and every allocation is metered.

The intended use is code written by a language model. Such code calls tools, some of which need a person's approval that may take hours. Here the call pauses the program, the program becomes a small file, and no process has to stay alive while it waits.

```
$ cat refund.py
total = 0
for item in ['a', 'b']:
    total += price(item)
    print(item, total)

$ rpy run refund.py --allow price --save s
waiting on price("a"); saved 397 bytes to s
$ rpy resume s --value 5        # any later time, in a new process
a 5
waiting on price("b"); saved 398 bytes to s
```

## Results

Measured on an Apple M5 with Node 22.18. Every number is in [`reports/`](reports/), and `npm run reports` regenerates them in about a minute.

| Question | Result |
|---|---|
| Does it behave like CPython 3.12? | 30,000 generated programs: 29,787 gave identical output and exceptions, 0 differed, 213 were not comparable (211 hit the integer size cap, 2 were too slow in CPython) |
| Does it run real programs? | MBPP: 951 of 974 identical. HumanEval: 158 of 164 identical |
| Is saving and restoring invisible to a program? | 100,513 save/restore points in 2,638 programs, 0 changes in output, exception or step count |
| Would that check notice a bug? | 12 of 12 bugs planted in the snapshot code were detected |
| Are hostile programs contained? | 64 of 64, slowest 519.1 ms (limits: 10 million steps, 64 MiB) |

Compared with CPython and with [pydantic-monty](https://github.com/pydantic/monty) 1.7.0, a sandboxed Python written in Rust with the same goal:

| | CPython 3.12 | Monty 1.7.0 | this project |
|---|---|---|---|
| MBPP and HumanEval programs identical to CPython (of 1,138) | reference | 1,076 | 1,109 |
| Compute time relative to CPython (geomean of 6, warm) | 1x | 2.462x | 4.316x |
| Median time for one small isolated run | 9.904 ms (new process) | 0.1193 ms (pooled worker) | 0.05358 ms (in-process) |
| Snapshot of a paused program holding 10,000 records | not possible | 1,801,537 bytes, 3.709 ms | 1,330,117 bytes, 9.89 ms (158,696 bytes compressed) |
| Where a program can be paused | nowhere | at external calls | at any instruction |

How to read this table:

- Monty is the faster interpreter: this one takes 1.753x as long on the same programs, and longer on a first run before the JIT has warmed up.
- The small-run figures are not like for like. Monty's includes a round trip to a separate worker process, which is a stronger isolation boundary than running in-process.
- MBPP and HumanEval were used while developing this project. The first run, before any fixes, scored 1,105. Monty may also have closed gaps since 1.7.0.
- The 29 programs that do not match: 17 use missing features, 9 depend on set ordering, 2 differ in the last digits of trigonometric results, and 1 needs more than 50 million steps.

## How it works

```mermaid
flowchart LR
  S[source] --> L[lexer] --> P[parser] --> C[compiler] --> B[bytecode]
  B --> V[VM loop]
  V <--> H[(heap: plain records)]
  V -- external call or slice used up --> X{pause}
  X -- save --> N[snapshot: source + heap graph + counters]
  N -- restore: recompile, rebuild heap --> V
  V -- every step, allocation, regex step --> M[meter] -- over limit --> E[stop]
```

1. **All state is data.** Python frames, block stacks, iterators and generators are ordinary records in an explicit stack. Nothing lives on the JavaScript call stack between instructions, so stopping there and writing the records out is enough.
2. **Snapshots are heap graphs.** Objects are written as a numbered table, which preserves sharing and cycles. Bytecode is not stored: compilation is deterministic, so the snapshot carries the source and refers to code by index. Built-ins are stored by name.
3. **Library functions that call back are bytecode.** `sorted(key=...)`, `map`, `functools` and `itertools` are written in Python and compiled by the same compiler. A tool call made inside a sort key can therefore be paused like any other.
4. **Native work is billed.** One instruction can do unbounded work (`[0] * 10**9`, `x in big_list`), so native operations charge steps and memory in proportion to the size of their operands, and refuse outright when a result would be far over the limit.
5. **Memory is measured by tracing.** JavaScript does not expose object sizes. After every `limit / 2` bytes allocated, the VM walks its own heap and counts what is alive.
6. **The regex engine is part of the VM.** The host's `RegExp` would run `(a+)+$` for minutes inside one instruction, out of reach of any step limit.

## Use

Requires Node 22 or later.

```bash
npm install
npm run build
node dist/cli.js run program.py --allow fetch --max-steps 1000000
```

As a library:

```ts
import { Sandbox, seal, unseal } from './dist/index.js';

const sb = Sandbox.create(source, { externals: ['approve'], limits: { maxSteps: 1_000_000 } });
let r = sb.run();                       // or sb.run(5000) to pause after about 5000 steps
if (r.status === 'call') {
  store(seal(sb.snapshot(), key));      // compressed and signed
}
// later, elsewhere
const again = Sandbox.restore(unseal(load(), key));
r = again.resume(true);                 // or again.fail('PermissionError', 'refused')
```

Browser page with a timeline of snapshots you can move through, inspect and branch from:

```bash
npm run build && python3 -m http.server 8345 --bind 127.0.0.1 --directory web
```

Tests need only Node. The reports also need CPython 3.12 and Monty:

```bash
npm test                 # 111 tests
uv venv --python 3.12 .venv && uv pip install --python .venv/bin/python pydantic-monty==1.7.0
npm run reports
```

## Supported Python

Functions, closures, classes with multiple inheritance, properties, generators, `yield from`, exceptions, `with`, comprehensions, f-strings, unpacking, decorators, big integers, and most methods of the built-in types. Importable, in whole or part: `math`, `re`, `json`, `collections`, `itertools`, `functools`, `heapq`, `bisect`, `operator`, `dataclasses`, `contextlib`, `copy`, `string`, `statistics`, `typing`, `sys`.

Not supported: `async`, `match`, `bytes`, complex numbers, metaclasses, `__new__`, `__hash__`, subclassing built-in containers, file and network access. Most of these raise an error that names the feature.

## Limitations

- **In-process isolation.** The sandbox shares a process with its host, so a bug in the interpreter or in V8 is a way out. For hostile multi-tenant use, run it inside a separate process or container as well.
- **Not every moment can be paused.** While native code is waiting on a user-defined special method (for example `__eq__` during `x in some_list`), pausing is delayed, and an external call there raises `RuntimeError`.
- **The memory limit is an estimate.** Real memory use was up to 332 MB above the idle process under a 64 MiB limit, because V8 keeps garbage and stores objects less compactly than the accounting assumes. Set a hard limit on the process too.
- **Known differences from CPython.** Sets iterate in insertion order. Integers above one million bits raise `OverflowError`. Trigonometric functions can differ in the last digit. `finally` blocks in abandoned generators do not run.
- **Snapshots are tied to `SNAPSHOT_VERSION`,** and must be signed if they leave your control, since a snapshot decides what runs next.
- The browser page is tested with a simulated DOM; its layout has not been verified in real browsers.

## Project structure

```
src/lexer.ts parser.ts compiler.ts   source to bytecode
src/vm.ts                            interpreter loop, calls, exceptions, metering
src/objects.ts types.ts ops.ts       object model and generic operations
src/numbers.ts format.ts             integer, float and formatting semantics
src/builtins.ts methods.ts modules.ts  native library
src/prelude.ts                       library code written in Python
src/regex.ts                         metered regular expressions
src/heap.ts snapshot.ts seal.ts      heap tracing, serialisation, signed files
src/sandbox.ts cli.ts                public API and command line
web/                                 browser page
bench/                               fuzzer, snapshot check, attacks, comparisons
tests/                               111 tests; tests/programs holds CPython's expected output
```

## Data

[MBPP](https://github.com/google-research/google-research/tree/master/mbpp) (CC BY 4.0) and [HumanEval](https://github.com/openai/human-eval) (MIT) are downloaded at run time and are not included here.

## License

MIT
