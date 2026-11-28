import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { extractSpecifiers, importClosure, checkLocal } from '../sync/sync-providers.mjs';

// extractSpecifiers: static, multi-line, re-export, side-effect and dynamic imports
const sample = `
import a from './a.mjs';
import {
  b,
  c,
} from '../b.mjs';
export { d } from './d.mjs';
import './side.mjs';
const e = await import('./e.mjs');
/** @typedef {import('./comment-only.js').T} T */
// import('./line-comment.mjs')
const url = 'https://example.com/import(\\'./not-real.mjs\\')';
import fs from 'node:fs';
import yaml from 'js-yaml';
`;
const specs = extractSpecifiers(sample);
for (const want of ['./a.mjs', '../b.mjs', './d.mjs', './side.mjs', './e.mjs', 'node:fs', 'js-yaml']) {
  assert.ok(specs.includes(want), `expected ${want} in ${JSON.stringify(specs)}`);
}
assert.ok(!specs.includes('./comment-only.js'), 'JSDoc import() must be ignored');
assert.ok(!specs.includes('./line-comment.mjs'), 'line-comment import() must be ignored');

// importClosure: follows imports, reports unresolved ones, collects bare packages
const root = mkdtempSync(path.join(tmpdir(), 'jr-sync-'));
try {
  mkdirSync(path.join(root, 'lib'));
  writeFileSync(path.join(root, 'main.mjs'), "import './lib/x.mjs';\nimport 'js-yaml';\nimport './lib/gone.mjs';\n");
  writeFileSync(path.join(root, 'lib', 'x.mjs'), "import '../y.mjs';\n");
  writeFileSync(path.join(root, 'y.mjs'), 'export const y = 1;\n');
  const result = importClosure(root, ['main.mjs']);
  assert.deepEqual([...result.files].sort(), ['lib/x.mjs', 'main.mjs', 'y.mjs']);
  assert.deepEqual(result.missing.map((m) => m.spec), ['./lib/gone.mjs']);
  assert.ok(result.bare.has('js-yaml'));
} finally {
  rmSync(root, { recursive: true, force: true });
}

// The real tree must match the manifest and resolve every import
const problems = checkLocal();
assert.deepEqual(problems, [], `sync check problems:\n${problems.join('\n')}`);
console.log('sync tests ok');
