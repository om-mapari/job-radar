import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { validateConfig, loadConfig } from '../radar/config.mjs';
import { scanEntry } from '../radar/scanner.mjs';
import { runScan } from '../radar/run.mjs';
import { applyRun, parseState, serializeState } from '../radar/state.mjs';
import { mdText, mdUrl, renderReport } from '../radar/report.mjs';
import { buildLocationFilter } from '../radar/filters.mjs';

// A provider whose postings come from the entry itself, so no network is involved.
const fake = {
  id: 'fake',
  async fetch(entry) {
    if (entry._throw) throw new Error(entry._throw);
    if (entry._hang) await new Promise(() => { });
    const jobs = [...(entry._jobs ?? [])];
    if (entry._truncated) jobs.truncated = { reason: 'page-cap', fetched: jobs.length, total: 999 };
    return jobs;
  },
};
const providers = new Map([['fake', fake]]);
const makeCtx = () => ({});
const job = (title, id = title) => ({ title, url: `https://example.com/jobs/${encodeURIComponent(id)}`, location: 'Remote' });
const entry = (name, jobs, extra = {}) => ({ name, provider: 'fake', _jobs: jobs, ...extra });
const baseFilter = { positive: ['engineer'], negative: ['intern'] };

// ---- config validation -------------------------------------------------
{
  const ok = validateConfig({ title_filter: baseFilter, tracked_companies: [entry('A', [])] }, providers);
  assert.deepEqual(ok.errors, []);

  const noName = validateConfig({ title_filter: baseFilter, tracked_companies: [{ provider: 'fake' }] }, providers);
  assert.ok(noName.errors.some((e) => /no name/.test(e)));

  const emptyFilter = validateConfig({ title_filter: { positive: [] }, tracked_companies: [entry('A', [])] }, providers);
  assert.ok(emptyFilter.errors.some((e) => /positive is empty/.test(e)));

  const noFilter = validateConfig({ tracked_companies: [entry('A', [])] }, providers);
  assert.ok(noFilter.errors.some((e) => /title_filter is missing/.test(e)));

  const unknown = validateConfig({ title_filter: baseFilter, tracked_companies: [{ name: 'A', provider: 'nope' }] }, providers);
  assert.ok(unknown.errors.some((e) => /unknown provider: nope/.test(e)));

  const dup = validateConfig({ title_filter: baseFilter, tracked_companies: [entry('A', []), entry('a', [])] }, providers);
  assert.ok(dup.errors.some((e) => /listed twice/.test(e)));

  const badUrl = validateConfig({ title_filter: baseFilter, tracked_companies: [entry('A', [], { careers_url: 'not a url' })] }, providers);
  assert.ok(badUrl.errors.some((e) => /not a valid http/.test(e)));

  const badSetting = validateConfig({ title_filter: baseFilter, settings: { concurrency: 0 }, tracked_companies: [entry('A', [])] }, providers);
  assert.ok(badSetting.errors.some((e) => /settings.concurrency/.test(e)));

  const none = validateConfig({ title_filter: baseFilter, tracked_companies: [] }, providers);
  assert.ok(none.errors.some((e) => /no companies/.test(e)));
}

// ---- scanEntry -----------------------------------------------------------
{
  const config = { title_filter: baseFilter };
  const jobs = [job('Backend Engineer'), job('Backend Engineer'), job('Engineering Intern'), job('Office Manager'), { title: '', url: 'https://example.com/x' }, { title: 'Bad Url Engineer', url: 'javascript:alert(1)' }];
  const r = await scanEntry(entry('Acme', jobs), config, providers, { timeoutMs: 5000, makeCtx });
  assert.equal(r.status, 'ok');
  assert.deepEqual(r.jobs.map((j) => j.title), ['Backend Engineer'], 'filter, dedupe and invalid rows');
  assert.equal(r.complete, true);
  assert.match(r.note, /2 postings skipped/);

  const failing = await scanEntry(entry('Boom', [], { _throw: 'HTTP 503' }), config, providers, { timeoutMs: 5000, makeCtx });
  assert.equal(failing.status, 'error');
  assert.match(failing.note, /503/);

  const hang = await scanEntry(entry('Slow', [], { _hang: true }), config, providers, { timeoutMs: 50, makeCtx });
  assert.equal(hang.status, 'error');
  assert.match(hang.note, /timed out/);

  const partial = await scanEntry(entry('Big', [job('Staff Engineer')], { _truncated: true }), config, providers, { timeoutMs: 5000, makeCtx });
  assert.equal(partial.status, 'ok');
  assert.equal(partial.complete, false, 'a truncated board is never complete');

  const empty = await scanEntry(entry('Empty', []), config, providers, { timeoutMs: 5000, makeCtx });
  assert.equal(empty.complete, false, 'an empty board is not trusted to close postings');

  const override = await scanEntry(entry('Ovr', [job('Designer')], { title_filter: { positive: ['designer'] } }), config, providers, { timeoutMs: 5000, makeCtx });
  assert.deepEqual(override.jobs.map((j) => j.title), ['Designer'], 'per-company positive list replaces the global one');
}

