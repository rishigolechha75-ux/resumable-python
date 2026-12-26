import { readdirSync, readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { Sandbox } from '../src/index.ts';

const dir = new URL('./programs/', import.meta.url).pathname;
/** Expected output was produced by CPython 3.12 (see README). */
for (const f of readdirSync(dir).filter((n) => n.endsWith('.py'))) {
  const src = readFileSync(dir + f, 'utf8');
  const expected = readFileSync(dir + f.replace('.py', '.out'), 'utf8');
  test(`${f} prints what CPython prints`, () => {
    const r = Sandbox.create(src).run();
    if (f !== 'exceptions.py') expect(r).toMatchObject({ status: 'done' });
    else expect(r).toMatchObject({ status: 'error', error: { type: 'AppError', message: 'final' } });
    expect(r.output).toBe(expected);
  });
  test(`${f} is unaffected by being saved and restored`, () => {
    let sb = Sandbox.create(src);
    const steps = (() => { const w = Sandbox.create(src); w.run(); return w.steps; })();
    let r = sb.run(1);
    for (let i = 0; r.status === 'paused'; i++) {
      const text = sb.snapshot();
      sb = Sandbox.restore(text);
      expect(sb.snapshot()).toBe(text);
      r = sb.run(Math.ceil(steps / 60) + (i % 7));
    }
    expect(r.output).toBe(expected);
    expect(sb.steps).toBe(steps);
  });
}
