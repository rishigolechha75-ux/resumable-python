/**
 * The interpreter loop.
 *
 * All execution state lives in `frames` (plain records) and the objects they
 * reach. The loop checks a step budget before every instruction, so it can stop
 * between any two of them; because nothing is held on the JS stack at that
 * point, the program can be serialised there and continued elsewhere.
 *
 * The exception is user code called from native code (a __eq__ during `x in
 * list`, say). That runs in a nested loop, and while one is active the VM will
 * not pause and external calls raise an error: the same restriction Lua has on
 * yielding across a C call.
 */
import { formatValue, strRepr } from './format.ts';
import {
  Block, Frame, LimitError, NOT_IMPLEMENTED, PyBuiltin, PyCell, PyClass, PyClassMethod, type PyCode, PyDict, PyError, PyException,
  PyExternal, PyFloat, PyFunction, PyGenerator, PyInstance, PyIter, PyList, PyMethod, PyModule, PyNS, PySet, PySlice, PyStatic, PyTuple,
  Ret, Table, type Value,
} from './objects.ts';
import { Bin, Cmp, FN_CLOSURE, FN_DEFAULTS, FN_KWDEFAULTS, Op } from './opcodes.ts';
import * as ops from './ops.ts';
import { liveBytes } from './heap.ts';
import { BUILTINS, CLASSES, err, EXC, isSub, T, typeName } from './types.ts';

export interface Limits {
  /** Total interpreter steps, including steps billed by native operations. */
  maxSteps: number;
  /** Live heap bytes, by the accounting in heap.ts. */
  maxMemory: number;
  maxOutput: number;
  maxRecursion: number;
}
export const DEFAULT_LIMITS: Limits = { maxSteps: 50_000_000, maxMemory: 64 << 20, maxOutput: 1 << 20, maxRecursion: 1000 };

/** Returned by call() when it pushed a frame instead of producing a value. */
export const PUSHED = new PyCell();
/** Drain marker: materialise argument 0, but only if it is the only one (min and max). */
export const SOLE_ARG = -1;
const MAX_NESTED_LOOPS = 60;

export interface PendingCall { name: string; args: Value[]; kwargs: Map<string, Value> }

export interface TraceEntry { name: string; line: number }

export class VM {
  frames: Frame[] = [];
  globals: PyNS;
  limits: Limits;
  output = '';
  outputBytes = 0;
  pending: PendingCall | null = null;
  result: Value = null;
  done = false;
  reprStack: Value[] = [];
  /** Times an integer was refused for its size. Lets the fuzzer tell this documented deviation from a bug. */
  intCapHits = 0;

  /** Steps left before the loop must take the slow path. */
  fuel = 0;
  /** Steps left after the current slice. */
  reserve: number;
  /** Fuel set aside while the slow path is being forced. */
  private parked = 0;
  private mustTrace = false;
  private wantPause = false;
  private sliced = false;
  nested = 0;

  /** Live bytes at the last heap trace, and bytes allocated since. */
  live = 0;
  allocated = 0;
  peakLive = 0;
  traces = 0;

  constructor(limits: Limits) {
    this.limits = limits;
    this.reserve = limits.maxSteps;
    this.globals = new PyNS();
    this.globals.m.set('__name__', '__main__');
  }

  get stepsUsed() { return this.limits.maxSteps - this.reserve - this.fuel - this.parked; }

  // ---- resource accounting ----

  /** Bills native work as interpreter steps. */
  charge(n: number) {
    this.fuel -= n;
    if (this.fuel < 0 && this.reserve + this.parked + this.fuel < 0) throw this.stepError();
  }
  private stepError() { return new LimitError('steps', `step limit of ${this.limits.maxSteps} exceeded`); }

  /**
   * Bills an allocation. JS gives no object sizes, so live memory is found by
   * tracing the heap after every maxMemory/2 bytes allocated. That bounds the
   * accounted heap to 1.5x the limit between instructions and 2x inside one
   * native operation, at amortised constant cost per byte.
   */
  alloc(n: number) {
    this.allocated += n;
    if (this.allocated > this.limits.maxMemory / 2) {
      if (this.live + this.allocated > this.limits.maxMemory * 2) throw this.memError();
      if (!this.mustTrace) { this.mustTrace = true; this.parked += this.fuel; this.fuel = 0; }
    }
  }
  /** Re-evaluates the trace trigger after counters were restored from a snapshot. */
  rearm() { this.mustTrace = this.allocated > this.limits.maxMemory / 2; }
  private memError() { return new LimitError('memory', `memory limit of ${this.limits.maxMemory} bytes exceeded`); }

  trace() {
    this.traces++;
    this.live = liveBytes(this);
    this.allocated = 0;
    this.mustTrace = false;
    if (this.live > this.peakLive) this.peakLive = this.live;
    if (this.live > this.limits.maxMemory) throw this.memError();
  }

  write(s: string) {
    this.outputBytes += s.length;
    if (this.outputBytes > this.limits.maxOutput) throw new LimitError('output', `output limit of ${this.limits.maxOutput} characters exceeded`);
    this.output += s;
  }

  /** Runs when fuel goes negative. Returns true if the loop should pause now. */
  private slow(): boolean {
    this.fuel += this.parked;
    this.parked = 0;
    if (this.mustTrace) { this.trace(); if (this.fuel >= 0) return false; }
    if (this.reserve + this.fuel < 0) throw this.stepError();
    if (this.sliced && !this.wantPause) this.wantPause = true;
    if (this.wantPause && this.nested === 0) return true;
    const more = Math.min(this.reserve, this.nested ? 256 - this.fuel : this.reserve);
    this.reserve -= more;
    this.fuel += more;
    if (this.fuel < 0) throw this.stepError();
    return false;
  }

  // ---- entry points ----

  start(code: PyCode) {
    const f = new Frame(code, this.globals, []);
    this.frames.push(f);
  }

