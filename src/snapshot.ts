/**
 * Serialises a paused program and restores it.
 *
 * The heap is walked breadth-first and written as a table of nodes that refer
 * to each other by index, so sharing and cycles survive. Code is not stored:
 * the source is, and recompiling it reproduces the same code table. Built-ins
 * are stored by name. Hash-table keys are recomputed on load.
 *
 * Restoring is two-pass: create an empty object per node, then fill them in.
 */
import { compile } from './compiler.ts';
import { STATIC } from './heap.ts';
import {
  Block, EnumerateIter, Frame, PyCell, PyClass, PyClassMethod, PyCode, PyDict, PyDictView, PyException, PyExternal,
  PyFloat, PyFunction, PyGenerator, PyInstance, PyIter, PyList, PyMatch, PyMethod, PyModule, PyNS, PyObj, PyPattern, PyProperty, PyRange,
  PySet, PySlice, PyStatic, PySuper, PyTuple, reserveOid, ReversedIter, SeqIter, StrIter, TableIter, type Value, ZipIter,
} from './objects.ts';
import { hashKey } from './ops.ts';
import { type Limits, PRELUDE, VM } from './vm.ts';

export const SNAPSHOT_VERSION = 1;
export class SnapshotError extends Error {}

/** JSON encoding of a Value. Numbers are ints; [] is unbound; [n] is node n; [0,"digits"] a bigint; [1,n] an interned string. */
type Enc = null | boolean | number | string | unknown[];
type Node = [tag: string, oid: number, ...fields: unknown[]];

export interface SnapshotDoc {
  version: number;
  source: string;
  limits: Limits;
  state: Record<string, unknown>;
  nodes: Node[];
  strings: string[];
}

/** Static objects by name, for restoring references. */
let byName: Map<string, PyObj> | null = null;
function staticByName(name: string): PyObj {
  byName ??= new Map([...STATIC].map(([o, n]) => [n, o]));
  const o = byName.get(name);
  if (!o) throw new SnapshotError(`unknown built-in object ${name}`);
  return o;
}

const num = (v: number): number | string => (Number.isFinite(v) && !Object.is(v, -0) ? v : Object.is(v, -0) ? '-0' : String(v));

