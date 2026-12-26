# Walkthrough

A guide to understanding this project well enough to explain and change it.

## 1. The problem

Language models increasingly act by writing a short program instead of choosing one tool call at a time. That program has to run somewhere, and three things go wrong with the obvious options:

- **Running it with `exec`** gives it everything your process can do. Removing builtins does not help: from any object, Python code can walk `().__class__.__base__.__subclasses__()` to classes that reach the file system.
- **Running it in a container** isolates it, but costs a process start (about 10 ms for bare CPython here, more for a container) and memory for as long as it lives.
- **Waiting.** A program may call `approve_refund(order)` and a person may answer tomorrow. With a normal interpreter the only way to wait is to keep the process alive.

This project handles the third point as a design goal. If a paused program is just data, you can store it in a database row, restart your servers, and continue it anywhere.

## 2. The central idea

Most interpreters are written recursively: evaluating a call means the host language calls itself. The program's position is then spread over the host's own call stack, which JavaScript (like most languages) gives you no way to read or save.

Here the interpreter is a loop over an explicit list of frames. One rule is enforced everywhere: **between two instructions, everything about the program is in ordinary records reachable from `vm.frames` and `vm.globals`.** No closures, no JavaScript iterators, no promises. Saving is then a graph walk.

Much of the code follows from this rule:

| Consequence | Where |
|---|---|
| Dicts are arrays plus an index, because a JavaScript `Map` iterator's position cannot be read | `Table` in `src/objects.ts` |
| A list iterator is a record `{seq, i}` | `SeqIter` in `src/objects.ts` |
| A generator is a frame that is not currently on the stack | `PyGenerator`, `resumeGen` in `src/vm.ts` |
| `sorted(key=f)` and `map` are written in Python | `src/prelude.ts` |
| A built-in is saved as its name, code as its index | `src/snapshot.ts` |

## 3. Data flow

1. `Sandbox.create(source)` tokenises, parses and compiles, giving a table of code objects.
2. The VM pushes a frame for the module and runs `exec`.
3. `exec` stops for one of four reasons: the program finished, it raised, it called an external function, or its slice of steps ran out.
4. In the last two cases `snapshot()` writes the state as text, and `seal()` compresses and signs it.
5. `Sandbox.restore()` compiles the source again, creates an empty object per node, fills them in, rebuilds hash tables, and is ready to continue.

## 4. File by file

**`lexer.ts`** turns text into tokens. Indentation becomes INDENT and DEDENT tokens. F-strings are split into literal text and expression sources.

**`parser.ts`** is recursive descent, with precedence climbing for binary operators. It counts nesting depth so that 50,000 minus signs give a syntax error, not a stack overflow.

**`compiler.ts`** works in two passes. `Analyzer` finds which names each scope binds and uses, and so which variables must live in cells shared between functions. `Unit` emits bytecode. The hardest part is `unwind`: a `return` inside `try/finally` inside a `for` must run the `finally` body and drop the loop iterator, with the return value still on the stack. `finally` bodies are emitted once per exit path, which can grow code exponentially when nested, so there is a cap on total instructions.

**`objects.ts`** defines the object model. Integers are JavaScript numbers while they are safe integers and BigInts beyond that, never both. Floats are boxed so that `1` and `1.0` stay different.

**`types.ts`** holds the built-in classes and `typeOf`.

**`numbers.ts`** has the arithmetic rules: floor division rounds down, `%` takes the sign of the divisor, big-integer true division rounds correctly.

**`format.ts`** prints floats and implements format specs. Rounding uses exact BigInt arithmetic, since JavaScript's `toFixed` rounds ties differently from Python.

**`ops.ts`** has the generic operations: equality, ordering, hashing, `repr`, iteration, indexing and attributes. Attribute lookup only consults `Map`s, so `[].constructor` is simply not found.

**`vm.ts`** has the main loop, calls, exception unwinding and metering. Read `exec`, then `unwind`, then `finishFrame`.

**`builtins.ts`, `methods.ts`, `modules.ts`** are the native library.

**`prelude.ts`** is the library written in Python. After loading, everything in it is marked static, because all sandboxes in the process share it. Programs may not modify it.

