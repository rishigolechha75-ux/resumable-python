// Runs every attack in a separate process, a few at a time, and writes reports/attacks.json.
import { execFile } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { ATTACKS } from './attacks.mjs';
const run = promisify(execFile);
const rows = new Array(ATTACKS.length);
let next = 0;
await Promise.all(Array.from({ length: 4 }, async () => {
  while (next < ATTACKS.length) {
    const i = next++;
    try { rows[i] = JSON.parse((await run('node', ['bench/attack_one.mjs', String(i)], { timeout: 60_000 })).stdout); }
    catch (e) { rows[i] = { name: ATTACKS[i][0], end: e.killed ? 'HANG' : `PROCESS DIED ${String(e.stderr).slice(-300)}`, ms: 60_000, extraRssMB: -1 }; }
    const want = ATTACKS[i][2];
    rows[i].ok = want === 'any' ? /^(steps|memory|output|[A-Z]\w+(Error|Exception)|done)$/.test(rows[i].end) : want === 'limit' ? /^(steps|memory)$/.test(rows[i].end) : rows[i].end === want;
  }
}));
const summary = { attacks: rows.length, contained: rows.filter((r) => r.ok).length, slowestMs: Math.max(...rows.map((r) => r.ms)), largestExtraRssMB: Math.max(...rows.map((r) => r.extraRssMB)), limits: { maxSteps: 10_000_000, maxMemory: 64 << 20 } };
writeFileSync('reports/attacks.json', JSON.stringify({ summary, rows }, null, 2) + '\n');
for (const r of rows) if (!r.ok || r.ms > 1500 || r.extraRssMB > 250) console.log(r);
console.log(summary);
