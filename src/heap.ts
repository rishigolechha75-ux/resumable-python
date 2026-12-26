/** Heap traversal: measures live memory. Uses an explicit worklist, so deep structures cannot overflow the JS stack. */
import {
  EnumerateIter, Frame, PyBuiltin, PyCell, PyClass, PyClassMethod, PyCode, PyDict, PyDictView, PyException, PyFunction, PyGenerator,
  PyInstance, PyList, PyMatch, PyMethod, PyModule, PyNS, PyObj, PyPattern, PyProperty, PySet, PySlice, PyStatic, PySuper, PyTuple,
  ReversedIter, SeqIter, StrIter, TableIter, type Value, ZipIter,
} from './objects.ts';
import type { VM } from './vm.ts';

/** Objects owned by the interpreter rather than by one program, with a stable name. Never counted; snapshots refer to them by name. */
export const STATIC = new Map<PyObj, string>();

/** Calls `visit` on every value directly referenced by `o`. */
export function children(o: PyObj, visit: (v: Value | undefined) => void) {
  const all = (xs: Iterable<Value | undefined>) => { for (const x of xs) visit(x); };
  if (o instanceof PyList || o instanceof PyTuple) all(o.items);
  else if (o instanceof PyDict) { all(o.t.keys); all(o.t.vals); visit(o.factory); }
  else if (o instanceof PySet) all(o.t.keys);
  else if (o instanceof PyInstance) {
    visit(o.cls);
    all(o.attrs.values());
    if (o instanceof PyException) { all(o.args); visit(o.cause); visit(o.context); }
  } else if (o instanceof PyCell) visit(o.v);
  else if (o instanceof PyFunction) { visit(o.globals); all(o.defaults); all(o.closure); visit(o.kwdefaults); visit(o.attrs); visit(o.cls); }
  else if (o instanceof PyMethod) { visit(o.self); visit(o.fn); }
  else if (o instanceof PyClass) { all(o.bases); visit(o.ns); }
  else if (o instanceof PyNS) all(o.m.values());
  else if (o instanceof PyModule) visit(o.ns);
  else if (o instanceof SeqIter || o instanceof ReversedIter) visit(o.seq);
  else if (o instanceof StrIter) visit(o.s);
  else if (o instanceof TableIter) visit(o.owner);
  else if (o instanceof EnumerateIter) { visit(o.it); visit(o.n); }
  else if (o instanceof ZipIter) all(o.its);
  else if (o instanceof PyDictView) visit(o.d);
  else if (o instanceof PyGenerator) visit(o.frame);
  else if (o instanceof Frame) {
    visit(o.func); visit(o.globals); visit(o.ns); all(o.locals); all(o.cells); all(o.stack); all(o.excs); visit(o.rd); visit(o.gen);
  } else if (o instanceof PySlice) { visit(o.start); visit(o.stop); visit(o.step); }
  else if (o instanceof PyProperty) { visit(o.get); visit(o.set); }
  else if (o instanceof PyStatic || o instanceof PyClassMethod) visit(o.fn);
  else if (o instanceof PySuper) { visit(o.cls); visit(o.self); }
  else if (o instanceof PyMatch) { visit(o.s); visit(o.pat); }
  else if (o instanceof PyPattern) visit(o.source);
}

function ownSize(o: PyObj): number {
  if (o instanceof PyList || o instanceof PyTuple) return 56 + o.items.length * 8;
  if (o instanceof PyDict || o instanceof PySet) return 120 + o.t.keys.length * 32;
  if (o instanceof PyException) return 200 + o.attrs.size * 48 + o.tb.length * 64;
  if (o instanceof PyInstance) return 96 + o.attrs.size * 48;
  if (o instanceof PyNS) return 64 + o.m.size * 48;
  if (o instanceof Frame) return 200 + (o.locals.length + o.stack.length) * 8;
  return 48;
}

export function liveBytes(vm: VM): number {
  const seen = new Set<PyObj>();
  // Long strings are counted once however many references they have, matching how JS stores them.
  const strings = new Set<string>();
  const work: PyObj[] = [vm.globals, ...vm.frames];
  let total = vm.output.length;
  let steps = 0;
  const visit = (v: Value | undefined) => {
    if (typeof v === 'object' && v !== null) { if (!seen.has(v)) { seen.add(v); work.push(v); } }
    else if (typeof v === 'string') { if (v.length > 64) { if (!strings.has(v)) { strings.add(v); total += v.length; } } else if (v.length > 8) total += v.length; }
    else if (typeof v === 'bigint') total += 32;
  };
  work.forEach((o) => seen.add(o));
  for (let o = work.pop(); o; o = work.pop()) {
    if (o instanceof PyBuiltin || o instanceof PyCode || STATIC.has(o)) continue;
    steps++;
    total += ownSize(o);
    children(o, visit);
  }
  vm.fuel -= steps >> 3;
  return total;
}
