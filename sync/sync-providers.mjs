#!/usr/bin/env node
/**
 * sync-providers.mjs: copies the provider modules and their support files
 * from an upstream checkout into this project. No AI, no network.
 *
 * It only copies. It never edits a copied file, so a later sync can overwrite
 * them safely. What it copies is derived from the code itself: every file in
 * `providers/`, plus the closure of relative imports reached from them, plus
 * the roots listed in `extra_roots` in sync/manifest.json.
 *
 * Usage:
 *   node sync/sync-providers.mjs --upstream <path> [--dry-run]
 *   node sync/sync-providers.mjs --upstream <path> --allow-new-support
 *   node sync/sync-providers.mjs --check        # verify the local tree, no upstream needed
 *
 * Flags:
 *   --upstream <path>      Upstream checkout. Defaults to `upstream_path` in the manifest.
 *   --dry-run              Print the report, write nothing.
 *   --allow-new-support    Accept support files (outside providers/) not yet in the manifest.
 *   --force                Overwrite copied files that were edited locally.
 *   --check                Verify manifest hashes and that every import resolves. Used by tests.
 *
 * Exit codes: 0 ok, 1 error, 2 blocked: new support files need review,
 * 3 blocked: local edits to copied files.
 */
import {
  existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST_PATH = path.join(PROJECT_ROOT, 'sync', 'manifest.json');
const PARSEABLE = /\.(mjs|js|cjs)$/;
// Upstream modules that must never be pulled in as a support file: they belong
// to the tracker, pipeline, plugin or AI parts of the source project.
const BLOCKED = /(^|\/)(tracker|merge-tracker|pipeline-lock|verify-portals|plugins\/|scan\.mjs$|.*-eval\.mjs$|openrouter|generate-)/;

// Helpers exported by this project's own tests/helpers.mjs. An upstream provider
// test is copied only when it imports nothing else from its helper file.
const SUPPORTED_HELPERS = new Set(['pass', 'fail', 'warn', 'results', 'ROOT', 'NODE', 'rmSync', 'captureConsoleErrors']);
const TESTS_DIR = 'tests/providers';

const posix = (p) => p.split(path.sep).join('/');
const TEXT_EXT = /\.(mjs|js|cjs|json|html?|xml|txt|md|csv|tsv|ya?ml|rss|atom|svg)$/i;
// Line endings are normalised for text files so a hash is the same on every OS; binaries stay as-is.
const normalizeText = (buf, rel = '') => (TEXT_EXT.test(rel) || rel === ''
  ? Buffer.from(buf.toString('utf8').replace(/\r\n/g, '\n'), 'utf8')
  : buf);
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/** All import specifiers in a source file: static, re-export and literal dynamic imports. */
export function extractSpecifiers(source) {
  const specs = new Set();
  const staticRe = /(?:^|\n)[ \t]*(?:import|export)\b[^;'"`]*?\bfrom\s*['"]([^'"\n]+)['"]/g;
  const sideEffectRe = /(?:^|\n)[ \t]*import\s*['"]([^'"\n]+)['"]/g;
  for (const re of [staticRe, sideEffectRe]) {
    for (const m of source.matchAll(re)) specs.add(m[1]);
  }
  for (const line of source.split('\n')) {
    const t = line.trimStart();
    if (t.startsWith('*') || t.startsWith('//') || t.startsWith('/*')) continue; // comments, JSDoc
    for (const m of line.matchAll(/\bimport\(\s*['"]([^'"\n]+)['"]\s*\)/g)) specs.add(m[1]);
  }
  return [...specs];
}

const builtins = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);

function barePackageName(spec) {
  if (spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('node:') || builtins.has(spec)) return null;
  const parts = spec.split('/');
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

/**
 * Walk relative imports from `starts` inside `root`.
 * @returns {{files: Set<string>, bare: Map<string, Set<string>>, missing: {from: string, spec: string}[]}}
 */
export function importClosure(root, starts) {
  const files = new Set();
  const bare = new Map();
  const missing = [];
  const queue = [...starts];
  while (queue.length) {
    const rel = queue.pop();
    if (files.has(rel)) continue;
    const abs = path.join(root, rel);
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      missing.push({ from: '(root)', spec: rel });
      continue;
    }
    files.add(rel);
    if (!PARSEABLE.test(rel)) continue;
    const source = readFileSync(abs, 'utf8');
    for (const spec of extractSpecifiers(source)) {
      const pkg = barePackageName(spec);
      if (pkg) {
        if (!bare.has(pkg)) bare.set(pkg, new Set());
        bare.get(pkg).add(rel);
        continue;
      }
      if (!spec.startsWith('.')) continue; // node: builtins
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec));
      if (target.startsWith('..')) {
        missing.push({ from: rel, spec });
        continue;
      }
      if (!existsSync(path.join(root, target)) || !statSync(path.join(root, target)).isFile()) {
        missing.push({ from: rel, spec });
        continue;
      }
      if (!files.has(target)) queue.push(target);
    }
  }
  return { files, bare, missing };
}