**`regex.ts`** compiles a pattern to a small instruction set and runs it with an explicit backtracking stack.

**`heap.ts`** lists the children of every object type and measures live memory.

**`snapshot.ts`** saves and restores. **`seal.ts`** adds compression and an HMAC signature.

**`sandbox.ts`** is the public API. **`cli.ts`** is a thin layer over it.

## 5. Design decisions

**Explicit frames, not re-execution.** Another way to get resumable programs is to record the result of every external call and replay the program from the start (my `durable-workflows` project does this). Replay needs little interpreter support, but it demands deterministic code and its cost grows with history. Snapshots cost in proportion to live data and make no demands on the program, but you must own the interpreter.

**A subset interpreter, not CPython compiled to WebAssembly.** Pyodide runs real CPython with all its libraries. A whole-memory snapshot of it is possible but large, and you cannot meter individual steps easily. A subset gives small snapshots and precise limits, at the price of compatibility.

**TypeScript.** It runs in servers and browsers with one codebase. The cost is speed: Monty, in Rust, takes 1/1.753 of the time on the benchmarks here.

**Library callbacks in bytecode.** The alternative is to forbid pausing inside `sorted` or `map`. Moving those functions to Python removes the restriction for the common cases. It remains for special methods such as `__eq__` called from native code, because making every comparison resumable would complicate every native operation. Lua has the same boundary: a coroutine cannot yield across a C function.

**Lazy arguments are drained in bytecode.** For `sum(f(x) for x in y)`, the VM first runs a small Python function that collects the generator into a list, then calls the native `sum`. `any` and `all` are treated separately because they must stop early.

**Memory by tracing.** CPython sandboxes can count allocations and frees. JavaScript has no `free` to observe. Counting only allocations would stop any long program, so the VM counts allocations until half the limit is used, then walks the heap to find what is really alive. The cost per allocated byte stays bounded, and between instructions the accounted heap stays within 1.5 times the limit.

**Limits cannot be caught.** A `LimitError` is not a Python exception. If it were, `while True: try: ... except: pass` would defeat it.

**Refusing rather than guessing.** Defining `__new__` or subclassing `dict` raises an error that says it is unsupported. Silent differences are worse than missing features, because the caller cannot see them.

## 6. The evaluation

**Differential fuzzing (`bench/fuzz.mjs`).** A generator writes random programs with loops, exceptions, generators, classes, formatting and so on. Each runs here and in CPython. Output must match exactly, and so must the final exception and its message. Three details matter:

- Early versions mostly died at the first exception and tested little. Guarding each statement with `try` fixed that.
- Programs that hit the integer size cap are excluded, because the difference is documented. The report counts them.
- The published run uses seeds that were not used for debugging. The first such run found four mismatching programs, with two causes, that 21,000 debugging seeds had missed. Both were fixed, and the published figure comes from a further unseen range.

**Real programs (`bench/conformance.mjs`).** MBPP and HumanEval solutions with their tests. Each mismatch is sorted into a cause.

**Snapshot transparency (`bench/snapshots.mjs`).** Each program runs once straight through, then again while being saved, discarded and rebuilt about 40 times. Output, result, exception and final step count must match, and saving a restored program must give identical bytes. The step count is a sensitive test: almost any difference in state changes it.

**Planted bugs (`bench/mutants.mjs`).** A check that never fails may be blind. Twelve bugs are planted in the snapshot code, one at a time. At first only 11 were caught: no generated program iterated over a dict with deleted entries. The generator was extended, and now all 12 are.

**Attacks (`bench/run_attacks.mjs`).** 64 hostile programs, each in its own process, with time and memory recorded.

**Comparison (`bench/compare.mjs`).** Reports medians of 15 runs. Read the caveats in the README before quoting a number.

## 7. Interview questions

**1. Why can't you snapshot an ordinary interpreter?**
Its state is partly on the host's call stack, as native return addresses and local variables. Those are not accessible, and would mean nothing in another process. This VM keeps frames as records on its own stack.

**2. How do snapshots handle cycles and shared objects?**
Each object gets an index the first time it is seen, and references are indices. Restoring takes two passes: create all objects empty, then fill in their fields. A cycle is then just an index to an object that already exists.

