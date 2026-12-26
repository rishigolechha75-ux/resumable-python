// Checks the snapshot check: plants one bug at a time in the built snapshot
// code and confirms that snapshots.mjs notices it.
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync, cpSync } from 'node:fs';
import { promisify } from 'node:util';
const run = promisify(execFile);
const MUTANTS = [
  ['block handlers lose their stack depth', '[b.handler, b.depth, b.excs]', '[b.handler, 0, b.excs]'],
  ['exceptions being handled are dropped', 'o.excs = vals(f[9])', 'o.excs = []'],
  ['iterator positions reset', 'o.seq = val(f[0]);\n      o.i = Number(f[1]);', 'o.seq = val(f[0]);\n      o.i = 0;'],
  ['generator forgets it was started', 'o.started = f[2]', 'o.started = false'],
  ['floats are stored in single precision', 'if (o instanceof PyFloat) return ["float", num2(o.v)];', 'if (o instanceof PyFloat) return ["float", Math.fround(o.v)];'],
  ['shared sets are copied', 'ids.set(o, i);\n      objs.push(o);', 'if (!(o instanceof PySet)) ids.set(o, i);\n      objs.push(o);'],
  ['exception context is lost', 'o.context = val(f[4])', 'o.context = null'],
  ['defining class of methods is lost', 'o.cls = asOrNull(f[6], PyClass)', 'o.cls = null'],
  ['frame return target is lost', 'o.rn = f[12]', 'o.rn = 0'],
  ['allocation counter is not carried over', 'vm.allocated = s.allocated', 'vm.allocated = 0'],
  ['step counter is not carried over', 'doc.limits.maxSteps - s.steps', 'doc.limits.maxSteps'],
  ['deleted dict slots are squeezed out', 'list(o.t.keys), list(o.t.vals)]', 'list(o.t.keys.filter((k) => k !== undefined)), list(o.t.vals.filter((_, i) => o.t.keys[i] !== undefined))]'],
];
const built = readFileSync('dist/index.js', 'utf8');
const rows = [];
async function one([name, from, to], i) {
  if (built.split(from).length !== 2) throw new Error(`mutation "${name}" matches ${built.split(from).length - 1} places`);
  const dir = `.cache/mutant-${i}`;
  mkdirSync(`${dir}/dist`, { recursive: true });
  mkdirSync(`${dir}/.cache`, { recursive: true });
  cpSync('bench', `${dir}/bench`, { recursive: true });
  cpSync('data', `${dir}/data`, { recursive: true });
  writeFileSync(`${dir}/package.json`, '{"type":"module"}');
  writeFileSync(`${dir}/dist/index.js`, built.replace(from, () => to));
  await run('node', ['bench/snapshots.mjs', '25', '0', '8'], { cwd: dir, maxBuffer: 1 << 28 });
  const r = JSON.parse(readFileSync(`${dir}/.cache/snapshots-0.json`, 'utf8'));
  rmSync(dir, { recursive: true });
  rows[i] = { name, detected: r.failures.length > 0, failingPrograms: r.failures.length, programs: Object.values(r.sets).reduce((a, s) => a + s.programs, 0) };
}
const queue = MUTANTS.map((m, i) => () => one(m, i));
await Promise.all(Array.from({ length: 6 }, async () => { for (let f = queue.shift(); f; f = queue.shift()) await f(); }));
writeFileSync('reports/mutants.json', JSON.stringify({ planted: rows.length, detected: rows.filter((r) => r.detected).length, rows }, null, 2) + '\n');
console.table(rows);
