// Same protocol as reference.py for this interpreter: JSON lines {id, src} in, {id, out, err, ms} out.
import { readFileSync } from 'node:fs';
import { runHere } from './conformance.mjs';
for (const line of readFileSync(0, 'utf8').split('\n')) {
  if (!line) continue;
  const { id, src } = JSON.parse(line);
  const t = performance.now();
  const { out, err } = runHere(src);
  console.log(JSON.stringify({ id, out, err, ms: performance.now() - t }));
}
