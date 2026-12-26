// Runs MBPP and HumanEval programs here and in CPython, comparing printed output and the error raised.
import { writeFileSync } from 'node:fs';
import { PySyntaxError, Sandbox } from '../dist/index.js';
import { programs } from './datasets.mjs';
import { cpython } from './run_cpython.mjs';

export function runHere(src) {
  try {
    const sb = Sandbox.create(src);
    const r = sb.run();
    return { capped: sb.vm.intCapHits > 0, out: r.output, err: r.status === 'error' ? `${r.error.type}: ${r.error.message}` : r.status === 'limit' ? `limit: ${r.message}` : null };
  } catch (e) {
    if (e instanceof PySyntaxError) return { out: '', err: `SyntaxError: ${e.message}` };
    return { out: '', err: `CRASH: ${e.stack}` };
  }
}
/** Addresses differ between runs, so they are masked before comparing. */
export const mask = (s) => s?.replace(/0x[0-9a-f]{6,}/g, '0x?') ?? null;

/** Sorts a mismatch into a cause. Lines after a failed assert are missing, so only the common prefix is compared. */
export function classify(a, b) {
  if (/^(ModuleNotFoundError|ImportError|SyntaxError)|not supported|is not defined|has no attribute/.test(a.err ?? '')) return 'unsupported';
  if (/^limit/.test(a.err ?? '')) return 'step-limit';
  const x = a.out.split('\n'); const y = b.out.split('\n');
  const n = Math.min(x.length, y.length) - (x.length === y.length ? 0 : 1);
  const same = (f) => x.slice(0, n).every((l, i) => f(l) === f(y[i]));
  if (same((l) => [...l].sort().join(''))) return 'set-order';
  if (same((l) => l.replace(/-?\d+\.\d+(e[-+]\d+)?/g, (t) => Number(t).toPrecision(12)))) return 'float-ulp';
  return 'other';
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const jobs = await programs();
  const ref = await cpython(jobs);
  const sets = {};
  const failures = [];
  for (const j of jobs) {
    const a = runHere(j.src); const b = ref.get(j.id);
    const s = (sets[j.set] ??= { programs: 0, identical: 0, unsupported: 0, 'step-limit': 0, 'set-order': 0, 'float-ulp': 0, other: 0 });
    s.programs++;
    if (mask(a.out) === mask(b.out) && mask(a.err) === mask(b.err)) { s.identical++; continue; }
    const kind = classify(a, b);
    s[kind]++;
    failures.push({ id: j.id, kind, here: a.err, cpython: b.err });
    if (process.argv.includes('-v')) console.log(`${j.id} [${kind}]\n  here:    ${a.err} | ${JSON.stringify(a.out.slice(0, 160))}\n  cpython: ${b.err} | ${JSON.stringify(b.out.slice(0, 160))}`);
  }
  writeFileSync('reports/conformance.json', JSON.stringify({ sets, failures }, null, 2) + '\n');
  console.log(sets);
}
