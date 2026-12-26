/** Public API: run untrusted Python, answer its external calls, and save or restore it at any pause. */
import './prelude.ts';
import { compile } from './compiler.ts';
import { PySyntaxError } from './lexer.ts';
import { floatRepr, strRepr } from './format.ts';
import { LimitError, PyClass, PyDict, PyError, PyException, PyExternal, PyFloat, PyFunction, PyInstance, PyList, PyModule, PySet, PyTuple, type Value } from './objects.ts';
import { norm } from './numbers.ts';
import * as ops from './ops.ts';
import { restore, save, type SnapshotDoc, SnapshotError } from './snapshot.ts';
import { EXC, err, typeName } from './types.ts';
import { DEFAULT_LIMITS, type Limits, VM } from './vm.ts';

export { DEFAULT_LIMITS, type Limits, PySyntaxError, SnapshotError };

/** Values crossing the boundary: copies only, never live references. */
export type HostValue = null | boolean | number | bigint | string | HostValue[] | { [key: string]: HostValue } | Float;
/** Wraps a number that must arrive as a Python float even if it is integral. */
export class Float { value: number; constructor(value: number) { this.value = value; } }

export interface PyErrorInfo { type: string; message: string; line: number | null; traceback: string }
export type Outcome =
  | { status: 'done'; value: HostValue; output: string }
  | { status: 'call'; name: string; args: HostValue[]; kwargs: Record<string, HostValue>; output: string }
  | { status: 'paused'; output: string }
  | { status: 'error'; error: PyErrorInfo; output: string }
  | { status: 'limit'; limit: 'steps' | 'memory' | 'output'; message: string; output: string };

export interface Options {
  /** Names of host functions the program may call. Calling one pauses the program. */
  externals?: string[];
  /** Global variables to define before the program starts. */
  inputs?: Record<string, HostValue>;
  limits?: Partial<Limits>;
}

export class Sandbox {
  readonly source: string;
  readonly vm: VM;
  private finished = false;

  private constructor(source: string, vm: VM) { this.source = source; this.vm = vm; }

  /** Compiles a program. Throws PySyntaxError if it is not valid in the supported subset. */
  static create(source: string, options: Options = {}): Sandbox {
    const limits = { ...DEFAULT_LIMITS, ...options.limits };
    for (const [k, v] of Object.entries(limits)) if (!Number.isSafeInteger(v) || v <= 0) throw new RangeError(`limit ${k} must be a positive integer`);
    const codes = compile(source);
    const vm = new VM(limits);
    for (const name of options.externals ?? []) vm.globals.m.set(name, new PyExternal(name));
    for (const [name, v] of Object.entries(options.inputs ?? {})) vm.globals.m.set(name, fromHost(v));
    vm.start(codes[codes.length - 1]);
    return new Sandbox(source, vm);
  }

  /** Restores a snapshot. Only load snapshots you produced: see seal.ts for signing them. */
  static restore(snapshot: string): Sandbox {
    let doc: SnapshotDoc;
    try { doc = JSON.parse(snapshot) as SnapshotDoc; } catch { throw new SnapshotError('snapshot is not valid JSON'); }
    const sb = new Sandbox(doc?.source, restore(doc));
    sb.finished = sb.vm.done;
    return sb;
  }

  /** Captures the complete state. Valid before the first run and after a 'paused', 'call' or 'done' outcome. */
  snapshot(): string {
    if (this.finished && !this.vm.done) throw new SnapshotError('the program ended with an error');
    return JSON.stringify(save(this.vm, this.source));
  }

  get steps(): number { return this.vm.stepsUsed; }

  /** Runs until the program ends, calls an external function, or has used about `maxSteps` more steps. */
  run(maxSteps = Infinity): Outcome {
    if (this.finished) throw new Error('the program has already finished');
    if (this.vm.pending) throw new Error('the program is waiting for resume() or fail()');
    return this.guard(() => this.vm.run(maxSteps));
  }
  /** Returns `value` from the pending external call and continues. */
  resume(value: HostValue, maxSteps = Infinity): Outcome {
    this.needPending();
    const v = fromHost(value);
    return this.guard(() => { this.vm.resolve(v); return this.vm.run(maxSteps); });
  }
  /** Raises an exception from the pending external call and continues. */
  fail(type: string, message: string, maxSteps = Infinity): Outcome {
    this.needPending();
    const e = new PyException(EXC[type] ?? EXC.RuntimeError, [message]);
    return this.guard(() => { this.vm.reject(e); return this.vm.run(maxSteps); });
  }
  /** The call stack, outermost first, with short previews of each frame's variables. Never runs sandboxed code. */
  inspect(): FrameInfo[] {
    return this.vm.frames.filter((f) => !this.vm.isPrelude(f.code)).map((f) => {
      const vars: [string, string][] = [];
      const show = (name: string, v: Value | undefined) => { if (v !== undefined && !name.startsWith('__') && !(v instanceof PyExternal) && !(v instanceof PyModule)) vars.push([name, preview(v)]); };
      if (f.func === null || f.ns) (f.ns ?? f.globals).m.forEach((v, k) => show(k, v));
      else { f.code.varnames.forEach((n, i) => { if (!f.code.cellvars.includes(n)) show(n, f.locals[i]); }); [...f.code.cellvars, ...f.code.freevars].forEach((n, i) => show(n, f.cells[i].v)); }
      return { name: f.code.name, line: f.code.lines[(this.vm.pending || f !== this.vm.frames[this.vm.frames.length - 1] ? Math.max(0, f.pc - 2) : f.pc) >> 1] ?? 0, vars };
    });
  }
  private needPending() { if (!this.vm.pending) throw new Error('no external call is pending'); }