**3. Why store the source rather than the bytecode?**
It is smaller and safer. Compilation is deterministic, so index 7 means the same function after recompiling. Loading bytecode from a snapshot would also allow malformed instructions that the compiler can never produce.

**4. Is it safe to load a snapshot from a user?**
Not without checking it. It cannot name host objects, only sandbox built-ins, but its owner could change variables or the source. `seal` signs it with HMAC-SHA256, and `unseal` compares in constant time before decompressing.

**5. How does the step limit work inside a native call?**
Native operations call `charge(n)` with an amount based on operand size. If the budget cannot cover it, `charge` throws immediately. The regex matcher charges as it goes.

**6. Why write a regex engine?**
Backtracking engines take exponential time on some patterns. With the host's engine that happens inside one uninterruptible call. An alternative is a linear-time engine such as RE2, but it cannot support backreferences and lookaround, which Python programs use.

**7. How do exceptions work without host exceptions?**
Each frame has a block stack. `SETUP_TRY` pushes a record with the handler address and stack depth. When something raises, `unwind` pops blocks and frames until it finds a handler, truncates the value stack, and jumps. Native code does throw a JavaScript exception, `PyError`, which the loop catches and passes to the same routine.

**8. How are generators implemented?**
A generator owns a frame. `next()` pushes the frame onto the stack, `yield` pops it and gives the value to the caller. Each frame has a return mode saying what to do with its result, for example "feed a for loop" or "discard and return the new instance".

**9. Why count memory by tracing, and what does it cost?**
JavaScript exposes neither object sizes nor frees. A trace costs time proportional to the live heap, and happens only after `limit / 2` bytes of new allocation, so the cost per byte allocated is bounded.

**10. What is the real memory use compared with the limit?**
Up to 332 MB above the idle process with a 64 MiB limit, in the attack suite. The accounting bounds growth but is not a hard cap. In production I would also set a limit on the process.

**11. How do you know a restored program behaves the same?**
Over 100,000 save and restore points were compared with uninterrupted runs, including exact step counts. Twelve planted bugs were all detected, which shows the comparison can fail.

**12. What could still escape?**
A bug in a native function that exposes a host object, or a V8 vulnerability. The design narrows the first: attributes are looked up only in Maps, host values are copied across the boundary, and shared objects are read-only. For stronger isolation, run it in a separate process.

**13. Why is it slower than CPython, and what would you do about it?**
Values are dynamically checked, frames are allocated per call, and dispatch goes through one large switch. Next steps would be inline caches for attribute lookup, combined instructions for common pairs such as compare-and-jump, and reusing frames.

**14. What was the hardest bug?**
A good one to discuss is `sum`. CPython 3.12 adds floats with error compensation, but drops the compensation if it meets an integer wider than 64 bits. Only random testing with fresh seeds found that. Another is `print`: it writes arguments one by one, so when the third fails to convert, the first two have already been printed.

**15. How does this differ from Monty?**
Monty is faster, more mature and runs in worker processes. It can be saved when it calls out to the host. This one can also be saved at any instruction, which allows time slicing, moving long computations, and the timeline in the browser page.

## 8. What to study next

- CPython's own bytecode and evaluation loop: [the `dis` module](https://docs.python.org/3/library/dis.html) and [InternalDocs](https://github.com/python/cpython/tree/main/InternalDocs)
- [Crafting Interpreters](https://craftinginterpreters.com/), part III, for bytecode VMs
- [Regular Expression Matching Can Be Simple And Fast](https://swtch.com/~rsc/regexp/regexp1.html), Russ Cox
- [Lua manual, section 4.5](https://www.lua.org/manual/5.4/manual.html#4.5), on yielding across C calls
- [CSmith](https://users.cs.utah.edu/~regehr/papers/pldi11-preprint.pdf), on testing compilers with random programs
- [The Python data model](https://docs.python.org/3/reference/datamodel.html), for special methods
- [pydantic-monty](https://github.com/pydantic/monty), to compare design choices

Exercises: add `__hash__` support (think about what happens when two unequal objects have equal hashes), add the `match` statement, or let several external calls be pending at once.
