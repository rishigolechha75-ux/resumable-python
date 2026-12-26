// Compares this interpreter with CPython and with pydantic-monty 1.7.0 on coverage, speed and snapshots.
import { execFileSync, spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { Sandbox, seal, unseal } from '../dist/index.js';
import { classify, mask, runHere } from './conformance.mjs';
import { programs } from './datasets.mjs';
import { cpython, PYTHON } from './run_cpython.mjs';

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2; };
const round = (x) => Number(x.toPrecision(4));
const geomean = (xs) => Math.exp(xs.reduce((a, x) => a + Math.log(x), 0) / xs.length);

// 1. Coverage: the same programs, the same comparison with CPython.
const jobs = await programs();
const ref = await cpython(jobs);
const monty = await cpython(jobs, 4, 'bench/monty_worker.py');
const coverage = { programs: jobs.length, ours: 0, monty: 0, onlyOurs: 0, onlyMonty: 0, montyCauses: {} };
for (const j of jobs) {
  const want = ref.get(j.id);
  // Monty appends the failing expression to AssertionError text by design, so error text is compared up to the first line.
  const same = (r) => mask(r.out) === mask(want.out) && mask(r.err)?.split('\n')[0].trim() === mask(want.err)?.split('\n')[0].trim();
  const a = same(runHere(j.src)); const m = monty.get(j.id); const b = same(m);
  coverage.ours += a; coverage.monty += b; coverage.onlyOurs += a && !b; coverage.onlyMonty += b && !a;
  if (!b) { const c = /NotImplementedError|does not (yet )?support/.test(m.err ?? '') ? 'unsupported' : classify(m, want); coverage.montyCauses[c] = (coverage.montyCauses[c] ?? 0) + 1; }
}

// 2. Speed: each interpreter in one process, runs taken one at a time.
const RUNS = 15;
const files = readdirSync('bench/programs').sort();
const input = files.flatMap((f) => Array.from({ length: RUNS }, (_, i) => JSON.stringify({ id: `${f}#${i}`, src: readFileSync(`bench/programs/${f}`, 'utf8') }))).join('\n');
const time = (cmd, args) => {
  const r = spawnSync(cmd, args, { input, encoding: 'utf8', maxBuffer: 1 << 28 });
  const by = {};
  for (const l of r.stdout.split('\n')) if (l) { const x = JSON.parse(l); if (x.err) throw new Error(`${args}: ${x.err}`); (by[x.id.split('#')[0]] ??= { ms: [], out: x.out }).ms.push(x.ms); }
  return by;
};
const py = time(PYTHON, ['bench/reference.py']); const ours = time('node', ['bench/ours_worker.mjs']); const mo = time(PYTHON, ['bench/monty_worker.py']);
const speed = files.map((f) => {
  if (py[f].out !== ours[f].out || py[f].out !== mo[f].out) throw new Error(`${f}: outputs differ`);
  return { program: f.replace('.py', ''), cpythonMs: round(median(py[f].ms)), montyMs: round(median(mo[f].ms)), oursMs: round(median(ours[f].ms)), oursFirstRunMs: round(ours[f].ms[0]) };
});
const ratios = { oursVsCpython: round(geomean(speed.map((s) => s.oursMs / s.cpythonMs))), oursVsMonty: round(geomean(speed.map((s) => s.oursMs / s.montyMs))), montyVsCpython: round(geomean(speed.map((s) => s.montyMs / s.cpythonMs))) };

// 3. Latency of one small isolated run.
const small = jobs.filter((j) => j.set === 'mbpp').slice(0, 300);
const here = small.map((j) => { const t = performance.now(); runHere(j.src); return performance.now() - t; });
const spawnMs = Array.from({ length: 15 }, () => { const t = performance.now(); execFileSync(PYTHON, ['-c', 'pass']); return performance.now() - t; });
const latency = { oursInProcessMs: round(median(here)), montyPooledWorkerMs: round(median(small.map((j) => monty.get(j.id).ms))), newCpythonProcessMs: round(median(spawnMs)) };

// 4. Snapshots of a program waiting on an external call.
const src = readFileSync('bench/snap_state.py', 'utf8');
const montyRows = JSON.parse(execFileSync(PYTHON, ['bench/monty_state.py'], { encoding: 'utf8' }));
const snapshots = montyRows.map((m) => {
  const sb = Sandbox.create(src.replace('range(N)', `range(${m.records})`), { externals: ['ask'] });
  sb.run();
  const save = []; const load = []; let text; let sealed;
  for (let i = 0; i < 15; i++) {
    let t = performance.now();
    text = sb.snapshot(); sealed = seal(text, 'k');
    save.push(performance.now() - t);
    t = performance.now();
    const r = Sandbox.restore(unseal(sealed, 'k')).resume('yes');
    load.push(performance.now() - t);
    if (!r.output.startsWith('yes')) throw new Error('bad resume');
  }
  return { records: m.records, ours: { jsonBytes: text.length, sealedBytes: sealed.length, saveMs: round(median(save)), restoreMs: round(median(load)) }, monty: { bytes: m.bytes, saveMs: round(m.saveMs), restoreMs: round(m.restoreMs) } };
});

const report = { machine: `${os.cpus()[0].model}, Node ${process.version}`, monty: '1.7.0', runs: RUNS, coverage, speed, ratios, latency, snapshots };
writeFileSync('reports/compare.json', JSON.stringify(report, null, 2) + '\n');
console.dir(report, { depth: null });