  private guard(f: () => boolean): Outcome {
    const vm = this.vm;
    try {
      const paused = f();
      const output = vm.output;
      if (paused) return { status: 'paused', output };
      if (vm.pending) {
        const p = vm.pending;
        const kwargs: Record<string, HostValue> = Object.create(null);
        p.kwargs.forEach((v, k) => { kwargs[k] = toHost(v); });
        return { status: 'call', name: p.name, args: p.args.map((a) => toHost(a)), kwargs, output };
      }
      this.finished = true;
      return { status: 'done', value: toHost(vm.result), output };
    } catch (e) {
      this.finished = true;
      if (e instanceof LimitError) return { status: 'limit', limit: e.kind, message: e.message, output: vm.output };
      if (e instanceof PyError) return { status: 'error', error: this.describe(e.exc), output: vm.output };
      throw e;
    }
  }

  private describe(e: PyException): PyErrorInfo {
    let message: string;
    try { this.vm.reserve += this.vm.fuel; this.vm.fuel = 0; message = ops.str(this.vm, e); } catch { message = '<error while formatting exception>'; }
    const lines = e.tb.slice().reverse().map(([name, line]) => `  File "<program>", line ${line}, in ${name}`);
    return {
      type: e.cls.name, message, line: e.tb[0]?.[1] ?? null,
      traceback: ['Traceback (most recent call last):', ...lines, message ? `${e.cls.name}: ${message}` : e.cls.name].join('\n'),
    };
  }
}

export interface FrameInfo { name: string; line: number; vars: [name: string, preview: string][] }

/** A short description of a value made without calling __repr__, so inspecting cannot change the program. */
function preview(v: Value, depth = 0): string {
  if (typeof v === 'string') return strRepr(v.length > 40 ? v.slice(0, 40) + '…' : v);
  if (v === null) return 'None';
  if (typeof v === 'boolean') return v ? 'True' : 'False';
  if (typeof v === 'bigint') return typeof v === 'bigint' && v.toString(16).length > 40 ? '<large int>' : String(v);
  if (typeof v !== 'object') return String(v);
  if (v instanceof PyFloat) return floatRepr(v.v);
  const some = (xs: Value[], n: number) => (depth > 1 ? '…' : xs.slice(0, 8).map((x) => preview(x, depth + 1)).join(', ') + (n > 8 ? ', …' : ''));
  if (v instanceof PyList) return `[${some(v.items, v.items.length)}]`;
  if (v instanceof PyTuple) return `(${some(v.items, v.items.length)}${v.items.length === 1 ? ',' : ''})`;
  if (v instanceof PySet) return `{${some(v.t.liveKeys(), v.t.size)}}`;
  if (v instanceof PyDict) { const vals = v.t.liveVals(); return depth > 1 ? '{…}' : `{${v.t.liveKeys().slice(0, 8).map((k, i) => `${preview(k, depth + 1)}: ${preview(vals[i], depth + 1)}`).join(', ')}${v.t.size > 8 ? ', …' : ''}}`; }
  if (v instanceof PyInstance) { const xs = [...v.attrs]; return `${v.cls.name}(${depth > 1 ? '…' : xs.slice(0, 5).map(([k, x]) => `${k}=${preview(x, depth + 1)}`).join(', ')})`; }
  if (v instanceof PyFunction) return `function ${v.code.name}`;
  if (v instanceof PyClass) return `class ${v.name}`;
  return `<${typeName(v)}>`;
}

/** Copies a Python value out. Objects without a plain equivalent become their type name in angle brackets. */
export function toHost(v: Value, depth = 0): HostValue {
  if (v === null || typeof v !== 'object') return v;
  if (v instanceof PyFloat) return v.v;
  if (depth > 100) throw err('ValueError', 'value is nested too deeply to pass to the host');
  if (v instanceof PyList || v instanceof PyTuple) return v.items.map((x) => toHost(x, depth + 1));
  if (v instanceof PySet) return v.t.liveKeys().map((x) => toHost(x, depth + 1));
  if (v instanceof PyDict) {
    // Null prototype: a key named __proto__ stays an ordinary key.
    const o: Record<string, HostValue> = Object.create(null);
    v.t.keys.forEach((k, i) => { if (k !== undefined) o[typeof k === 'string' ? k : k instanceof PyFloat ? String(k.v) : typeof k === 'object' && k !== null ? `<${typeName(k)}>` : String(k)] = toHost(v.t.vals[i], depth + 1); });
    return o;
  }
  return `<${typeName(v)}>`;
}

/** Copies a host value in. Integral numbers become int; use Float to force a float. */
export function fromHost(v: HostValue, depth = 0): Value {
  if (depth > 100) throw new RangeError('host value is nested too deeply');
  if (v === null || v === undefined) return null;
  switch (typeof v) {
    case 'boolean': case 'string': return v;
    case 'number': return Number.isSafeInteger(v) ? v + 0 : new PyFloat(v);
    case 'bigint': return norm(v);
    case 'object': break;
    default: throw new TypeError(`cannot pass a ${typeof v} into the sandbox`);
  }
  if (v instanceof Float) return new PyFloat(v.value);
  if (Array.isArray(v)) return new PyList(v.map((x) => fromHost(x, depth + 1)));
  const d = new PyDict();
  for (const [k, x] of Object.entries(v)) d.t.set(k.charCodeAt(0) === 0 ? '\0s' + k : k, k, fromHost(x, depth + 1));
  return d;
}
