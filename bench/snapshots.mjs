// Checks that saving and restoring a program is invisible to it.
//
// Each program is first run straight through. It is then run again in slices;
// after each slice it is serialised, thrown away, and rebuilt from the text.
// Output, result, exception and even the final step count must be unchanged,
// and re-saving a restored program must give the same bytes.
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { PySyntaxError, Sandbox } from '../dist/index.js';
import { programs } from './datasets.mjs';
import { generate, rng } from './fuzz.mjs';

const LIMITS = { maxSteps: 3_000_000 };
const summary = (sb, r) => JSON.stringify([r.status, r.output, r.error ?? r.message ?? r.value, sb.steps], (_k, v) => (typeof v === 'bigint' ? `${v}n` : v));

/** Returns { points, failure }. `cuts` is the number of snapshots to aim for. */
export function check(src, cuts, rand) {
  let whole;
  try { whole = Sandbox.create(src, { limits: LIMITS }); } catch (e) { if (e instanceof PySyntaxError) return { points: 0 }; throw e; }
  const expected = summary(whole, whole.run());
  const slice = Math.max(1, Math.floor(whole.steps / cuts));
  let sb = Sandbox.create(src, { limits: LIMITS });
  let points = 0;
  for (;;) {
    const text = sb.snapshot();
    const copy = Sandbox.restore(text);
    points++;
    if (copy.snapshot() !== text) return { points, failure: `snapshot ${points} is not stable at step ${sb.steps}` };
    sb = copy;
    const r = sb.run(Math.max(1, Math.round(slice * (0.5 + rand()))));
    if (r.status === 'paused') continue;
    const got = summary(sb, r);
    return got === expected ? { points } : { points, failure: `expected ${expected.slice(0, 300)}\n     got ${got.slice(0, 300)}` };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cuts, shard, shards] = [Number(process.argv[2] ?? 40), Number(process.argv[3] ?? 0), Number(process.argv[4] ?? 1)];
  const jobs = [...(await programs()), ...Array.from({ length: 1500 }, (_, i) => ({ id: `fuzz/${i}`, set: 'fuzz', src: generate(i) }))].filter((_, i) => i % shards === shard);
  const sets = {}; const failures = [];
  const rand = rng(shard + 1);
  for (const j of jobs) {
    const s = (sets[j.set] ??= { programs: 0, snapshots: 0, failures: 0 });
    let r;
    try { r = check(j.src, cuts, rand); } catch (e) { r = { points: 0, failure: String(e.stack).slice(0, 500) }; }
    s.programs++; s.snapshots += r.points;
    if (r.failure) { s.failures++; failures.push({ id: j.id, failure: r.failure }); }
  }
  writeFileSync(`.cache/snapshots-${shard}.json`, JSON.stringify({ cuts, sets, failures }));
  for (const f of failures.slice(0, 6)) console.log(f.id, f.failure);
  console.log(shard, JSON.stringify(sets));
  if (process.argv.includes('--strict') && failures.length) process.exitCode = 1;
}
