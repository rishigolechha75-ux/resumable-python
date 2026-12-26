import { spawn } from 'node:child_process';
export const PYTHON = process.env.PYTHON ?? '.venv/bin/python';
/** Runs jobs through reference.py in `workers` processes and returns results by id. */
export async function cpython(jobs, workers = 6, script = 'bench/reference.py') {
  const out = new Map();
  await Promise.all(Array.from({ length: workers }, (_, w) => new Promise((done, fail) => {
    const p = spawn(PYTHON, ['-W', 'ignore', script], { stdio: ['pipe', 'pipe', 'inherit'] });
    let buf = '';
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (d) => { buf += d; });
    p.on('error', fail);
    p.on('close', (c) => { for (const l of buf.split('\n')) if (l) { const r = JSON.parse(l); out.set(r.id, r); } c ? fail(new Error(`exit ${c}`)) : done(); });
    p.stdin.end(jobs.filter((_, i) => i % workers === w).map((j) => JSON.stringify(j)).join('\n'));
  })));
  return out;
}
