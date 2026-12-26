// Adds up the shards written by fuzz.mjs and snapshots.mjs into reports/.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
const load = (prefix) => readdirSync('.cache').filter((f) => f.startsWith(prefix)).map((f) => JSON.parse(readFileSync(`.cache/${f}`, 'utf8')));
const save = (name, o) => { writeFileSync(`reports/${name}`, JSON.stringify(o, null, 2) + '\n'); console.log(name, o); };
/** Every shard logs to .cache/log-*; a log without a result file means that shard crashed. */
for (const f of readdirSync('.cache')) {
  const m = /^log-([fs])(\d+)$/.exec(f);
  if (m && !readdirSync('.cache').includes(`${m[1] === 'f' ? 'fuzz' : 'snapshots'}-${m[2]}.json`)) throw new Error(`shard ${f} produced no result`);
}
const fuzz = load('fuzz-');
if (fuzz.length) {
  const t = {};
  for (const s of fuzz) for (const [k, v] of Object.entries(s)) if (typeof v === 'number' && k !== 'from') t[k] = (t[k] ?? 0) + v;
  save('fuzz.json', { ...t, mismatches: fuzz.flatMap((s) => s.mismatches) });
}
const snaps = load('snapshots-');
if (snaps.length) {
  const sets = {}; const total = { programs: 0, snapshots: 0, failures: 0 };
  for (const s of snaps) for (const [k, v] of Object.entries(s.sets)) for (const f of Object.keys(total)) { (sets[k] ??= { programs: 0, snapshots: 0, failures: 0 })[f] += v[f]; total[f] += v[f]; }
  save('snapshots.json', { snapshotsPerProgram: snaps[0].cuts, total, sets, failures: snaps.flatMap((s) => s.failures) });
}
