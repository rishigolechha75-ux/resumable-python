// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, expect, test } from 'vitest';

const $ = <E extends HTMLElement>(id: string) => document.getElementById(id) as E;
const click = (id: string) => $(id).click();
const rootVars = () => Object.fromEntries([...document.querySelectorAll('.frame:last-child dt')].map((d) => [d.textContent, d.nextElementSibling!.textContent]));

beforeAll(async () => {
  document.documentElement.innerHTML = readFileSync(join(process.cwd(), 'web/index.html'), 'utf8').replace(/<script[\s\S]*?<\/script>/, '');
  await import('../web/main.ts');
});

test('runs to the external call, answers it, and finishes', () => {
  click('run');
  expect($('call').hidden).toBe(false);
  expect($('callname').textContent).toBe('approve("B2",900)');
  expect($('output').textContent).toBe('A1 automatic\n');
  expect([...document.querySelectorAll('.frame b')].map((b) => b.textContent)).toEqual(['refund', '<module>']);
  $<HTMLFormElement>('call').requestSubmit();
  expect($('callname').textContent).toBe('approve("C3",125)');
  $<HTMLInputElement>('reply').value = 'false';
  $<HTMLFormElement>('call').requestSubmit();
  expect($('verdict').textContent).toBe('Finished.');
  expect($('output').textContent).toContain("done: {'A1': 'automatic', 'B2': 'approved', 'C3': 'refused'}");
});

test('scrubbing back shows the old state, and a different answer changes the future', () => {
  const calls = [...document.querySelectorAll('#ticks i')].flatMap((t, i) => (t.classList.contains('call') ? [i] : []));
  expect(calls).toHaveLength(2);
  $<HTMLInputElement>('scrub').value = String(calls[0]);
  $('scrub').dispatchEvent(new Event('input'));
  expect($('callname').textContent).toBe('approve("B2",900)');
  expect(rootVars().results).toBe("{'A1': 'automatic'}");
  click('refuse');
  expect($('verdict').textContent).toContain('PermissionError: refused by the operator');
});

test('stops a hostile program and reports syntax errors', () => {
  const ex = $<HTMLSelectElement>('example');
  ex.value = 'Hostile regex';
  ex.dispatchEvent(new Event('change'));
  click('run');
  expect($('verdict').textContent).toContain('step limit');
  $<HTMLTextAreaElement>('source').value = 'x = 1\nif x\n';
  $('source').dispatchEvent(new Event('input'));
  click('run');
  expect($('verdict').textContent).toBe("SyntaxError on line 2: expected ':'");
});
