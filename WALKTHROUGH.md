# How it works

Longer notes on the parts that aren't obvious from the code.

## The rule

Between two instructions, everything about the program is in plain objects that can be reached from
`vm.frames` and `vm.globals`. No closures, no JavaScript iterators, no promises.

It sounds simple, but it reaches into odd places:

- Dicts are an array plus an index (`Table` in `objects.ts`). A JavaScript `Map` would do, except that
  you can't ask its iterator where it has got to.
- Looping over a list uses a small record with the list and a position.
- A generator is a call frame that isn't on the stack at the moment. `next()` puts it on and `yield`
  takes it off.
- `sorted`, `map` and most of `itertools` and `functools` are written in Python, in `prelude.ts`. A
  call to the outside from a sort key can then be paused like any other.

## Saving

A snapshot is a numbered list of objects that refer to each other by number. That takes care of things
that are shared, and of lists that contain themselves. Loading goes round twice: first make every
object, empty, then fill them all in.

The bytecode isn't saved. The source is, and it's compiled again. Compiling the same source always
gives the same result, so "function 7, instruction 12" still means the same thing. It's smaller, and
nobody can hand you made-up bytecode that the compiler would never have produced.

Built-in functions are saved by name.

## Limits

Counting instructions isn't enough, because `[0] * 10**9` is one instruction. So built-in operations
charge for the size of what they work on, and refuse if the result would be far too big.

Memory is harder. JavaScript won't tell you how big an object is, or when it's freed. The interpreter
adds up what it allocates, and each time that reaches half of the limit, it walks through everything
still in use and counts it properly.

Hitting a limit isn't a Python exception. If it were, `while True: try: ... except: pass` would carry
on for ever.

## `return` inside `finally` inside a loop

The hardest part of the compiler. A `return` in a `try` in a `for` has to run the `finally`, and throw
away the loop's iterator, and keep the return value safe while it does. `unwind` in `compiler.ts` writes
out a copy of the `finally` body for each way of leaving. Nest enough of them and the code doubles each
time, so there's a cap on its total size.

## Getting out

The usual way out of a Python sandbox is to start from any object and climb to something useful, as in
`().__class__.__base__.__subclasses__()`. Here, attributes are only ever looked up in the interpreter's
own tables, never on the JavaScript object. `[].constructor` just isn't found. Values going in and out
are copied, and the built-in library that all programs share is read-only.

## What random testing found

The generator (`bench/fuzz.mjs`) was not much use at first. Most programs hit an error on an early line
and stopped there. Wrapping each statement in a `try` fixed that.

The best find was in `sum`. CPython 3.12 adds up floats with a correction for rounding errors, but drops
the correction if it meets an integer that doesn't fit in 64 bits. 21,000 programs went by without
showing that. It only came up in a fresh batch, which is why the published run uses programs that were
never used for fixing anything.

The check on snapshots had a blind spot too. One of the 12 deliberate bugs got past it, because no
generated program looped over a dict after deleting from it. Now some do.

## Other ways to do this

You could record the answer to every outside call, and get back to where you were by running the program
again from the start. My `durable-workflows` project works like that. It needs no special interpreter,
but the program has to do exactly the same thing each time, and a long history takes longer to replay.

You could also run the real CPython in WebAssembly, as Pyodide does, and save all of its memory. You'd
get all of Python, but much bigger snapshots, and no simple way to count steps.

## Making it faster

Every attribute is looked up from scratch, every call makes a new frame, and every instruction goes
through one big `switch`. Remembering attribute lookups and joining common pairs of instructions would
be the first things to try.

## Reading

- [Crafting Interpreters](https://craftinginterpreters.com/), part III, for bytecode interpreters
- [The `dis` module](https://docs.python.org/3/library/dis.html), to see what CPython does
- [Regular Expression Matching Can Be Simple And Fast](https://swtch.com/~rsc/regexp/regexp1.html), on
  why some patterns take for ever
- [Lua's manual, section 4.5](https://www.lua.org/manual/5.4/manual.html#4.5). Lua can't pause across a
  C function either, for the same reason.
