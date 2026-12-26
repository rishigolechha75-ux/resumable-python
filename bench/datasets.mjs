// Downloads the two public program sets used in the evaluation into data/ and
// turns each problem into one self-contained program: solution plus its tests.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

const SOURCES = {
  // Mostly Basic Python Problems, Austin et al. 2021, CC BY 4.0
  'mbpp.jsonl': 'https://raw.githubusercontent.com/google-research/google-research/master/mbpp/mbpp.jsonl',
  // HumanEval, Chen et al. 2021, MIT
  'HumanEval.jsonl.gz': 'https://raw.githubusercontent.com/openai/human-eval/master/data/HumanEval.jsonl.gz',
};

export async function programs() {
  mkdirSync('data', { recursive: true });
  for (const [name, url] of Object.entries(SOURCES)) {
    if (existsSync(`data/${name}`)) continue;
    const r = await fetch(url);
    if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
    writeFileSync(`data/${name}`, Buffer.from(await r.arrayBuffer()));
  }
  const rows = (s) => s.toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  // Each assert is preceded by a print of what it evaluates, so outputs are compared and not only pass/fail.
  const probe = (t) => {
    const m = /^\s*assert\s+(.+?)\s*==/.exec(t);
    return m && balanced(m[1]) ? `print(${m[1]})\n${t}` : t;
  };
  const mbpp = rows(readFileSync('data/mbpp.jsonl')).map((d) => ({
    set: 'mbpp', id: `mbpp/${d.task_id}`, src: [d.test_setup_code, d.code, ...d.test_list.map(probe)].filter(Boolean).join('\n') + '\n',
  }));
  const he = rows(gunzipSync(readFileSync('data/HumanEval.jsonl.gz'))).map((d) => ({
    set: 'humaneval', id: d.task_id, src: `${d.prompt}${d.canonical_solution}\n${d.test}\ncheck(${d.entry_point})\nprint('ok')\n`,
  }));
  return [...mbpp, ...he];
}
function balanced(s) { let n = 0; for (const c of s) { if ('([{'.includes(c)) n++; else if (')]}'.includes(c)) n--; if (n < 0) return false; } return n === 0; }
