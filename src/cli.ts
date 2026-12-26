/** Command line: run a program, answer its external calls by hand, and carry it across processes in a file. */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { type HostValue, type Outcome, PySyntaxError, Sandbox, seal, unseal } from './index.ts';

const USAGE = `usage:
  rpy run FILE [--allow NAME]... [--slice N] [--max-steps N] [--max-memory BYTES] [--save SNAP]
  rpy resume SNAP (--value JSON | --error MESSAGE | --continue) [--save SNAP]

A program that calls an allowed external function, or uses up --slice steps, is
saved to the snapshot file (default: program.snap) and the process exits with
status 3. Snapshots are signed with the key in .rpy-key, created on first use.`;

function key(): Buffer {
  if (!existsSync('.rpy-key')) writeFileSync('.rpy-key', randomBytes(32), { mode: 0o600 });
  return readFileSync('.rpy-key');
}
const show = (v: HostValue) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));

/** Prints what is new since `before` characters of output and turns the outcome into an exit status. */
function report(sb: Sandbox, r: Outcome, before: number, file: string): number {
  process.stdout.write(r.output.slice(before));
  switch (r.status) {
    case 'done': return 0;
    case 'error': console.error(r.error.traceback); return 1;
    case 'limit': console.error(`stopped: ${r.message}`); return 2;
  }
  const bytes = seal(sb.snapshot(), key());
  writeFileSync(file, bytes);
  if (r.status === 'call') {
    const args = [...r.args.map(show), ...Object.entries(r.kwargs).map(([k, v]) => `${k}=${show(v)}`)].join(', ');
    console.error(`waiting on ${r.name}(${args}); saved ${bytes.length} bytes to ${file}`);
  } else console.error(`paused after ${sb.steps} steps; saved ${bytes.length} bytes to ${file}`);
  return 3;
}

function main(argv: string[]): number {
  const { values: o, positionals: [cmd, file] } = parseArgs({
    args: argv, allowPositionals: true,
    options: {
      allow: { type: 'string', multiple: true }, slice: { type: 'string' }, 'max-steps': { type: 'string' }, 'max-memory': { type: 'string' },
      save: { type: 'string' }, value: { type: 'string' }, error: { type: 'string' }, continue: { type: 'boolean' }, help: { type: 'boolean' },
    },
  });
  if (o.help || !file || (cmd !== 'run' && cmd !== 'resume')) { console.error(USAGE); return o.help ? 0 : 64; }
  const slice = o.slice ? Number(o.slice) : Infinity;
  if (cmd === 'run') {
    const limits: Record<string, number> = {};
    if (o['max-steps']) limits.maxSteps = Number(o['max-steps']);
    if (o['max-memory']) limits.maxMemory = Number(o['max-memory']);
    const sb = Sandbox.create(readFileSync(file, 'utf8'), { externals: o.allow, limits });
    return report(sb, sb.run(slice), 0, o.save ?? 'program.snap');
  }
  const sb = Sandbox.restore(unseal(readFileSync(file), key()));
  const before = sb.vm.output.length;
  const r = o.value !== undefined ? sb.resume(JSON.parse(o.value) as HostValue, slice) : o.error !== undefined ? sb.fail('RuntimeError', o.error, slice) : sb.run(slice);
  return report(sb, r, before, o.save ?? file);
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (e) {
  console.error(e instanceof PySyntaxError ? `SyntaxError: ${e.message} (line ${e.line})` : `error: ${(e as Error).message}`);
  process.exitCode = 1;
}
