import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { beforeAll, expect, test } from 'vitest';

beforeAll(() => { execFileSync('node', ['build.mjs']); });

test('a program survives across processes, and a tampered file is refused', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'rpy-'));
  const rpy = (...args: string[]) => spawnSync('node', [resolve('dist/cli.js'), ...args], { cwd, encoding: 'utf8' });
  writeFileSync(join(cwd, 'p.py'), "total = 0\nfor item in ['a', 'b']:\n    total += price(item)\n    print(item, total)\n");
  const first = rpy('run', 'p.py', '--allow', 'price', '--save', 's');
  expect([first.status, first.stderr]).toEqual([3, expect.stringContaining('waiting on price("a")')]);
  const second = rpy('resume', 's', '--value', '5');
  expect([second.status, second.stdout]).toEqual([3, 'a 5\n']);
  const last = rpy('resume', 's', '--value', '7');
  expect([last.status, last.stdout]).toEqual([0, 'b 12\n']);
  writeFileSync(join(cwd, '.rpy-key'), 'different');
  expect(rpy('resume', 's', '--value', '7')).toMatchObject({ status: 1, stderr: expect.stringContaining('signature') });
});