// ---- state: baseline, new, closed, reopened ----------------------------------
const dir = mkdtempSync(path.join(tmpdir(), 'jr-radar-'));
try {
  const day = (d) => new Date(`2026-03-${String(d).padStart(2, '0')}T06:00:00Z`);
  const run = (config, o = {}) => runScan({ config, providers, dataDir: dir, makeCtx, now: day(1), ...o });
  const cfg = (jobs, extra) => ({ title_filter: baseFilter, tracked_companies: [entry('Acme', jobs, extra)] });
  const A = job('Backend Engineer', 'a');
  const B = job('Data Engineer', 'b');

  // First run with no state is a baseline: nothing counts as new.
  let r = await run(cfg([A, B]));
  assert.equal(r.baseline, true);
  assert.equal(r.stats.added, 0);
  assert.ok(existsSync(path.join(dir, 'seen.tsv')) && existsSync(path.join(dir, 'openings.md')));
  assert.match(readFileSync(path.join(dir, 'openings.md'), 'utf8'), /Baseline run/);
  assert.doesNotMatch(readFileSync(path.join(dir, 'openings.md'), 'utf8').split('## Open now')[0], /Backend Engineer/, 'baseline postings are not listed as new');

  // Second run: nothing new.
  r = await run(cfg([A, B]), { now: day(2) });
  assert.equal(r.baseline, false);
  assert.equal(r.stats.added, 0);

  // A posting that was never seen shows up as new.
  const C = job('Platform Engineer', 'c');
  r = await run(cfg([A, B, C]), { now: day(3) });
  assert.equal(r.stats.added, 1);
  let report = readFileSync(path.join(dir, 'openings.md'), 'utf8');
  assert.match(report.split('## Open now')[0], /Platform Engineer/);

  // Same data again: report file is untouched and nothing new.
  const before = readFileSync(path.join(dir, 'openings.md'), 'utf8');
  r = await run(cfg([A, B, C]), { now: day(3) });
  assert.equal(r.stats.added, 0);
  assert.equal(readFileSync(path.join(dir, 'openings.md'), 'utf8'), before);

  // Removing a row from seen.tsv makes exactly that posting new again.
  const stateFile = path.join(dir, 'seen.tsv');
  const rows = parseState(readFileSync(stateFile, 'utf8')).filter((x) => x.title !== 'Data Engineer');
  writeFileSync(stateFile, serializeState(rows));
  r = await run(cfg([A, B, C]), { now: day(4) });
  assert.equal(r.stats.added, 1);

  // A posting missing on one day is still open; missing on a second day it closes.
  r = await run(cfg([A, C]), { now: day(5) });
  assert.equal(r.rows.find((x) => x.title === 'Data Engineer').status, 'open');
  r = await run(cfg([A, C]), { now: day(5) });
  assert.equal(r.rows.find((x) => x.title === 'Data Engineer').status, 'open', 'two runs on one day count as one miss');
  r = await run(cfg([A, C]), { now: day(6) });
  assert.equal(r.rows.find((x) => x.title === 'Data Engineer').status, 'closed');
  assert.equal(r.stats.closed, 1);
  assert.match(readFileSync(path.join(dir, 'openings.md'), 'utf8').split('## Recently closed')[1], /Data Engineer/);

  // Coming back counts as new again.
  r = await run(cfg([A, B, C]), { now: day(7) });
  assert.equal(r.stats.reopened, 1);
  assert.equal(r.rows.find((x) => x.title === 'Data Engineer').status, 'open');

  // A failing company leaves its rows alone, and the report says so.
  r = await run(cfg([], { _throw: 'HTTP 500' }), { now: day(8) });
  assert.ok(r.rows.filter((x) => x.source === 'Acme' && x.status === 'open').length >= 3);
  assert.equal(r.stats.closed, 0);
  assert.match(r.report, /Could not check[\s\S]*HTTP 500/);

  // A partial read never closes postings.
  r = await run(cfg([A], { _truncated: true }), { now: day(9) });
  r = await run(cfg([A], { _truncated: true }), { now: day(10) });
  assert.equal(r.rows.filter((x) => x.status === 'closed').length, 0);
  assert.match(r.report, /Read in part/);

  // Closed postings are dropped after keep_closed_days.
  const pruned = applyRun(
    [{ key: 'k', source: 'S', company: 'S', title: 'T', url: 'https://e.com/1', location: '', first_seen: '2026-01-01', last_seen: '2026-01-02', status: 'closed', missed: '2', miss_date: '', closed_at: '2026-01-03', origin: 'scan' }],
    [], { today: '2026-02-01', keepClosedDays: 7 },
  );
  assert.equal(pruned.rows.length, 0);
  assert.equal(pruned.stats.pruned, 1);

  // Dry run writes nothing.
  const dry = mkdtempSync(path.join(tmpdir(), 'jr-dry-'));
  try {
    await runScan({ config: cfg([A]), providers, dataDir: dry, makeCtx, dryRun: true });
    assert.equal(existsSync(path.join(dry, 'seen.tsv')), false);
    assert.equal(existsSync(path.join(dry, 'openings.md')), false);
  } finally {
    rmSync(dry, { recursive: true, force: true });
  }

  // An invalid config stops before anything is fetched.
  await assert.rejects(() => run({ title_filter: { positive: [] }, tracked_companies: [] }), /problem/);
  // Naming a company that does not exist is an error, not a silent no-op.
  await assert.rejects(() => run(cfg([A]), { only: ['Nope'] }), /No enabled company matches/);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

// ---- location filter -------------------------------------------------------------
{
  const f = buildLocationFilter({ allow: ['India', 'Pune', 'Remote'], block: ['United States', 'UK'] });
  assert.equal(f({ location: '' }), true, 'no location passes');
  assert.equal(f({}), true, 'missing location passes');
  assert.equal(f({ location: 'Pune, Maharashtra' }), true);
  assert.equal(f({ location: 'Remote - United States' }), true, 'allow wins over block');
  assert.equal(f({ location: 'London, UK' }), false, 'blocked');
  assert.equal(f({ location: 'San Francisco, CA' }), false, 'allow list set and nothing matched');
  assert.equal(f({ location: 'Tokyo', locations: ['Tokyo', 'Bengaluru, India'] }), true, 'any listed place can match');
  const blockOnly = buildLocationFilter({ block: ['UK'] });
  assert.equal(blockOnly({ location: 'London, UK' }), false);
  assert.equal(blockOnly({ location: 'Dubuque, Iowa' }), true, '"UK" is a whole word only');
  assert.equal(blockOnly({ location: 'Paris' }), true);
  assert.equal(buildLocationFilter(undefined)({ location: 'Anywhere' }), true);

  const config = { title_filter: baseFilter, location_filter: { allow: ['India'] } };
  const r = await scanEntry(entry('Loc', [{ ...job('Backend Engineer', 'in'), location: 'Pune, India' }, { ...job('Data Engineer', 'us'), location: 'Austin, TX' }]), config, providers, { timeoutMs: 5000, makeCtx });
  assert.deepEqual(r.jobs.map((j) => j.title), ['Backend Engineer']);
  const v = validateConfig({ title_filter: baseFilter, location_filter: { positive: ['India'] }, tracked_companies: [entry('A', [])] }, providers);
  assert.ok(v.warnings.some((w) => /location_filter\.positive is not recognised/.test(w)));
  assert.ok(validateConfig({ title_filter: baseFilter, location_filter: { allow: 'India' }, tracked_companies: [entry('A', [])] }, providers).errors.some((e) => /location_filter\.allow/.test(e)));
}

// ---- report safety -------------------------------------------------------------
{
  assert.equal(mdText('A | B\n[x](y) <b>*'), 'A \\| B \\[x\\](y) \\<b\\>\\*');
  assert.equal(mdUrl('javascript:alert(1)'), '');
  assert.equal(mdUrl('https://e.com/a b(1)'), 'https://e.com/a%20b%281%29');
  const html = renderReport(
    [{ key: 'k', source: 'S', company: 'S', title: 'Evil ](http://x) <script>', url: 'https://e.com/1', location: '', first_seen: '2026-03-01', last_seen: '2026-03-01', status: 'open', missed: '0', miss_date: '', closed_at: '', origin: 'scan' }],
    [{ name: 'S', status: 'ok', complete: true, jobs: [], note: '' }],
    { today: '2026-03-01', newWindowDays: 7, baseline: false, stats: { added: 1, reopened: 0 }, enabledNames: ['S'] },
  );
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /Evil \\\]\(http:\/\/x\) \\<script\\>/);
}

// ---- loadConfig errors -----------------------------------------------------------
assert.throws(() => loadConfig(path.join(tmpdir(), 'jr-does-not-exist.yml')), /not found/);

console.log('radar tests ok');