/**
 * Upstream provider tests that can run here: every relative import resolves to a
 * copied file (or to this project's own tests/helpers.mjs, limited to the helpers
 * it provides), and every `join(ROOT, '<file>')` target is a copied file.
 * @returns {{eligible: string[], skipped: {file: string, reason: string}[]}}
 */
export function eligibleTests(upstream, desired, excluded = []) {
  const eligible = [];
  const skipped = [];
  const companions = new Set();
  const dir = path.join(upstream, TESTS_DIR);
  if (!existsSync(dir)) return { eligible, skipped, companions: [] };

  // Files a test may read by name: fixtures, plus non-test helper files beside the tests.
  const candidates = [];
  const walkFiles = (abs, rel) => {
    for (const n of readdirSync(abs)) {
      const a = path.join(abs, n);
      const r = `${rel}/${n}`;
      if (statSync(a).isDirectory()) walkFiles(a, r); else candidates.push(r);
    }
  };
  if (existsSync(path.join(upstream, 'tests/fixtures'))) walkFiles(path.join(upstream, 'tests/fixtures'), 'tests/fixtures');
  for (const n of readdirSync(dir)) {
    if (!n.endsWith('.test.mjs') && statSync(path.join(dir, n)).isFile()) candidates.push(`${TESTS_DIR}/${n}`);
  }
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  for (const name of readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    if (!name.endsWith('.test.mjs') || !statSync(full).isFile()) continue;
    const rel = `${TESTS_DIR}/${name}`;
    if (excluded.includes(rel)) { skipped.push({ file: rel, reason: 'listed in exclude_tests' }); continue; }
    const src = readFileSync(full, 'utf8');
    let reason = '';
    for (const spec of extractSpecifiers(src)) {
      if (!spec.startsWith('.')) continue;
      const target = path.posix.normalize(path.posix.join(TESTS_DIR, spec));
      if (target === 'tests/helpers.mjs') continue;
      if (!desired.has(target)) { reason = `imports ${target}`; break; }
    }
    if (!reason) {
      for (const m of src.matchAll(/\bjoin\(\s*ROOT\s*,\s*['"]([^'"]+\.(?:mjs|js))['"]/g)) {
        if (!desired.has(m[1])) { reason = `loads ${m[1]}`; break; }
      }
    }
    if (!reason) {
      // Any quoted path that names an upstream code file we did not copy (join(ROOT, ...), resolve(...), spawn args).
      // Comment lines are dropped first: apostrophes in prose would otherwise mispair the quotes.
      const code = src.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
      for (const m of code.matchAll(/(?<=['"`])((?:[\w.-]+\/)*[\w.-]+\.(?:mjs|js|cjs))(?=['"`])/g)) {
        const raw = m[1];
        // A relative literal may be resolved from the test file or from the repo root, so check both.
        const forms = raw.startsWith('.')
          ? [path.posix.normalize(path.posix.join(TESTS_DIR, raw)), raw.replace(/^(\.\.?\/)+/, '')]
          : [raw];
        for (const lit of forms) {
          if (lit.startsWith('..') || lit.endsWith('.test.mjs') || desired.has(lit) || lit.startsWith('tests/')) continue;
          if (existsSync(path.join(upstream, lit)) && statSync(path.join(upstream, lit)).isFile()) { reason = `uses ${lit}`; break; }
        }
        if (reason) break;
      }
    }
    if (!reason) {
      for (const m of src.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"]\.\.\/helpers\.mjs['"]/g)) {
        for (const raw of m[1].split(',')) {
          const n = raw.trim().replace(/\s+as\s+.*/, '');
          if (n && !SUPPORTED_HELPERS.has(n)) { reason = `needs helper ${n}`; break; }
        }
        if (reason) break;
      }
    }
    if (reason) { skipped.push({ file: rel, reason }); continue; }
    eligible.push(rel);
    for (const c of candidates) {
      const base = path.posix.basename(c);
      if (new RegExp(`['"\`/]${esc(base)}['"\`]`).test(src)) companions.add(c);
    }
  }
  return { eligible, skipped, companions: [...companions].sort() };
}

function readManifest() {
  if (!existsSync(MANIFEST_PATH)) {
    return { upstream_path: '', upstream_sha: '', upstream_dirty: false, synced_at: '', extra_roots: ['title-keywords.mjs'], exclude_tests: [], files: {} };
  }
  return JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
}

function writeManifest(manifest) {
  const sorted = Object.fromEntries(Object.entries(manifest.files).sort(([a], [b]) => a.localeCompare(b)));
  const out = { ...manifest, files: sorted };
  mkdirSync(path.dirname(MANIFEST_PATH), { recursive: true });
  const tmp = `${MANIFEST_PATH}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(out, null, 2)}\n`);
  renameSync(tmp, MANIFEST_PATH);
}

function projectDeps() {
  const pkg = JSON.parse(readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
  return new Set([...Object.keys(pkg.dependencies || {}), ...Object.keys(pkg.devDependencies || {})]);
}

function unknownPackages(bare) {
  const deps = projectDeps();
  const out = [];
  for (const [pkg, from] of bare) if (!deps.has(pkg)) out.push({ pkg, from: [...from] });
  return out;
}

function gitInfo(upstream, files) {
  const sha = spawnSync('git', ['-C', upstream, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  const status = spawnSync('git', ['-C', upstream, 'status', '--porcelain', '--', ...files], { encoding: 'utf8' });
  return {
    sha: sha.status === 0 ? sha.stdout.trim() : 'unknown',
    dirty: status.status === 0 ? status.stdout.trim().length > 0 : false,
  };
}

function parseArgs(argv) {
  const args = { dryRun: false, allowNewSupport: false, force: false, check: false, upstream: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') args.dryRun = true;
    else if (a === '--allow-new-support') args.allowNewSupport = true;
    else if (a === '--force') args.force = true;
    else if (a === '--check') args.check = true;
    else if (a === '--upstream') args.upstream = argv[++i] || '';
    else { console.error(`Unknown argument: ${a}`); process.exit(1); }
  }
  return args;
}

/** --check: verify the local tree against the manifest. Returns the list of problems. */
export function checkLocal() {
  const manifest = readManifest();
  const problems = [];
  const listed = Object.keys(manifest.files);
  if (listed.length === 0) problems.push('manifest lists no files; run a sync first');
  for (const rel of listed) {
    const abs = path.join(PROJECT_ROOT, rel);
    if (!existsSync(abs)) { problems.push(`missing: ${rel}`); continue; }
    if (sha256(normalizeText(readFileSync(abs), rel)) !== manifest.files[rel]) problems.push(`edited locally: ${rel}`);
  }
  // Copied tests import this project's own tests/helpers.mjs, so only the code files are closure-checked.
  const code = listed.filter((f) => !f.startsWith('tests/') && existsSync(path.join(PROJECT_ROOT, f)));
  const { missing, bare, files: reached } = importClosure(PROJECT_ROOT, code);
  for (const m of missing) problems.push(`unresolved import: ${m.from} -> ${m.spec}`);
  const inManifest = new Set(listed);
  for (const f of reached) if (!inManifest.has(f)) problems.push(`imported but not in manifest: ${f}`);
  for (const u of unknownPackages(bare)) problems.push(`npm package not in package.json: ${u.pkg} (used by ${u.from.join(', ')})`);
  return problems;
}

function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.check) {
    const problems = checkLocal();
    if (problems.length) {
      console.error(`sync check failed (${problems.length}):`);
      for (const p of problems) console.error(`  - ${p}`);
      process.exit(1);
    }
    console.log(`sync check ok: ${Object.keys(readManifest().files).length} copied files, all imports resolve`);
    return;
  }

  const manifest = readManifest();
  // An --upstream path is relative to where you run the command; a manifest path is relative to this project.
  const upstream = args.upstream ? path.resolve(args.upstream) : path.resolve(PROJECT_ROOT, manifest.upstream_path || '');
  if (!args.upstream && !manifest.upstream_path) {
    console.error('Pass --upstream <path> (no upstream_path in the manifest yet).');
    process.exit(1);
  }
  if (!existsSync(path.join(upstream, 'providers'))) {
    console.error(`No providers/ directory in ${upstream}`);
    process.exit(1);
  }

  const providerFiles = readdirSync(path.join(upstream, 'providers'))
    .filter((n) => PARSEABLE.test(n) && statSync(path.join(upstream, 'providers', n)).isFile())
    .map((n) => `providers/${n}`);
  const extraRoots = manifest.extra_roots?.length ? manifest.extra_roots : ['title-keywords.mjs'];
  const { files: desired, bare, missing } = importClosure(upstream, [...providerFiles, ...extraRoots]);

  const errors = [];
  for (const m of missing) errors.push(`upstream import does not resolve: ${m.from} -> ${m.spec}`);
  for (const u of unknownPackages(bare)) errors.push(`npm package not in package.json: ${u.pkg} (used by ${u.from.join(', ')}). Add it to package.json first.`);
  for (const f of desired) if (!f.startsWith('providers/') && BLOCKED.test(f)) errors.push(`blocked support file pulled in by imports: ${f}`);

  const { eligible: testFiles, skipped: skippedTests, companions } = eligibleTests(upstream, desired, manifest.exclude_tests || []);
  const everything = new Set([...desired, ...testFiles, ...companions]);

  const newContent = new Map();
  for (const rel of everything) newContent.set(rel, normalizeText(readFileSync(path.join(upstream, rel)), rel));

  const added = [];
  const changed = [];
  let unchanged = 0;
  for (const rel of [...everything].sort()) {
    const h = sha256(newContent.get(rel));
    if (!(rel in manifest.files)) added.push(rel);
    else if (manifest.files[rel] !== h) changed.push(rel);
    else unchanged++;
  }
  const removed = Object.keys(manifest.files).filter((rel) => !everything.has(rel)).sort();
  const newSupport = added.filter((f) => !f.startsWith('providers/') && !f.startsWith('tests/'));
  const localEdits = Object.keys(manifest.files).filter((rel) => {
    const abs = path.join(PROJECT_ROOT, rel);
    return existsSync(abs) && sha256(normalizeText(readFileSync(abs), rel)) !== manifest.files[rel];
  });

  const list = (title, items) => {
    if (!items.length) return;
    console.log(`\n${title} (${items.length})`);
    for (const i of items) console.log(`  ${i}`);
  };
  console.log(`Upstream: ${upstream}`);
  console.log(`Provider files: ${providerFiles.length}   support files: ${desired.size - providerFiles.length}   provider tests: ${testFiles.length} (skipped ${skippedTests.length})   total: ${everything.size}`);
  console.log(`Unchanged: ${unchanged}`);
  list('Added providers', added.filter((f) => f.startsWith('providers/')));
  list('Added tests', added.filter((f) => f.startsWith('tests/')));
  list('NEW SUPPORT FILES (outside providers/)', newSupport);
  list('Changed', changed);
  list('Removed upstream', removed);
  list('Provider tests not copied', skippedTests.map((s) => `${s.file}  (${s.reason})`));
  list('LOCAL EDITS to copied files', localEdits);
  if (errors.length) {
    console.error('\nErrors:');
    for (const e of errors) console.error(`  - ${e}`);
    process.exit(1);
  }

  const blockedSupport = newSupport.length > 0 && !args.allowNewSupport;
  const blockedEdits = localEdits.length > 0 && !args.force;
  if (args.dryRun) {
    if (blockedSupport) console.log('\nWould stop: new support files need --allow-new-support after review.');
    if (blockedEdits) console.log('\nWould stop: local edits would be overwritten; review or pass --force.');
    console.log('\nDry run: nothing written.');
    return;
  }
  if (blockedSupport) {
    console.error('\nStopped: review the new support files above, then re-run with --allow-new-support.');
    process.exit(2);
  }
  if (blockedEdits) {
    console.error('\nStopped: copied files were edited locally. Review them, then re-run with --force.');
    process.exit(3);
  }

  for (const rel of everything) {
    const dest = path.join(PROJECT_ROOT, rel);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, newContent.get(rel));
  }
  for (const rel of removed) rmSync(path.join(PROJECT_ROOT, rel), { force: true });

  const info = gitInfo(upstream, [...desired]);
  writeManifest({
    // Stored relative to this project so the manifest carries no personal absolute path.
    upstream_path: (path.relative(PROJECT_ROOT, upstream) || '.').split(path.sep).join('/'),
    upstream_sha: info.sha,
    upstream_dirty: info.dirty,
    synced_at: new Date().toISOString(),
    extra_roots: extraRoots,
    exclude_tests: manifest.exclude_tests || [],
    files: Object.fromEntries([...everything].map((rel) => [rel, sha256(newContent.get(rel))])),
  });
  console.log(`\nSynced ${everything.size} files from upstream ${info.sha.slice(0, 8)}${info.dirty ? ' (copied files had uncommitted changes)' : ''}.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