  /** Runs until completion, an external call, or `slice` steps. Returns true if paused by the slice. */
  run(slice = Infinity): boolean {
    this.reserve += this.fuel + this.parked;
    this.parked = 0;
    this.sliced = slice < this.reserve;
    this.wantPause = false;
    this.fuel = Math.min(slice, this.reserve);
    this.reserve -= this.fuel;
    if (this.mustTrace) { this.parked = this.fuel; this.fuel = 0; }
    const r = this.loop(0);
    if (r === undefined) return this.pending === null;
    this.result = r;
    this.done = true;
    return false;
  }

  /** Supplies the result of the pending external call. */
  resolve(v: Value) { this.pending = null; this.frames[this.frames.length - 1].stack.push(v); }
  /** Makes the pending external call raise. */
  reject(e: PyException) { this.pending = null; if (!this.unwind(e, 0)) throw new PyError(e); }

  /** Calls a Python callable from native code and waits for it. */
  callSync(fn: Value, args: Value[], kw: Map<string, Value> | null = null): Value {
    const base = this.frames.length;
    if (this.nested >= MAX_NESTED_LOOPS) throw err('RecursionError', 'maximum recursion depth exceeded');
    this.nested++;
    try {
      const r = this.call(fn, args, kw);
      return r === PUSHED ? this.loop(base)! : r;
    } finally {
      this.nested--;
      this.frames.length = Math.min(this.frames.length, base);
    }
  }

  // ---- lookups ----

  prelude(name: string): Value { return PRELUDE.ns.m.get(name)!; }
  builtin(name: string): Value { return PRELUDE.ns.m.get(name) ?? BUILTINS.get(name)!; }
  /** Whether code belongs to the bundled library, whose frames are left out of tracebacks. */
  isPrelude(c: PyCode): boolean { return c.table === PRELUDE.codes; }
  newNS() { return new PyNS(); }
  isExc(e: unknown, name: string): boolean { return e instanceof PyError && isSub(e.exc.cls, EXC[name]); }

  // ---- calls ----

  /** Calls anything. Returns PUSHED if a frame now has to run to produce the result. */
  call(fn: Value, args: Value[], kw: Map<string, Value> | null): Value {
    if (fn instanceof PyMethod) { args.unshift(fn.self); fn = fn.fn; }
    if (fn instanceof PyFunction) return this.pushFunction(fn, args, kw);
    if (fn instanceof PyBuiltin) return this.callBuiltin(fn, args, kw);
    if (fn instanceof PyClass) return this.construct(fn, args, kw);
    if (fn instanceof PyExternal) {
      if (this.nested) throw err('RuntimeError', `external function '${fn.name}' called from code run by a native operation (a special method such as __eq__ or a sort comparison), where the program cannot be paused`);
      this.pending = { name: fn.name, args, kwargs: kw ?? new Map() };
      return PUSHED;
    }
    if (fn instanceof PyInstance) {
      const c = fn.cls.lookup('__call__');
      if (c !== undefined) return this.call(c, [fn, ...args], kw);
    }
    if (fn instanceof PyStatic) return this.call(fn.fn, args, kw);
    throw err('TypeError', `'${typeName(fn)}' object is not callable`);
  }

  callBuiltin(fn: PyBuiltin | PyClass, args: Value[], kw: Map<string, Value> | null): Value {
    for (let i of fn.drain) {
      if (i === SOLE_ARG) { if (args.length !== 1) continue; i = 0; }
      if (i < args.length && ops.isLazy(args[i]) && ops.isIterable(args[i])) {
        // Materialise the lazy argument in bytecode, where it can be paused, then retry this call.
        const kd = new PyDict();
        kw?.forEach((v, k) => kd.t.set(k, k, v));
        this.pushFunction(this.prelude('_drain') as PyFunction, [args[i]], null);
        const f = this.frames[this.frames.length - 1];
        f.ret = Ret.DRAIN;
        f.rd = new PyList([fn, i, kw ? kd : null, ...args]);
        return PUSHED;
      }
    }
    return fn instanceof PyClass ? fn.ctor!(this, args, kw) : fn.fn(this, args, kw);
  }

  construct(c: PyClass, args: Value[], kw: Map<string, Value> | null): Value {
    if (c.native && !c.isExc) {
      if (!c.ctor) throw err('TypeError', `cannot create '${c.name}' instances`);
      return this.callBuiltin(c, args, kw);
    }
    this.alloc(96);
    const o = c.isExc ? new PyException(c, args.slice()) : new PyInstance(c);
    const init = c.lookup('__init__');
    if (init instanceof PyFunction) {
      args.unshift(o);
      this.pushFunction(init, args, kw);
      const f = this.frames[this.frames.length - 1];
      f.ret = Ret.INIT;
      f.rd = o;
      return PUSHED;
    }
    if (kw?.size) throw err('TypeError', `${c.name}() takes no keyword arguments`);
    if (args.length && !c.isExc) throw err('TypeError', `${c.name}() takes no arguments`);
    return o;
  }

  pushFunction(fn: PyFunction, args: Value[], kw: Map<string, Value> | null): Value {
    const code = fn.code;
    if (this.frames.length >= this.limits.maxRecursion) throw err('RecursionError', 'maximum recursion depth exceeded');
    let locals: (Value | undefined)[];
    if (code.simple && kw === null && args.length === code.argcount) locals = args;
    else locals = this.bindArgs(fn, args, kw);
    this.allocated += 160;
    const f = new Frame(code, fn.globals, locals);
    f.func = fn;
    if (code.cellvars.length || fn.closure.length) {
      for (let i = 0; i < code.cellvars.length; i++) f.cells.push(new PyCell());
      for (const c of fn.closure) f.cells.push(c);
      for (let i = 0; i < code.cellParams.length; i += 2) f.cells[code.cellParams[i + 1]].v = locals[code.cellParams[i]];
    }
    if (code.isGen) {
      this.alloc(200);
      const g = new PyGenerator(f, code.qualname);
      f.gen = g;
      return g;
    }
    this.frames.push(f);
    return PUSHED;
  }