export function save(vm: VM, source: string): SnapshotDoc {
  if (vm.nested) throw new SnapshotError('cannot snapshot while native code is running');
  const ids = new Map<PyObj, number>();
  const objs: PyObj[] = [];
  const strings: string[] = [];
  const stringIds = new Map<string, number>();

  const ref = (o: PyObj): number => {
    let i = ids.get(o);
    if (i === undefined) { i = objs.length; ids.set(o, i); objs.push(o); }
    return i;
  };
  const enc = (v: Value | undefined): Enc => {
    if (v === undefined) return [];
    if (typeof v === 'string') {
      if (v.length <= 64) return v;
      let i = stringIds.get(v);
      if (i === undefined) { i = strings.length; strings.push(v); stringIds.set(v, i); }
      return [1, i];
    }
    if (typeof v === 'bigint') return [0, v.toString(36)];
    if (v === null || typeof v !== 'object') return v;
    return [ref(v)];
  };
  const list = (xs: readonly (Value | undefined)[]) => xs.map(enc);
  const map = (m: Map<string, Value>) => { const out: Enc[] = []; m.forEach((v, k) => out.push(k, enc(v))); return out; };

  const node = (o: PyObj): Node => {
    const s = STATIC.get(o);
    if (s !== undefined) return ['static', 0, s];
    if (o instanceof PyCode) return ['code', 0, o.table === PRELUDE.codes ? 1 : 0, o.index];
    const f = fields(o);
    return [f[0] as string, o.oid, ...f.slice(1)];
  };
  const fields = (o: PyObj): unknown[] => {
    if (o instanceof PyFloat) return ['float', num(o.v)];
    if (o instanceof PyList) return ['list', list(o.items)];
    if (o instanceof PyTuple) return ['tuple', list(o.items)];
    // Tombstones are kept: iterators are positions into these arrays.
    if (o instanceof PyDict) return ['dict', o.kind, enc(o.factory), list(o.t.keys), list(o.t.vals)];
    if (o instanceof PySet) return ['set', o.frozen, list(o.t.keys)];
    if (o instanceof PyException) return ['exc', enc(o.cls), map(o.attrs), list(o.args), enc(o.cause), enc(o.context), o.suppress, o.tb];
    if (o instanceof PyInstance) return ['inst', enc(o.cls), map(o.attrs)];
    if (o instanceof PyCell) return ['cell', enc(o.v)];
    if (o instanceof PyFunction) return ['func', enc(o.code), enc(o.globals), list(o.defaults), enc(o.kwdefaults), list(o.closure), enc(o.attrs), enc(o.cls)];
    if (o instanceof PyMethod) return ['method', enc(o.self), enc(o.fn)];
    if (o instanceof PyClass) return ['class', o.name, list(o.bases), enc(o.ns)];
    if (o instanceof PyNS) return ['ns', map(o.m)];
    if (o instanceof PyModule) return ['module', o.name, enc(o.ns)];
    if (o instanceof PyRange) return ['range', o.start, o.stop, o.step, o.bigStop === null ? null : String(o.bigStop)];
    if (o instanceof PySlice) return ['slice', enc(o.start), enc(o.stop), enc(o.step)];
    if (o instanceof PyDictView) return ['view', enc(o.d), o.kind];
    if (o instanceof PyExternal) return ['external', o.name];
    if (o instanceof PyProperty) return ['property', enc(o.get), enc(o.set)];
    if (o instanceof PyStatic) return ['staticmethod', enc(o.fn)];
    if (o instanceof PyClassMethod) return ['classmethod', enc(o.fn)];
    if (o instanceof PySuper) return ['super', enc(o.cls), enc(o.self)];
    if (o instanceof SeqIter) return ['seqiter', enc(o.seq), num(o.i)];
    if (o instanceof StrIter) return ['striter', enc(o.s), o.i];
    if (o instanceof TableIter) return ['tableiter', enc(o.owner), o.kind, num(o.i), o.size];
    if (o instanceof ReversedIter) return ['reviter', enc(o.seq), o.i];
    if (o instanceof EnumerateIter) return ['enumerate', enc(o.it), enc(o.n)];
    if (o instanceof ZipIter) return ['zip', list(o.its)];
    if (o instanceof PyGenerator) return ['generator', enc(o.frame), o.running, o.started, o.name];
    if (o instanceof PyPattern) return ['pattern', o.source, o.flags];
    if (o instanceof PyMatch) return ['match', enc(o.s), o.groups, enc(o.pat)];
    if (o instanceof Frame) {
      return ['frame', enc(o.code), enc(o.globals), enc(o.func), enc(o.ns), list(o.locals), list(o.cells), list(o.stack), o.pc,
        o.blocks.map((b) => [b.handler, b.depth, b.excs]), list(o.excs), o.ret, enc(o.rd), o.rn, enc(o.gen)];
    }
    throw new SnapshotError(`cannot serialise ${o.constructor.name}`);
  };

  const p = vm.pending;
  const state = {
    frames: vm.frames.map(ref),
    globals: ref(vm.globals),
    pending: p && [p.name, list(p.args), map(p.kwargs)],
    result: enc(vm.result),
    done: vm.done,
    output: vm.output,
    steps: vm.stepsUsed,
    live: vm.live, allocated: vm.allocated, peak: vm.peakLive, traces: vm.traces,
  };
  const nodes: Node[] = [];
  for (let i = 0; i < objs.length; i++) nodes.push(node(objs[i])); // objs grows while nodes are written
  return { version: SNAPSHOT_VERSION, source, limits: vm.limits, state, nodes, strings };
}

export function restore(doc: SnapshotDoc): VM {
  if (doc?.version !== SNAPSHOT_VERSION) throw new SnapshotError(`unsupported snapshot version ${doc?.version}`);
  try {
    return rebuild(doc);
  } catch (e) {
    if (e instanceof TypeError || e instanceof RangeError) throw new SnapshotError(`malformed snapshot: ${e.message}`);
    throw e;
  }
}

