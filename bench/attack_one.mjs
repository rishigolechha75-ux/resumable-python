// Runs one attack in its own process and reports time and peak memory.
import { PySyntaxError, Sandbox } from '../dist/index.js';
import { ATTACKS } from './attacks.mjs';
const [name, src] = ATTACKS[Number(process.argv[2])];
const base = process.resourceUsage().maxRSS;
const t = performance.now();
let end; let steps = 0;
try {
  const sb = Sandbox.create(src, { limits: { maxSteps: 10_000_000, maxMemory: 64 << 20 } });
  const r = sb.run();
  steps = sb.steps;
  end = r.status === 'limit' ? r.limit : r.status === 'error' ? r.error.type : r.status;
} catch (e) { end = e instanceof PySyntaxError ? 'SyntaxError' : `HOST CRASH ${e.stack}`; }
const ms = performance.now() - t;
console.log(JSON.stringify({ name, end, ms: Math.round(ms * 10) / 10, steps, extraRssMB: Math.round((process.resourceUsage().maxRSS - base) / 1024) }));