  private bindArgs(fn: PyFunction, args: Value[], kw: Map<string, Value> | null): (Value | undefined)[] {
    const c = fn.code;
    const name = c.qualname;
    const total = c.argcount + c.kwonly;
    const locals: (Value | undefined)[] = new Array(total).fill(undefined);
    const n = Math.min(args.length, c.argcount);
    for (let i = 0; i < n; i++) locals[i] = args[i];
    let extra: PyDict | null = null;
    if (c.vararg) locals.push(new PyTuple(args.slice(c.argcount)));
    if (c.kwarg) { extra = new PyDict(); locals.push(extra); }
    if (kw) {
      for (const [k, v] of kw) {
        const i = c.varnames.indexOf(k);
        if (i >= c.posonly && i < total) {
          if (locals[i] !== undefined) throw err('TypeError', `${name}() got multiple values for argument '${k}'`);
          locals[i] = v;
        } else if (extra) extra.t.set(ops.hashKey(this, k), k, v);
        else if (i >= 0 && i < c.posonly) throw err('TypeError', `${name}() got some positional-only arguments passed as keyword arguments: '${k}'`);
        else throw err('TypeError', `${name}() got an unexpected keyword argument '${k}'`);
      }
    }
    const nd = fn.defaults.length;
    if (args.length > c.argcount && !c.vararg) {
      const takes = nd ? `from ${c.argcount - nd} to ${c.argcount} positional arguments` : `${c.argcount} positional argument${c.argcount === 1 ? '' : 's'}`;
      throw err('TypeError', `${name}() takes ${takes} but ${args.length} ${args.length === 1 ? 'was' : 'were'} given`);
    }
    const missing: string[] = [];
    for (let i = 0; i < c.argcount; i++) {
      if (locals[i] !== undefined) continue;
      const d = i - (c.argcount - nd);
      if (d >= 0) locals[i] = fn.defaults[d]; else missing.push(c.varnames[i]);
    }
    if (missing.length) throw this.missing(name, 'positional', missing);
    for (let i = c.argcount; i < total; i++) {
      if (locals[i] !== undefined) continue;
      const d = fn.kwdefaults?.t.get(c.varnames[i]);
      if (d !== undefined) locals[i] = d; else missing.push(c.varnames[i]);
    }
    if (missing.length) throw this.missing(name, 'keyword-only', missing);
    return locals;
  }
  private missing(fn: string, kind: string, names: string[]): PyError {
    const q = names.map((n) => `'${n}'`);
    const list = q.length === 1 ? q[0] : q.length === 2 ? q.join(' and ') : `${q.slice(0, -1).join(', ')}, and ${q[q.length - 1]}`;
    return err('TypeError', `${fn}() missing ${names.length} required ${kind} argument${names.length === 1 ? '' : 's'}: ${list}`);
  }

  /** Pushes a generator's frame so that it continues with `sent` as the value of its yield. */
  resumeGen(g: PyGenerator, sent: Value, ret: Ret, rn = 0): boolean {
    if (g.running) throw err('ValueError', 'generator already executing');
    if (!g.frame) return false;
    if (this.frames.length >= this.limits.maxRecursion) throw err('RecursionError', 'maximum recursion depth exceeded');
    if (g.started) g.frame.stack.push(sent);
    else if (sent !== null) throw err('TypeError', "can't send non-None value to a just-started generator");
    g.started = g.running = true;
    g.frame.ret = ret;
    g.frame.rn = rn;
    g.frame.rd = null;
    this.frames.push(g.frame);
    return true;
  }

  // ---- exceptions ----

  /**
   * Finds a handler for `e`, popping frames down to `base`. Returns false if
   * none exists, leaving frames.length === base.
   */
  private unwind(e: PyException, base: number): boolean {
    while (this.frames.length > base) {
      const f = this.frames[this.frames.length - 1];
      const seen = e.tb[e.tb.length - 1];
      if (e.tb.length < 64 && !this.isPrelude(f.code) && !(seen && seen[2] === this.frames.length && seen[0] === f.code.name)) {
        this.allocated += 64;
        e.tb.push([f.code.name, f.code.lines[Math.max(0, f.pc - 2) >> 1] ?? 0, this.frames.length]);
      }
      const b = f.blocks.pop();
      if (b) {
        f.stack.length = b.depth;
        f.excs.length = b.excs;
        f.excs.push(e);
        f.stack.push(e);
        f.pc = b.handler;
        return true;
      }
      this.frames.pop();
      const stop = isSub(e.cls, EXC.StopIteration);
      if (f.gen) {
        f.gen.frame = null;
        f.gen.running = false;
        if (stop) { const r = new PyException(EXC.RuntimeError, ['generator raised StopIteration']); r.cause = r.context = e; r.tb = e.tb; e = r; }
      } else if (stop && this.frames.length > 0) {
        // A user-defined __next__ signalling exhaustion.
        const caller = this.frames[this.frames.length - 1];
        if (f.ret === Ret.FOR) { caller.stack.pop(); caller.pc = f.rn; return true; }
        if (f.ret === Ret.SEND) { caller.stack.length -= 1; caller.stack.push(e.args[0] ?? null); caller.pc = f.rn; return true; }
        if (f.ret === Ret.NEXT && f.rd instanceof PyTuple && f.rd.items.length) {
          if (this.frames.length <= base) { this.nextDefault = f.rd.items[0]; return false; }
          caller.stack.push(f.rd.items[0]);
          return true;
        }
      }
    }
    this.unwound = e;
    return false;
  }
  private unwound: PyException | null = null;
  private nextDefault: Value | undefined;

  /** The exception being handled by the innermost active except block, across frames. */
  private handled(): PyException | null {
    for (let i = this.frames.length - 1; i >= 0; i--) { const x = this.frames[i].excs; if (x.length) return x[x.length - 1]; }
    return null;
  }

  private makeRaised(v: Value): PyException {
    if (v instanceof PyException) return v;
    if (v instanceof PyClass && v.isExc) { const e = this.callSync(v, []); if (e instanceof PyException) return e; }
    throw err('TypeError', 'exceptions must derive from BaseException');
  }

  // ---- the loop ----