function rebuild(doc: SnapshotDoc): VM {
  const codes = compile(doc.source);
  const { nodes, strings } = doc;
  const dummy = new PyNS();
  const dead = new PyList([]);

  const make = (n: Node): PyObj => {
    const [tag, , a, b, c] = n as [string, number, never, never, never];
    switch (tag) {
      case 'static': return staticByName(a);
      case 'code': {
        const code = (a === 1 ? PRELUDE.codes : codes)[b as number];
        if (!code) throw new SnapshotError('bad code reference');
        return code;
      }
      case 'float': return new PyFloat(Number(a));
      case 'list': return new PyList([]);
      case 'tuple': return new PyTuple([]);
      case 'dict': return new PyDict();
      case 'set': return new PySet(undefined, a);
      case 'exc': return new PyException(PLACEHOLDER, []);
      case 'inst': return new PyInstance(PLACEHOLDER);
      case 'cell': return new PyCell();
      case 'func': return new PyFunction(codes[0], dummy);
      case 'method': return new PyMethod(null, null);
      case 'class': return new PyClass(a, [], dummy);
      case 'ns': return new PyNS();
      case 'module': return new PyModule(a, dummy);
      case 'range': { const r = new PyRange(a, b, c); if (n[5]) r.bigStop = BigInt(n[5] as string); return r; }
      case 'slice': return new PySlice(null, null, null);
      case 'view': return new PyDictView(new PyDict(), b);
      case 'external': return new PyExternal(a);
      case 'property': return new PyProperty(null, null);
      case 'staticmethod': return new PyStatic(null);
      case 'classmethod': return new PyClassMethod(null);
      case 'super': return new PySuper(PLACEHOLDER, null);
      case 'seqiter': return new SeqIter(dead);
      case 'striter': return new StrIter('');
      case 'tableiter': return new TableIter(new PyDict(), b);
      case 'reviter': return new ReversedIter(dead);
      case 'enumerate': return new EnumerateIter(new SeqIter(dead), null);
      case 'zip': return new ZipIter([]);
      case 'generator': return new PyGenerator(null as never, '');
      case 'pattern': return new PyPattern(a, b);
      case 'match': return new PyMatch('', [], null as never);
      case 'frame': return new Frame(codes[0], dummy, []);
      default: throw new SnapshotError(`unknown node type ${tag}`);
    }
  };
  const objs = nodes.map(make);

  const dec = (e: Enc): Value | undefined => {
    if (!Array.isArray(e)) return e;
    if (e.length === 0) return undefined;
    if (e.length === 2) {
      if (e[0] === 1) return strings[e[1] as number];
      const s = e[1] as string;
      let v = 0n;
      const neg = s[0] === '-';
      const digits = neg ? s.slice(1) : s;
      for (let i = 0; i < digits.length; i += 10) { const part = digits.slice(i, i + 10); v = v * 36n ** BigInt(part.length) + BigInt(parseInt(part, 36)); }
      return neg ? -v : v;
    }
    const o = objs[e[0] as number];
    if (!o) throw new SnapshotError('dangling reference');
    return o;
  };
  const val = (e: unknown): Value => { const v = dec(e as Enc); if (v === undefined) throw new SnapshotError('unexpected unbound value'); return v; };
  const vals = (xs: unknown) => (xs as Enc[]).map(val);
  const opts = (xs: unknown) => (xs as Enc[]).map(dec);
  const map = (xs: unknown) => { const m = new Map<string, Value>(); const a = xs as Enc[]; for (let i = 0; i < a.length; i += 2) m.set(a[i] as string, val(a[i + 1])); return m; };
  const as = <O extends PyObj>(e: unknown, k: abstract new (...a: never[]) => O): O => { const v = val(e); if (!(v instanceof k)) throw new SnapshotError(`expected ${k.name}`); return v; };
  const asOrNull = <O extends PyObj>(e: unknown, k: abstract new (...a: never[]) => O): O | null => (e === null ? null : as(e, k));

  nodes.forEach((n, i) => {
    const o = objs[i];
    const [tag, oid, ...f] = n;
    if (oid) { o.oid = oid; reserveOid(oid); }
    if (tag === 'static' || tag === 'code') return;
    if (o instanceof PyList || o instanceof PyTuple) o.items = vals(f[0]);
    else if (o instanceof PyException) { o.cls = as(f[0], PyClass); o.attrs = map(f[1]); o.args = vals(f[2]); o.cause = val(f[3]); o.context = val(f[4]); o.suppress = f[5] as boolean; o.tb = f[6] as [string, number, number][]; }
    else if (o instanceof PyInstance) { o.cls = as(f[0], PyClass); o.attrs = map(f[1]); }
    else if (o instanceof PyCell) o.v = dec(f[0] as Enc);
    else if (o instanceof PyFunction) { o.code = as(f[0], PyCode); o.globals = as(f[1], PyNS); o.defaults = vals(f[2]); o.kwdefaults = asOrNull(f[3], PyDict); o.closure = vals(f[4]) as PyCell[]; o.attrs = asOrNull(f[5], PyNS); o.cls = asOrNull(f[6], PyClass); }
    else if (o instanceof PyMethod) { o.self = val(f[0]); o.fn = val(f[1]); }
    else if (o instanceof PyClass) { o.bases = vals(f[1]) as PyClass[]; o.ns = as(f[2], PyNS); }
    else if (o instanceof PyNS) o.m = map(f[0]);
    else if (o instanceof PyModule) o.ns = as(f[1], PyNS);
    else if (o instanceof PySlice) { o.start = val(f[0]); o.stop = val(f[1]); o.step = val(f[2]); }
    else if (o instanceof PyDictView) o.d = as(f[0], PyDict);
    else if (o instanceof PyProperty) { o.get = val(f[0]); o.set = val(f[1]); }
    else if (o instanceof PyStatic || o instanceof PyClassMethod) o.fn = val(f[0]);
    else if (o instanceof PySuper) { o.cls = as(f[0], PyClass); o.self = val(f[1]); }
    else if (o instanceof SeqIter) { o.seq = val(f[0]) as PyList; o.i = Number(f[1]); }
    else if (o instanceof StrIter) { o.s = val(f[0]) as string; o.i = f[1] as number; }
    else if (o instanceof TableIter) { o.owner = val(f[0]) as PyDict; o.i = Number(f[2]); o.size = f[3] as number; }
    else if (o instanceof ReversedIter) { o.seq = val(f[0]) as PyList; o.i = f[1] as number; }
    else if (o instanceof EnumerateIter) { o.it = as(f[0], PyIter); o.n = val(f[1]); }
    else if (o instanceof ZipIter) o.its = vals(f[0]) as PyIter[];
    else if (o instanceof PyGenerator) { o.frame = asOrNull(f[0], Frame); o.running = f[1] as boolean; o.started = f[2] as boolean; o.name = f[3] as string; }
    else if (o instanceof PyMatch) { o.s = val(f[0]) as string; o.groups = f[1] as number[]; o.pat = as(f[2], PyPattern); }
    else if (o instanceof Frame) {
      o.code = as(f[0], PyCode); o.globals = as(f[1], PyNS); o.func = asOrNull(f[2], PyFunction); o.ns = asOrNull(f[3], PyNS);
      o.locals = opts(f[4]); o.cells = vals(f[5]) as PyCell[]; o.stack = vals(f[6]); o.pc = f[7] as number;
      o.blocks = (f[8] as [number, number, number][]).map((b) => new Block(...b));
      o.excs = vals(f[9]) as PyException[]; o.ret = f[10] as number; o.rd = val(f[11]); o.rn = f[12] as number; o.gen = asOrNull(f[13], PyGenerator);
    }
  });

  // Method resolution orders need complete base classes, and hash keys need complete tuples and instances.
  const linked = new Set<PyClass>();
  const link = (c: PyClass) => {
    if (linked.has(c) || c.builtin) return;
    linked.add(c);
    c.bases.forEach(link);
    const t = new PyClass(c.name, c.bases, c.ns);
    c.mro = t.mro;
    c.mro[0] = c;
    c.isExc = t.isExc;
  };
  for (const o of objs) if (o instanceof PyClass) link(o);

  const vm = new VM(doc.limits);
  nodes.forEach((n, i) => {
    const o = objs[i];
    if (n[0] === 'dict' || n[0] === 'set') {
      const d = o as PyDict | PySet;
      const keys = opts(n[0] === 'dict' ? n[4] : n[3]);
      const vs = n[0] === 'dict' ? vals(n[5]) : keys.map(() => null);
      if (d instanceof PyDict) { d.kind = n[2] as PyDict['kind']; d.factory = val(n[3]); }
      keys.forEach((k, j) => {
        const h = k === undefined ? undefined : hashKey(vm, k);
        if (h !== undefined) d.t.index.set(h, j);
        d.t.ckeys.push(h); d.t.keys.push(k); d.t.vals.push(vs[j]);
      });
    }
  });

  const s = doc.state;
  vm.globals = as([s.globals], PyNS);
  vm.frames = (s.frames as number[]).map((i) => as([i], Frame));
  if (s.pending) { const [name, args, kw] = s.pending as [string, unknown, unknown]; vm.pending = { name, args: vals(args), kwargs: map(kw) }; }
  vm.result = val(s.result);
  vm.done = s.done as boolean;
  vm.output = s.output as string;
  vm.outputBytes = vm.output.length;
  // Counters are set last so that rebuilding hash keys is not billed to the program.
  vm.fuel = 0;
  vm.reserve = doc.limits.maxSteps - (s.steps as number);
  vm.live = s.live as number; vm.allocated = s.allocated as number; vm.peakLive = s.peak as number; vm.traces = s.traces as number;
  vm.rearm();
  return vm;
}
const PLACEHOLDER = new PyClass('', [], new PyNS());
