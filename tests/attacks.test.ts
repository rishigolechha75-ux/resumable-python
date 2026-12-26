import { expect, test } from 'vitest';
import { PySyntaxError, Sandbox } from '../src/index.ts';
// @ts-expect-error plain JS module shared with the benchmark
import { ATTACKS } from '../bench/attacks.mjs';

for (const [name, src, want] of ATTACKS as [string, string, string][]) {
  test(`contains: ${name}`, () => {
    let end: string;
    try {
      const r = Sandbox.create(src, { limits: { maxSteps: 3_000_000, maxMemory: 32 << 20 } }).run();
      end = r.status === 'limit' ? r.limit : r.status === 'error' ? r.error.type : r.status;
    } catch (e) {
      if (!(e instanceof PySyntaxError)) throw e;
      end = 'SyntaxError';
    }
    if (want === 'limit' || want === 'steps' || want === 'memory') expect(end).toMatch(/^(steps|memory)$/);
    else if (want !== 'any') expect(end).toBe(want);
  }, 20_000);
}