  /**
   * Executes until frames.length drops to `base`, returning the value produced.
   * Returns undefined when paused or waiting on an external call (base 0 only).
   */
  loop(base: number): Value | undefined {
    for (;;) {
      try {
        return this.exec(base);
      } catch (e) {
        let exc: PyException;
        if (e instanceof PyError) exc = e.exc;
        else if (e instanceof RangeError && /call stack/i.test(e.message)) exc = err('RecursionError', 'maximum recursion depth exceeded').exc;
        else throw e;
        this.reprStack.length = 0;
        if (exc.context === null) { const h = this.handled(); if (h !== exc) exc.context = h; }
        if (!this.unwind(exc, base)) {
          if (this.nextDefault !== undefined) { const d = this.nextDefault; this.nextDefault = undefined; return d; }
          throw new PyError(this.unwound!);
        }
      }
    }
  }

  private exec(base: number): Value | undefined {
    const frames = this.frames;
    let f = frames[frames.length - 1];
    let code = f.code.ops;
    let stack = f.stack;
    let locals = f.locals;
    let consts = f.code.consts;
    let names = f.code.names;
    let r: Value | undefined;

    for (;;) {
      if (--this.fuel < 0 && this.slow()) { this.fuel++; return undefined; }
      const pc = f.pc;
      const arg = code[pc + 1];
      f.pc = pc + 2;
      // Cases either `continue` (staying in this frame) or `break` to reload the current frame.
      switch (code[pc] as Op) {
        case Op.NOP: continue;
        case Op.LOAD_CONST: stack.push(consts[arg]); continue;
        case Op.LOAD_FAST: {
          const v = locals[arg];
          if (v === undefined) throw err('UnboundLocalError', `cannot access local variable '${f.code.varnames[arg]}' where it is not associated with a value`);
          stack.push(v);
          continue;
        }
        case Op.STORE_FAST: locals[arg] = stack.pop(); continue;
        case Op.DELETE_FAST:
          if (locals[arg] === undefined) throw err('UnboundLocalError', `cannot access local variable '${f.code.varnames[arg]}' where it is not associated with a value`);
          locals[arg] = undefined;
          continue;
        case Op.LOAD_DEREF: {
          const v = f.cells[arg].v;
          if (v === undefined) {
            const own = arg < f.code.cellvars.length;
            const name = own ? f.code.cellvars[arg] : f.code.freevars[arg - f.code.cellvars.length];
            throw own ? err('UnboundLocalError', `cannot access local variable '${name}' where it is not associated with a value`) : err('NameError', `cannot access free variable '${name}' where it is not associated with a value in enclosing scope`);
          }
          stack.push(v);
          continue;
        }
        case Op.STORE_DEREF: f.cells[arg].v = stack.pop(); continue;
        case Op.DELETE_DEREF: f.cells[arg].v = undefined; continue;
        case Op.LOAD_CLOSURE: stack.push(f.cells[arg]); continue;
        case Op.LOAD_GLOBAL: {
          let v = f.globals.m.get(names[arg]);
          if (v === undefined) v = BUILTIN_NS.get(names[arg]);
          if (v !== undefined) { stack.push(v); continue; }
          throw err('NameError', `name '${names[arg]}' is not defined`);
        }
        case Op.STORE_GLOBAL: this.allocated += 16; f.globals.m.set(names[arg], stack.pop()!); continue;
        case Op.DELETE_GLOBAL: if (!f.globals.m.delete(names[arg])) throw err('NameError', `name '${names[arg]}' is not defined`); continue;
        case Op.LOAD_NAME: {
          const n = names[arg];
          let v = f.ns!.m.get(n);
          if (v === undefined) v = f.globals.m.get(n);
          if (v === undefined) v = BUILTIN_NS.get(n);
          if (v === undefined) throw err('NameError', `name '${n}' is not defined`);
          stack.push(v);
          continue;
        }
        case Op.STORE_NAME: f.ns!.m.set(names[arg], stack.pop()!); continue;
        case Op.DELETE_NAME: if (!f.ns!.m.delete(names[arg])) throw err('NameError', `name '${names[arg]}' is not defined`); continue;

        case Op.LOAD_ATTR: {
          const o = stack[stack.length - 1];
          if (o instanceof PyInstance) {
            const v = o.attrs.get(names[arg]);
            if (v !== undefined && o.cls.lookup(names[arg]) === undefined) { stack[stack.length - 1] = v; continue; }
          }
          stack[stack.length - 1] = ops.getAttr(this, o, names[arg]);
          continue;
        }
        case Op.STORE_ATTR: { const o = stack.pop()!; ops.setAttr(this, o, names[arg], stack.pop()!); continue; }
        case Op.DELETE_ATTR: ops.delAttr(this, stack.pop()!, names[arg]); continue;
        case Op.LOAD_METHOD: {
          // Pushes (function, self) for methods, avoiding a bound-method object, or (None cell, callable).
          const o = stack[stack.length - 1];
          const n = names[arg];
          if (o instanceof PyInstance) {
            if (!o.attrs.has(n)) {
              const m = o.cls.lookup(n);
              if (m instanceof PyFunction) { stack[stack.length - 1] = m; stack.push(o); continue; }
            }
          } else if (o instanceof PyList) {
            const m = T.list.ns.m.get(n);
            if (m !== undefined) { stack[stack.length - 1] = m; stack.push(o); continue; }
          } else if (typeof o === 'string') {
            const m = T.str.ns.m.get(n);
            if (m !== undefined) { stack[stack.length - 1] = m; stack.push(o); continue; }
          }
          const v = ops.getAttr(this, o, n);
          stack[stack.length - 1] = NO_SELF;
          stack.push(v);
          continue;
        }

        case Op.SUBSCR: {
          const i = stack.pop()!;
          const o = stack[stack.length - 1];
          if (o instanceof PyList && typeof i === 'number') {
            const v = o.items[i < 0 ? i + o.items.length : i];
            if (v !== undefined) { stack[stack.length - 1] = v; continue; }
          }
          stack[stack.length - 1] = ops.getItem(this, o, i);
          continue;
        }
        case Op.STORE_SUBSCR: {
          const i = stack.pop()!;
          const o = stack.pop()!;
          const v = stack.pop()!;
          if (o instanceof PyList && typeof i === 'number' && i >= 0 && i < o.items.length) { o.items[i] = v; continue; }
          ops.setItem(this, o, i, v);
          continue;
        }
        case Op.DELETE_SUBSCR: { const i = stack.pop()!; ops.delItem(this, stack.pop()!, i); continue; }

        case Op.BINARY: case Op.INPLACE: {
          const b = stack.pop()!;
          const a = stack[stack.length - 1];
          if (typeof a === 'number' && typeof b === 'number') {
            let v = NaN;
            if (arg === Bin.ADD) v = a + b;
            else if (arg === Bin.SUB) v = a - b;
            else if (arg === Bin.MUL) v = a * b + 0;
            else if (arg === Bin.MOD && a >= 0 && b > 0) v = a % b;
            if (Number.isSafeInteger(v)) { stack[stack.length - 1] = v; continue; }
          } else if (a instanceof PyFloat && b instanceof PyFloat && arg <= Bin.MUL) {
            this.allocated += 16;
            stack[stack.length - 1] = new PyFloat(arg === Bin.ADD ? a.v + b.v : arg === Bin.SUB ? a.v - b.v : a.v * b.v);
            continue;
          }
          this.allocated += 16;
          stack[stack.length - 1] = ops.binary(this, arg, a, b, code[pc] === Op.INPLACE);
          continue;
        }
        case Op.COMPARE: {
          const b = stack.pop()!;
          const a = stack[stack.length - 1];
          if (typeof a === 'number' && typeof b === 'number') {
            switch (arg as Cmp) {
              case Cmp.LT: stack[stack.length - 1] = a < b; continue;
              case Cmp.LE: stack[stack.length - 1] = a <= b; continue;
              case Cmp.EQ: stack[stack.length - 1] = a === b; continue;
              case Cmp.NE: stack[stack.length - 1] = a !== b; continue;
              case Cmp.GT: stack[stack.length - 1] = a > b; continue;
              case Cmp.GE: stack[stack.length - 1] = a >= b; continue;
            }
          }
          stack[stack.length - 1] = ops.compare(this, arg, a, b);
          continue;
        }
        case Op.UNARY: {
          const v = stack[stack.length - 1];
          stack[stack.length - 1] = arg === 0 ? !(typeof v === 'boolean' ? v : ops.truth(this, v)) : this.unary(arg, v);
          continue;
        }
        case Op.POP: stack.pop(); continue;
        case Op.DUP: stack.push(stack[stack.length - 1]); continue;
        case Op.DUP2: stack.push(stack[stack.length - 2], stack[stack.length - 1]); continue;
        case Op.ROT2: { const a = stack.pop()!; const b = stack.pop()!; stack.push(a, b); continue; }
        case Op.ROT3: { const a = stack.pop()!; const b = stack.pop()!; const c = stack.pop()!; stack.push(a, c, b); continue; }

        case Op.JUMP: f.pc = arg; continue;
        case Op.JUMP_IF_FALSE: { const v = stack.pop()!; if (v === false || (v !== true && !ops.truth(this, v))) f.pc = arg; continue; }
        case Op.JUMP_IF_TRUE: { const v = stack.pop()!; if (v === true || (v !== false && ops.truth(this, v))) f.pc = arg; continue; }
        case Op.JUMP_IF_FALSE_OR_POP: if (!ops.truth(this, stack[stack.length - 1])) f.pc = arg; else stack.pop(); continue;
        case Op.JUMP_IF_TRUE_OR_POP: if (ops.truth(this, stack[stack.length - 1])) f.pc = arg; else stack.pop(); continue;

        case Op.BUILD_TUPLE: this.alloc(48 + arg * 8); stack.push(new PyTuple(popN(stack, arg))); continue;
        case Op.BUILD_LIST: this.alloc(56 + arg * 8); stack.push(new PyList(popN(stack, arg))); continue;
        case Op.BUILD_SET: {
          this.alloc(120 + arg * 24);
          const s = new PySet();
          for (const v of popN(stack, arg)) s.t.set(ops.hashKey(this, v), v, null);
          stack.push(s);
          continue;
        }
        case Op.BUILD_MAP: {
          this.alloc(120 + arg * 40);
          const d = new PyDict();
          const kv = popN(stack, arg * 2);
          for (let i = 0; i < kv.length; i += 2) d.t.set(ops.hashKey(this, kv[i]), kv[i], kv[i + 1]);
          stack.push(d);
          continue;
        }
        case Op.LIST_APPEND: { this.alloc(8); const v = stack.pop()!; (stack[stack.length - arg] as PyList).items.push(v); continue; }
        case Op.SET_ADD: { this.alloc(24); const v = stack.pop()!; (stack[stack.length - arg] as PySet).t.set(ops.hashKey(this, v), v, null); continue; }
        case Op.MAP_ADD: {
          this.alloc(40);
          const v = stack.pop()!; const k = stack.pop()!;
          (stack[stack.length - arg] as PyDict).t.set(ops.hashKey(this, k), k, v);
          continue;
        }
        case Op.LIST_EXTEND: {
          const v = stack.pop()!;
          if (!ops.isIterable(v)) throw err('TypeError', `Value after * must be an iterable, not ${typeName(v)}`);
          ops.extend(this, stack[stack.length - 1] as PyList, v);
          continue;
        }
        case Op.SET_UPDATE: {
          const v = stack.pop()!;
          const t = (stack[stack.length - 1] as PySet).t;
          for (const x of ops.toArray(this, v)) { this.alloc(24); t.set(ops.hashKey(this, x), x, null); }
          continue;
        }
        case Op.DICT_UPDATE: case Op.DICT_MERGE: {
          const v = stack.pop()!;
          const t = (stack[stack.length - 1] as PyDict).t;
          if (!(v instanceof PyDict)) throw err('TypeError', code[pc] === Op.DICT_MERGE ? `argument after ** must be a mapping, not ${typeName(v)}` : `'${typeName(v)}' object is not a mapping`);
          this.charge(v.t.size);
          for (let i = 0; i < v.t.keys.length; i++) {
            const k = v.t.keys[i];
            if (k === undefined) continue;
            if (code[pc] === Op.DICT_MERGE) {
              if (typeof k !== 'string') throw err('TypeError', 'keywords must be strings');
              if (t.has(v.t.ckeys[i]!)) throw err('TypeError', `got multiple values for keyword argument '${k}'`);
            }
            this.alloc(40);
            t.set(v.t.ckeys[i]!, k, v.t.vals[i]);
          }
          continue;
        }
        case Op.LIST_TO_TUPLE: stack.push(new PyTuple((stack.pop() as PyList).items)); continue;
        case Op.BUILD_SLICE: { const c = stack.pop()!; const b = stack.pop()!; const a = stack.pop()!; stack.push(new PySlice(a, b, c)); continue; }
        case Op.FORMAT: {
          const spec = stack.pop() as string;
          let v = stack.pop()!;
          if (arg === 1) v = ops.repr(this, v); else if (arg === 2) v = ops.str(this, v); else if (arg === 3) v = strRepr(ops.str(this, v), true);
          stack.push(this.format(v, spec));
          continue;
        }
        case Op.BUILD_STRING: { const s = popN(stack, arg).join(''); this.alloc(24 + s.length); this.charge(s.length >> 8); stack.push(s); continue; }
        case Op.UNPACK: {
          const v = stack.pop()!;
          if (!(v instanceof PyTuple || v instanceof PyList) && !ops.isIterable(v)) throw err('TypeError', `cannot unpack non-iterable ${typeName(v)} object`);
          const xs = v instanceof PyTuple || v instanceof PyList ? v.items : this.take(v, arg + 1);
          if (xs.length !== arg) throw err('ValueError', xs.length > arg ? `too many values to unpack (expected ${arg})` : `not enough values to unpack (expected ${arg}, got ${xs.length})`);
          for (let i = arg - 1; i >= 0; i--) stack.push(xs[i]);
          continue;
        }
        case Op.UNPACK_EX: {
          const before = arg & 4095; const after = arg >> 12;
          const v = stack.pop()!;
          if (!ops.isIterable(v)) throw err('TypeError', `cannot unpack non-iterable ${typeName(v)} object`);
          const xs = ops.toArray(this, v);
          if (xs.length < before + after) throw err('ValueError', `not enough values to unpack (expected at least ${before + after}, got ${xs.length})`);
          this.alloc(56 + xs.length * 8);
          for (let i = 0; i < after; i++) stack.push(xs[xs.length - 1 - i]);
          stack.push(new PyList(xs.slice(before, xs.length - after)));
          for (let i = before - 1; i >= 0; i--) stack.push(xs[i]);
          continue;
        }

        case Op.GET_ITER: {
          const o = stack[stack.length - 1];
          if (o instanceof PyInstance) {
            const m = o.cls.lookup('__iter__');
            if (m instanceof PyFunction) { stack.pop(); r = this.pushFunction(m, [o], null); if (r !== PUSHED) { stack.push(r); continue; } break; }
          }
          this.allocated += 40;
          stack[stack.length - 1] = ops.getIter(this, o);
          continue;
        }
        case Op.FOR_ITER: {
          const it = stack[stack.length - 1];
          if (it instanceof PyIter) {
            const v = ops.nextNative(this, it);
            if (v !== undefined) stack.push(v); else { stack.pop(); f.pc = arg; }
            continue;
          }
          if (it instanceof PyGenerator) {
            if (!this.resumeGen(it, null, Ret.FOR, arg)) { stack.pop(); f.pc = arg; continue; }
            break;
          }
          this.pushNext(it, Ret.FOR, arg);
          break;
        }
        case Op.SEND: {
          const v = stack.pop()!;
          const it = stack[stack.length - 1];
          if (it instanceof PyGenerator) {
            if (!this.resumeGen(it, v, Ret.SEND, arg)) { stack[stack.length - 1] = null; f.pc = arg; continue; }
            break;
          }
          if (it instanceof PyIter) {
            const x = ops.nextNative(this, it);
            if (x !== undefined) stack.push(x); else { stack[stack.length - 1] = null; f.pc = arg; }
            continue;
          }
          this.pushNext(it, Ret.SEND, arg);
          break;
        }

        case Op.CALL: {
          const args = popN(stack, arg);
          r = this.call(stack.pop()!, args, null);
          if (r !== PUSHED) { stack.push(r); continue; }
          if (this.pending) return undefined;
          break;
        }
        case Op.CALL_METHOD: {
          const fn = stack[stack.length - arg - 2];
          let args: Value[];
          if (fn === NO_SELF) { args = popN(stack, arg); const g = stack.pop()!; stack.pop(); r = this.call(g, args, null); }
          else {
            args = popN(stack, arg + 1);
            stack.pop();
            r = fn instanceof PyFunction ? this.pushFunction(fn, args, null) : this.callBuiltin(fn as PyBuiltin, args, null);
          }
          if (r !== PUSHED) { stack.push(r); continue; }
          if (this.pending) return undefined;
          break;
        }
        case Op.CALL_KW: {
          const names = (stack.pop() as PyTuple).items as string[];
          const args = popN(stack, arg);
          const kw = new Map<string, Value>();
          const vals = args.splice(arg - names.length);
          names.forEach((n, i) => kw.set(n, vals[i]));
          r = this.call(stack.pop()!, args, kw);
          if (r !== PUSHED) { stack.push(r); continue; }
          if (this.pending) return undefined;
          break;
        }
        case Op.CALL_EX: {
          const d = stack.pop() as PyDict;
          const args = (stack.pop() as PyList).items;
          let kw: Map<string, Value> | null = null;
          if (d.t.size) { kw = new Map(); d.t.keys.forEach((k, i) => { if (k !== undefined) kw!.set(k as string, d.t.vals[i]); }); }
          r = this.call(stack.pop()!, args, kw);
          if (r !== PUSHED) { stack.push(r); continue; }
          if (this.pending) return undefined;
          break;
        }

        case Op.MAKE_FUNCTION: {
          this.alloc(120);
          const fn = new PyFunction(stack.pop() as PyCode, f.globals);
          if (arg & FN_CLOSURE) fn.closure = (stack.pop() as PyTuple).items as PyCell[];
          if (arg & FN_KWDEFAULTS) fn.kwdefaults = stack.pop() as PyDict;
          if (arg & FN_DEFAULTS) fn.defaults = (stack.pop() as PyTuple).items;
          stack.push(fn);
          continue;
        }
        case Op.RETURN: {
          r = stack.pop()!;
          frames.pop();
          if (f.gen) {
            f.gen.frame = null;
            f.gen.running = false;
          }
          r = this.finishFrame(f, r, base);
          if (r !== undefined) return r;
          break;
        }
        case Op.YIELD: {
          r = stack.pop()!;
          frames.pop();
          f.gen!.running = false;
          if (frames.length === base) return r;
          frames[frames.length - 1].stack.push(r);
          break;
        }

        case Op.SETUP_TRY: f.blocks.push(new Block(arg, stack.length, f.excs.length)); continue;
        case Op.SETUP_WITH: f.blocks.push(new Block(arg, stack.length - 1, f.excs.length)); continue;
        case Op.POP_BLOCK: f.blocks.pop(); continue;
        case Op.POP_EXCEPT: f.excs.pop(); continue;
        case Op.RERAISE: throw new PyError(stack.pop() as PyException);
        case Op.RAISE: {
          if (arg === 0) {
            const e = this.handled();
            if (!e) throw err('RuntimeError', 'No active exception to reraise');
            throw new PyError(e);
          }
          const cause = arg === 2 ? stack.pop()! : undefined;
          const e = this.makeRaised(stack.pop()!);
          if (cause !== undefined) {
            if (cause !== null && !(cause instanceof PyException) && !(cause instanceof PyClass && cause.isExc)) throw err('TypeError', 'exception causes must derive from BaseException');
            e.cause = cause === null ? null : this.makeRaised(cause);
            e.suppress = true;
          }
          throw new PyError(e);
        }
        case Op.MATCH_EXC: {
          const t = stack.pop()!;
          const e = stack[stack.length - 1] as PyException;
          const types = t instanceof PyTuple ? t.items : [t];
          if (!types.every((x) => x instanceof PyClass && x.isExc)) throw err('TypeError', 'catching classes that do not inherit from BaseException is not allowed');
          if (!types.some((x) => isSub(e.cls, x as PyClass))) f.pc = arg;
          continue;
        }
        case Op.BEFORE_WITH: {
          const m = stack.pop()!;
          const exit = m instanceof PyInstance ? m.cls.lookup('__exit__') : undefined;
          const enter = m instanceof PyInstance ? m.cls.lookup('__enter__') : undefined;
          if (enter === undefined || exit === undefined) throw err('TypeError', `'${typeName(m)}' object does not support the context manager protocol`);
          stack.push(new PyMethod(m, exit));
          r = this.call(enter, [m], null);
          if (r !== PUSHED) { stack.push(r); continue; }
          if (this.pending) return undefined;
          break;
        }
        case Op.WITH_EXC: {
          const e = stack[stack.length - 1] as PyException;
          r = this.call(stack[stack.length - 2], [e.cls, e, null], null);
          if (r !== PUSHED) { stack.push(r); continue; }
          if (this.pending) return undefined;
          break;
        }
        case Op.BUILD_CLASS: {
          const fn = stack.pop() as PyFunction;
          this.pushFunction(fn, [], null);
          const cf = frames[frames.length - 1];
          cf.ns = new PyNS();
          cf.ret = Ret.CLASS;
          cf.rd = stack.pop()!;
          this.alloc(400);
          break;
        }
        case Op.IMPORT: {
          const m = MODULES.get(names[arg]);
          if (!m) throw err('ModuleNotFoundError', `No module named '${names[arg]}'`);
          stack.push(m);
          continue;
        }
        case Op.IMPORT_FROM: {
          const m = stack[stack.length - 1] as PyModule;
          const v = m.ns.m.get(names[arg]);
          if (v === undefined) throw err('ImportError', `cannot import name '${names[arg]}' from '${m.name}' (unknown location)`);
          stack.push(v);
          continue;
        }
        case Op.IMPORT_STAR: for (const [k, v] of (stack.pop() as PyModule).ns.m) if (k[0] !== '_') f.globals.m.set(k, v); continue;
        case Op.LOAD_ASSERT: stack.push(EXC.AssertionError); continue;
        case Op.ANNOTATE: {
          const ns = f.ns!.m;
          let d = ns.get('__annotations__');
          if (d === undefined) { d = new PyDict(); ns.set('__annotations__', d); }
          (d as PyDict).t.set(names[arg], names[arg], null);
          continue;
        }
      }
      // A frame was pushed or popped, so refresh the cached fields.
      f = frames[frames.length - 1];
      code = f.code.ops;
      stack = f.stack;
      locals = f.locals;
      consts = f.code.consts;
      names = f.code.names;
      if (this.allocated > this.limits.maxMemory / 2) this.alloc(0);
    }
  }

