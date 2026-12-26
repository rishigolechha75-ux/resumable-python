/** Browser page: runs a program in slices, keeps a snapshot of each, and lets you move between them. */
import { type HostValue, type Outcome, PySyntaxError, Sandbox } from '../src/sandbox.ts';

const EXAMPLES: Record<string, string> = {
  'Ask before acting': `# approve() is not defined here: calling it pauses the program
# until someone answers, however long that takes.
orders = [
    {'id': 'A1', 'amount': 40},
    {'id': 'B2', 'amount': 900},
    {'id': 'C3', 'amount': 125},
]

def refund(order):
    if order['amount'] < 100:
        return 'automatic'
    if approve(order['id'], order['amount']):
        return 'approved'
    return 'refused'

results = {}
for order in orders:
    results[order['id']] = refund(order)
    print(order['id'], results[order['id']])
print('done:', results)
`,
  'Watch a sort': `def quicksort(xs, lo, hi):
    if lo >= hi:
        return
    pivot = xs[(lo + hi) // 2]
    i, j = lo, hi
    while i <= j:
        while xs[i] < pivot:
            i += 1
        while xs[j] > pivot:
            j -= 1
        if i <= j:
            xs[i], xs[j] = xs[j], xs[i]
            i += 1
            j -= 1
    quicksort(xs, lo, j)
    quicksort(xs, i, hi)

numbers = [7, 2, 9, 4, 1, 8, 3]
quicksort(numbers, 0, len(numbers) - 1)
print(numbers)
`,
  'Hostile regex': `import re
# Exponential backtracking. The step limit covers the
# regex engine too, so the page stays responsive.
print('matching...')
print(re.match(r'(a+)+$', 'a' * 40 + 'b'))
`,
  'Generators': `def numbers():
    n = 0
    while True:
        n += 1
        yield n

def squares(source):
    for n in source:
        yield n * n

total = 0
for s in squares(numbers()):
    if s > 200:
        break
    total += s
print(total)
`,
};
const MAX_POINTS = 160;
const LIMITS = { maxSteps: 5_000_000, maxMemory: 32 << 20 };

/** `end` marks the final position, which shows the last snapshot together with how the program ended. */
interface Point { text: string; steps: number; call: boolean; end?: boolean }
const $ = <E extends HTMLElement>(id: string) => document.getElementById(id) as E;
const source = $<HTMLTextAreaElement>('source');
const scrub = $<HTMLInputElement>('scrub');

let points: Point[] = [];
let ending: Outcome | null = null;
let at = 0;

function drawGutter(current = 0, via: number[] = []) {
  const n = source.value.split('\n').length;
  $('gutter').replaceChildren(...Array.from({ length: n }, (_, i) => {
    const s = document.createElement('span');
    s.textContent = String(i + 1);
    if (i + 1 === current) s.className = 'on'; else if (via.includes(i + 1)) s.className = 'via';
    return s;
  }));
  source.style.height = `${n * 21.6 + 40}px`;
}

/** Runs `sb` to its next stop, saving a snapshot after every slice. Doubles the slice when the strip fills up. */
function advance(sb: Sandbox, first: () => Outcome) {
  let slice = 20;
  let r = first();
  while (r.status === 'paused') {
    points.push({ text: sb.snapshot(), steps: sb.steps, call: false });
    if (points.length >= MAX_POINTS) { points = points.filter((p, i) => p.call || i % 2 === 0); slice *= 2; }
    r = sb.run(slice);
  }
  if (r.status === 'call') { points.push({ text: sb.snapshot(), steps: sb.steps, call: true }); ending = null; }
  else { ending = r; points.push({ text: points[points.length - 1].text, steps: sb.steps, call: false, end: true }); }
  at = points.length - 1;
  render();
}

function start() {
  points = [];
  ending = null;
  try {
    const sb = Sandbox.create(source.value, { externals: ['approve', 'ask'], limits: LIMITS });
    points.push({ text: sb.snapshot(), steps: 0, call: false });
    advance(sb, () => sb.run(20));
  } catch (e) {
    if (!(e instanceof PySyntaxError)) throw e;
    points = [];
    render();
    verdict(`SyntaxError on line ${e.line}: ${e.message}`, true);
    drawGutter(e.line);
  }
}

