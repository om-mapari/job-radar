// Minimal test runner: finds every tests/**/*.test.mjs and runs each in its own
// Node process. A suite passes when its process exits 0. No dependencies.
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const filter = process.argv[2] || '';

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (name.endsWith('.test.mjs')) out.push(full);
  }
  return out;
}

const suites = walk(root).filter((f) => f.includes(filter));
let failed = 0;
for (const file of suites) {
  const rel = path.relative(path.dirname(root), file);
  const res = spawnSync(process.execPath, [file], { encoding: 'utf8', timeout: 60_000 });
  if (res.status === 0) {
    console.log(`PASS  ${rel}`);
  } else {
    failed++;
    console.log(`FAIL  ${rel}`);
    const text = `${res.stdout || ''}${res.stderr || ''}`.trim().split('\n').slice(-15).join('\n');
    if (text) console.log(text.replace(/^/gm, '      '));
  }
}
console.log(`\n${suites.length - failed}/${suites.length} suites passed`);
process.exit(failed ? 1 : 0);