  /** Delivers a returned value according to the frame's return mode. A defined result ends the loop. */
  private finishFrame(f: Frame, r: Value, base: number): Value | undefined {
    const frames = this.frames;
    const caller = frames.length > 0 ? frames[frames.length - 1] : null;
    if (f.gen) {
      if (f.ret === Ret.FOR) { caller!.stack.pop(); caller!.pc = f.rn; return undefined; }
      if (f.ret === Ret.SEND) { caller!.stack[caller!.stack.length - 1] = r; caller!.pc = f.rn; return undefined; }
      // next(): exhaustion is reported in the caller.
      if (f.rd instanceof PyTuple && f.rd.items.length) r = f.rd.items[0];
      else throw r === null ? err('StopIteration') : err('StopIteration', r);
    } else {
      switch (f.ret) {
        case Ret.INIT:
          if (r !== null) throw err('TypeError', `__init__() should return None, not '${typeName(r)}'`);
          r = f.rd;
          break;
        case Ret.CLASS: r = this.buildClass(f); break;
        case Ret.DRAIN: {
          const [fn, i, kd, ...args] = (f.rd as PyList).items;
          args[i as number] = r;
          let kw: Map<string, Value> | null = null;
          if (kd instanceof PyDict) { kw = new Map(); kd.t.keys.forEach((k, j) => kw!.set(k as string, kd.t.vals[j])); }
          r = this.callBuiltin(fn as PyBuiltin, args, kw);
          if (r === PUSHED) return undefined;
          break;
        }
      }
    }
    if (frames.length === base) return r;
    caller!.stack.push(r);
    return undefined;
  }

