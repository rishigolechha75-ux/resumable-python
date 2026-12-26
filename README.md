# resumable-python

A Python interpreter that can stop in the middle of a program, save it to a small file, and carry on
later, on another machine if you like.

![A program waiting for approval, with its call stack and variables](docs/page.jpg)

It's meant for code you didn't write, such as code from a language model. A script like that might ask
for a refund to be approved, and the person who approves it might be asleep. Normally something has to
stay running until they answer. Here the script becomes a file of a few hundred bytes, and nothing runs.

```
$ cat refund.py
total = 0
for item in ['a', 'b']:
    total += price(item)
    print(item, total)

$ rpy run refund.py --allow price --save s
waiting on price("a"); saved 397 bytes to s
$ rpy resume s --value 5        # any time later, in a new process
a 5
waiting on price("b"); saved 398 bytes to s
```

The script can't touch files or the network, and it has limits on time and memory.

It's written in TypeScript, from the lexer up, and covers a large part of Python 3.12.

## Try it

You need Node 22 or newer.

```bash
npm install
npm run build
node dist/cli.js run program.py --allow fetch --max-steps 1000000
```

There's also a page that keeps a snapshot every few steps, so you can go back to any of them, look at
the variables, and continue from there:

```bash
python3 -m http.server 8345 --bind 127.0.0.1 --directory web      # http://localhost:8345
```

![Stepping back through a sort](docs/page_dark.jpg)

From TypeScript:

```ts
import { Sandbox, seal, unseal } from './dist/index.js';

const sb = Sandbox.create(source, { externals: ['approve'], limits: { maxSteps: 1_000_000 } });
let r = sb.run();                       // sb.run(5000) pauses after about 5000 steps
if (r.status === 'call') {
  store(seal(sb.snapshot(), key));      // compressed and signed
}
// later, somewhere else
const again = Sandbox.restore(unseal(load(), key));
r = again.resume(true);                 // or again.fail('PermissionError', 'refused')
```

## How it works

Most interpreters can't do this because half of the program's state is on the interpreter's own call
stack, where nothing can get at it. This one keeps everything in ordinary objects: the Python call
stack, loops, half-finished generators. Between any two instructions you can stop, write those objects
out, and read them back in.

That one rule causes most of the work. `sorted(key=f)` has to be written in Python, because if it were
written in TypeScript, a pause inside `f` would be stuck halfway through it. Regular expressions have
their own engine, since JavaScript's can spend minutes on a pattern like `(a+)+$` without ever letting
go.

[WALKTHROUGH.md](WALKTHROUGH.md) has the rest.

## Is it really Python?

It's compared with CPython 3.12, and the output and errors have to be exactly the same.

- 30,000 randomly generated programs: 29,787 were the same and none were different. The other 213
  couldn't be compared, nearly all because they made numbers too big for the limit here.
- MBPP, a set of small programming problems: 951 of 974 the same. HumanEval: 158 of 164.

Of the 29 that weren't the same, 17 use something that isn't supported and 9 depend on the order of a
set. I did use those two sets while working on it, so they aren't a surprise test. The first run got
1,105 of the 1,138, and it's now 1,109.

For pausing, 2,638 programs were saved and reloaded at 100,513 points along the way. Nothing changed,
down to the number of steps taken. To see whether that check could fail, I broke the saving code in 12
different ways, and it caught all of them.

64 programs that try to hang, fill up memory or get out were all stopped, the slowest after half a
second.

```bash
npm test                 # 111 tests
```

## How fast is it?

About 4.3 times slower than CPython, over six small benchmarks. [Monty](https://github.com/pydantic/monty)
is a similar project in Rust from the Pydantic team, so it's the fairest thing to compare with:

| | Monty 1.7.0 | this |
|---|---|---|
| Time, with CPython as 1 | 2.46 | 4.32 |
| MBPP and HumanEval programs the same as CPython | 1,076 | 1,109 of 1,138 |
| Paused program holding 10,000 records | 1.80 MB in 3.7 ms | 1.33 MB in 9.9 ms |
| Can pause | when it calls out | at any instruction |

Monty is quicker, and it runs programs in separate worker processes, which is safer. This one can stop
anywhere. Measured on an Apple M5; the raw numbers are in `reports/`.

To run the comparisons yourself you also need CPython 3.12 and Monty:

```bash
uv venv --python 3.12 .venv && uv pip install --python .venv/bin/python pydantic-monty==1.7.0
npm run reports          # about a minute
```

## What it can't do

- No `async`, `match`, `bytes`, complex numbers, metaclasses, `__new__` or `__hash__`, and no
  subclasses of `list` or `dict`. Most of these give an error that says so.
- You can import `math`, `re`, `json`, `collections`, `itertools`, `functools`, `heapq`, `bisect`,
  `operator`, `dataclasses`, `contextlib`, `copy`, `string`, `statistics`, `typing` and `sys`, though
  some only in part.
- Sets keep the order you added things in. The last digit of `sin` and friends can be off.
- It can't pause inside a special method that built-in code is waiting for, such as `__eq__` during
  `x in some_list`.

**On safety:** it runs inside your own process, so a bug here or in V8 is a way out. For code that's
really hostile, put it in a container too. The memory limit is an estimate: with it set to 64 MB, one
test program pushed the process up by 332 MB. And only load snapshots that you signed, because a
snapshot decides what runs next.

## Finding your way around

| | |
|---|---|
| `src/lexer.ts`, `parser.ts`, `compiler.ts` | Python source to bytecode |
| `src/vm.ts` | the main loop. Start here |
| `src/snapshot.ts`, `heap.ts`, `seal.ts` | saving, loading, signing |
| `src/objects.ts`, `ops.ts`, `types.ts` | how Python values work |
| `src/builtins.ts`, `methods.ts`, `modules.ts`, `prelude.ts` | the library. `prelude.ts` is the part in Python |
| `src/regex.ts` | regular expressions |
| `bench/` | random programs, deliberate bugs, attacks, timings |
| `web/` | the page |

[MBPP](https://github.com/google-research/google-research/tree/master/mbpp) (CC BY 4.0) and
[HumanEval](https://github.com/openai/human-eval) (MIT) are downloaded when needed.

MIT licensed.