/** Forgets everything after the selected point and continues from it. */
function branch(go: (sb: Sandbox) => Outcome) {
  points = points.slice(0, at + 1);
  const sb = Sandbox.restore(points[at].text);
  advance(sb, () => go(sb));
}

function verdict(text: string, bad = false) { const v = $('verdict'); v.textContent = text; v.className = bad ? 'bad' : ''; }

function render() {
  const p = points[at];
  scrub.max = String(Math.max(0, points.length - 1));
  scrub.value = String(at);
  scrub.disabled = points.length < 2;
  const biggest = Math.max(1, ...points.map((q) => q.text.length));
  $('ticks').replaceChildren(...points.map((q, i) => {
    const t = document.createElement('i');
    t.style.height = `${12 + (88 * q.text.length) / biggest}%`;
    t.className = [q.call ? 'call' : i <= at ? 'past' : '', i === at ? 'now' : ''].join(' ').trim();
    return t;
  }));
  const last = at === points.length - 1;
  $<HTMLButtonElement>('back').disabled = !p || at === 0;
  $<HTMLButtonElement>('fwd').disabled = !p || last;
  $<HTMLButtonElement>('resume').disabled = !p || p.call || !!p.end;
  $('call').hidden = !p?.call;
  verdict('');
  if (!p) { $('where').textContent = 'not started'; $('size').textContent = ''; $('frames').replaceChildren(); $('output').textContent = ''; drawGutter(); return; }

  const sb = Sandbox.restore(p.text);
  const frames = sb.inspect();
  const before = at > 0 ? Sandbox.restore(points[at - 1].text).inspect() : [];
  $('where').textContent = p.end ? `ended at step ${p.steps}` : `snapshot ${at + 1} of ${points.length}, step ${p.steps}`;
  $('size').textContent = `${(p.text.length / 1024).toFixed(1)} KB`;
  drawGutter(frames[frames.length - 1]?.line, frames.map((f) => f.line));
  $('frames').replaceChildren(...frames.map((f, i) => {
    const d = document.createElement('div');
    d.className = 'frame';
    const b = document.createElement('b'); b.textContent = f.name;
    const s = document.createElement('small'); s.textContent = `  line ${f.line}`;
    const dl = document.createElement('dl');
    const old = new Map(before[i]?.name === f.name ? before[i].vars : []);
    for (const [k, v] of f.vars) {
      if (v.startsWith('function ') || v.startsWith('class ')) continue;
      const dt = document.createElement('dt'); dt.textContent = k;
      const dd = document.createElement('dd'); dd.textContent = v;
      if (old.has(k) && old.get(k) !== v) dd.className = 'changed';
      dl.append(dt, dd);
    }
    d.append(b, s, dl);
    return d;
  }).reverse());
  $('output').textContent = p.end && ending ? ending.output : sb.vm.output;
  if (p.call) {
    const c = sb.vm.pending!;
    const args = JSON.stringify(c.args.map((a) => (typeof a === 'object' ? '…' : typeof a === 'bigint' ? String(a) : a)));
    $('callname').textContent = `${c.name}(${args.slice(1, -1)})`;
  } else if (p.end && ending) {
    if (ending.status === 'done') verdict('Finished.');
    else if (ending.status === 'error') verdict(ending.error.traceback, true);
    else if (ending.status === 'limit') verdict(`Stopped: ${ending.message}`, true);
  }
}

const move = (i: number) => { at = Math.min(points.length - 1, Math.max(0, i)); render(); };
$('run').onclick = start;
$('back').onclick = () => move(at - 1);
$('fwd').onclick = () => move(at + 1);
$('resume').onclick = () => branch((sb) => sb.run(20));
scrub.oninput = () => move(Number(scrub.value));
$('refuse').onclick = () => branch((sb) => sb.fail('PermissionError', 'refused by the operator', 20));
$<HTMLFormElement>('call').onsubmit = (e) => {
  e.preventDefault();
  let v: HostValue;
  try { v = JSON.parse($<HTMLInputElement>('reply').value) as HostValue; } catch { verdict('The return value is not valid JSON.', true); return; }
  branch((sb) => sb.resume(v, 20));
};
const select = $<HTMLSelectElement>('example');
for (const name of Object.keys(EXAMPLES)) select.add(new Option(name));
const pick = () => { source.value = EXAMPLES[select.value]; points = []; ending = null; at = 0; render(); };
select.onchange = pick;
source.oninput = () => { points = []; ending = null; at = 0; render(); };
pick();