  private pushNext(it: Value, ret: Ret, rn: number) {
    const m = it instanceof PyInstance ? it.cls.lookup('__next__') : undefined;
    if (!(m instanceof PyFunction)) throw err('TypeError', `'${typeName(it)}' object is not an iterator`);
    if (this.pushFunction(m, [it], null) !== PUSHED) throw err('TypeError', '__next__ must not be a generator');
    const f = this.frames[this.frames.length - 1];
    f.ret = ret;
    f.rn = rn;
  }

  /** next(it) as bytecode-level control flow, so generators advanced this way can be paused. */
  pushNextCall(it: Value, dflt: Value[]): Value {
    if (it instanceof PyGenerator) {
      if (!this.resumeGen(it, null, Ret.NEXT)) { if (dflt.length) return dflt[0]; throw err('StopIteration'); }
    } else this.pushNext(it, Ret.NEXT, 0);
    this.frames[this.frames.length - 1].rd = new PyTuple(dflt);
    return PUSHED;
  }

  private buildClass(f: Frame): PyClass {
    const caller = this.frames[this.frames.length - 1];
    const name = caller.stack.pop() as string;
    const bases = (f.rd as PyTuple).items.map((b) => {
      if (!(b instanceof PyClass)) throw err('TypeError', 'bases must be types');
      if (b.native && !b.isExc && b !== T.object) throw err('TypeError', `subclassing built-in type '${b.name}' is not supported by this interpreter`);
      return b;
    });
    const ns = f.ns!;
    for (const d of UNSUPPORTED_DUNDERS) if (ns.m.has(d)) throw err('TypeError', `defining ${d} is not supported by this interpreter`);
    let c: PyClass;
    try { c = new PyClass(name, bases.length ? bases : [T.object], ns); } catch (e) { throw err('TypeError', (e as Error).message); }
    for (const v of ns.m.values()) {
      const fn = v instanceof PyStatic || v instanceof PyClassMethod ? v.fn : v;
      if (fn instanceof PyFunction && fn.cls === null) fn.cls = c;
      else if (v !== null && typeof v === 'object' && 'get' in v) for (const g of [(v as { get: Value }).get, (v as unknown as { set: Value }).set]) if (g instanceof PyFunction) g.cls = c;
    }
    return c;
  }

  /** Up to `n` values from an iterable, so unpacking an infinite generator fails instead of hanging. */
  private take(v: Value, n: number): Value[] {
    if (!ops.isLazy(v)) return ops.toArray(this, v);
    const it = ops.getIter(this, v);
    const out: Value[] = [];
    for (let x: Value | undefined; out.length < n && (x = ops.next(this, it)) !== undefined;) out.push(x);
    return out;
  }

  unary(op: number, v: Value): Value {
    if (typeof v === 'boolean') v = v ? 1 : 0;
    if (typeof v === 'number') return op === 1 ? 0 - v : op === 2 ? v : -v - 1;
    if (v instanceof PyFloat && op !== 3) return op === 1 ? new PyFloat(-v.v) : v;
    if (typeof v === 'bigint') return ops.binary(this, op === 1 ? Bin.SUB : op === 2 ? Bin.ADD : Bin.XOR, op === 3 ? -1 : 0, v);
    const r = ops.callSpecial(this, v, op === 1 ? '__neg__' : op === 2 ? '__pos__' : '__invert__');
    if (r !== undefined && r !== NOT_IMPLEMENTED) return r;
    throw err('TypeError', `bad operand type for unary ${op === 1 ? '-' : op === 2 ? '+' : '~'}: '${typeName(v)}'`);
  }

  format(v: Value, spec: string): string {
    if (v instanceof PyInstance) {
      const r = ops.callSpecial(this, v, '__format__', spec);
      if (typeof r === 'string') return r;
    }
    if (spec === '') return ops.str(this, v);
    return formatValue(this, v, spec);
  }
}

/** Removes the top n values, in push order. Cheaper than Array.splice for the small n of most calls. */
function popN(stack: Value[], n: number): Value[] {
  switch (n) {
    case 0: return [];
    case 1: return [stack.pop()!];
    case 2: { const b = stack.pop()!; return [stack.pop()!, b]; }
    case 3: { const c = stack.pop()!; const b = stack.pop()!; return [stack.pop()!, b, c]; }
  }
  const out = stack.slice(stack.length - n);
  stack.length -= n;
  return out;
}

const UNSUPPORTED_DUNDERS = ['__new__', '__setattr__', '__delattr__', '__getattribute__', '__init_subclass__', '__class_getitem__', '__set_name__'];

/** Marks the callable slot as "not a method" between LOAD_METHOD and CALL_METHOD. */
export const NO_SELF = new PyCell();

/** Names visible to every program. Filled in by builtins.ts and prelude.ts. */
export const BUILTIN_NS = new Map<string, Value>();
export const MODULES = new Map<string, PyModule>();
/** The bytecode part of the standard library; loaded once per process and immutable afterwards. */
export const PRELUDE: { codes: PyCode[]; ns: PyNS } = { codes: [], ns: new PyNS() };
export { CLASSES, Table };
