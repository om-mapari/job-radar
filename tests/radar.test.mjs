import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { validateConfig, loadConfig } from '../radar/config.mjs';
import { ctxForEntry, postedDate, scanEntry, scanAll, expectedWeight, runPool } from '../radar/scanner.mjs';
import { runScan } from '../radar/run.mjs';
import { applyRun, parseState, serializeState } from '../radar/state.mjs';
import { csvCell, headingAnchor, mdText, mdUrl, renderAllOpen, renderCsv, renderReport, shortLocation } from '../radar/report.mjs';
import { buildLocationFilter } from '../radar/filters.mjs';
import { describeVisa, visaTag } from '../radar/visa.mjs';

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
  assert.doesNotMatch(readFileSync(path.join(dir, 'openings.md'), 'utf8').split('## Companies')[0], /Backend Engineer/, 'baseline postings are not listed as new');

  // Second run: nothing new.
  r = await run(cfg([A, B]), { now: day(2) });
  assert.equal(r.baseline, false);
  assert.equal(r.stats.added, 0);

  // A posting that was never seen shows up as new.
  const C = job('Platform Engineer', 'c');
  r = await run(cfg([A, B, C]), { now: day(3) });
  assert.equal(r.stats.added, 1);
  let report = readFileSync(path.join(dir, 'openings.md'), 'utf8');
  assert.match(report.split('## Companies')[0], /Platform Engineer/);
  assert.match(readFileSync(path.join(dir, 'all-open.md'), 'utf8'), /Platform Engineer/);
  assert.match(readFileSync(path.join(dir, 'openings.csv'), 'utf8'), /Platform Engineer.*,yes,https:/);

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
    assert.equal(existsSync(path.join(dry, 'all-open.md')), false);
    assert.equal(existsSync(path.join(dry, 'openings.csv')), false);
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

// ---- posted date and matched keyword ------------------------------------------
{
  const now = Date.UTC(2026, 2, 10);
  assert.equal(postedDate(Date.UTC(2026, 2, 3, 15)), '2026-03-03');
  assert.equal(postedDate(undefined), '');
  assert.equal(postedDate(Date.UTC(1999, 0, 1), now), '', 'before 2000 is a parsing slip');
  assert.equal(postedDate(Date.UTC(2026, 5, 1), now), '', 'far in the future is a parsing slip');
  const config = { title_filter: { positive: ['Platform Engineer', 'SRE', 'backend + senior'], negative: ['intern'] } };
  const r = await scanEntry(entry('Dated', [
    { ...job('Senior Backend Platform Engineer', 'd1'), postedAt: Date.UTC(2026, 2, 3) },
    job('SRE Lead', 'd2'),
  ]), config, providers, { timeoutMs: 5000, makeCtx });
  const byTitle = Object.fromEntries(r.jobs.map((j) => [j.title, j]));
  assert.equal(byTitle['Senior Backend Platform Engineer'].posted, '2026-03-03');
  assert.equal(byTitle['Senior Backend Platform Engineer'].matchedOn, 'Platform Engineer, backend + senior');
  assert.equal(byTitle['SRE Lead'].posted, '', 'no date from the board');
  assert.equal(byTitle['SRE Lead'].matchedOn, 'SRE');
  // A per-company positive list is the one reported.
  const own = await scanEntry(entry('Own', [job('Data Engineer', 'o1')], { title_filter: { positive: ['Data'] } }), config, providers, { timeoutMs: 5000, makeCtx });
  assert.equal(own.jobs[0].matchedOn, 'Data');

  // State keeps the posted date and fills it into rows saved before the column existed, without making them new.
  const res = (jobs) => [{ name: 'S', status: 'ok', complete: true, jobs }];
  const j = { key: 'k1', title: 'SRE', url: 'https://e.com/1', company: 'S', location: 'Pune' };
  let st = applyRun([], res([{ ...j, posted: '2026-03-01', matchedOn: 'SRE' }]), { today: '2026-03-02' });
  assert.equal(st.rows[0].posted, '2026-03-01');
  assert.equal(st.rows[0].matched_on, 'SRE');
  st = applyRun(st.rows, res([{ ...j, posted: '', matchedOn: 'SRE' }]), { today: '2026-03-03' });
  assert.equal(st.rows[0].posted, '2026-03-01', 'a later read without a date keeps the known one');
  const oldFile = 'key\tsource\tcompany\ttitle\turl\tlocation\tfirst_seen\tlast_seen\tstatus\tmissed\tmiss_date\tclosed_at\torigin\n'
    + 'k1\tS\tS\tSRE\thttps://e.com/1\tPune\t2026-03-01\t2026-03-01\topen\t0\t\t\tbaseline\n';
  const old = parseState(oldFile);
  assert.equal(old[0].posted, '', 'old seen.tsv without the new columns still loads');
  st = applyRun(old, res([{ ...j, posted: '2026-02-20', matchedOn: 'SRE' }]), { today: '2026-03-04' });
  assert.equal(st.stats.added, 0);
  assert.equal(st.rows[0].first_seen, '2026-03-01');
  assert.equal(st.rows[0].posted, '2026-02-20');
  assert.match(serializeState(st.rows).split('\n')[0], /\tposted\tmatched_on\tvisa$/);
}
// ---- report layout --------------------------------------------------------------
{
  assert.equal(shortLocation('San Jose · San Francisco · Seattle · New York · Chicago'), 'San Jose · San Francisco · Seattle +2 more');
  assert.equal(shortLocation('Pune, Maharashtra, India'), 'Pune, Maharashtra, India', 'commas do not split places');
  assert.equal(shortLocation('A | B; C'), 'A · B · C');
  assert.ok(shortLocation('x'.repeat(200)).length <= 80);
  assert.equal(headingAnchor('Setu (Pine Labs) (3)'), 'setu-pine-labs-3');
  assert.equal(csvCell('=HYPERLINK("x")'), '"\'=HYPERLINK(""x"")"', 'a formula is defused and quoted');
  assert.equal(csvCell('-1'), "'-1");
  assert.equal(csvCell('Pune, India'), '"Pune, India"');
  assert.equal(csvCell('Plain'), 'Plain');
  const row = (o) => ({
    key: o.key, source: o.source ?? 'Acme', company: o.source ?? 'Acme', title: o.title, url: `https://e.com/${o.key}`, location: o.location ?? 'Pune',
    first_seen: o.first_seen ?? '2026-03-05', last_seen: '2026-03-05', status: o.status ?? 'open', missed: '0', miss_date: '', closed_at: o.closed_at ?? '', origin: o.origin ?? 'scan',
    posted: o.posted ?? '', matched_on: o.matched_on ?? 'SRE'
  });
  const rows = [
    row({ key: 'a', title: 'Old SRE', posted: '2026-01-02', origin: 'baseline', first_seen: '2026-03-01' }),
    row({ key: 'b', title: 'Fresh SRE', posted: '2026-03-04' }),
    row({ key: 'c', title: 'Undated SRE' }),
    row({ key: 'd', title: 'Gone SRE', status: 'closed', closed_at: '2026-03-05' }),
  ];
  const results = [
    { name: 'Acme', provider: 'greenhouse', status: 'ok', complete: true, fetched: 40, jobs: [], note: '' },
    { name: 'Big', provider: 'amazon', status: 'ok', complete: false, fetched: 10000, jobs: [], note: 'partial read (page-cap)' },
    { name: 'Down', provider: 'darwinbox', status: 'error', complete: false, fetched: 0, jobs: [], note: 'HTTP 403 Forbidden' },
  ];
  const info = { today: '2026-03-05', newWindowDays: 7, baseline: false, stats: {}, enabledNames: ['Acme', 'Big', 'Down'] };
  const md = renderReport(rows, results, info);
  const newPart = md.split('## Companies')[0];
  assert.match(newPart, /\| First seen \| Posted \| Company \| Role \| Location \| Matched on \| Visa \|/);
  assert.match(newPart, /\| 2026-03-05 \| 2026-03-04 \| Acme \| \[Fresh SRE\]/);
  assert.match(newPart, /\| 2026-03-05 \| - \| Acme \| \[Undated SRE\]/, 'no posted date shows a dash');
  assert.doesNotMatch(newPart, /Old SRE/, 'a baseline row is not new');
  assert.ok(newPart.indexOf('Fresh SRE') < newPart.indexOf('Undated SRE'), 'dated before undated on the same day');
  assert.match(md, /\| Acme \| greenhouse \| 40 \| 3 \| 2 \| complete \|/);
  assert.match(md, /\| Big \| amazon \| 10000 \| 0 \| 0 \| \*\*partial\*\* \|/);
  assert.match(md, /\| Down \| darwinbox \| - \| 0 \| 0 \| \*\*failed\*\* \|/);
  assert.match(md.split('## Recently closed')[1], /\| 2026-03-05 \| Acme \| Gone SRE \|/);
  assert.match(md, /2 companies checked, 1 could not be checked, 1 read in part/);
  const all = renderAllOpen(rows, results, info);
  assert.match(all, /\[Acme \(3\)\]\(#acme-3\)/);
  const acme = all.split('## Acme (3)')[1];
  assert.ok(acme.indexOf('Fresh SRE') < acme.indexOf('Old SRE') && acme.indexOf('Old SRE') < acme.indexOf('Undated SRE'), 'newest posted first, undated last');
  assert.doesNotMatch(all, /Gone SRE/, 'closed postings are not in all-open.md');
  const csv = renderCsv(rows, results, info).trim().split('\n');
  assert.equal(csv[0], 'first_seen,posted,company,title,location,matched_on,visa,new,url');
  assert.equal(csv.length, 4, 'header plus the three open postings');
  assert.equal(csv[1], '2026-03-05,2026-03-04,Acme,Fresh SRE,Pune,SRE,,yes,https://e.com/b');
  assert.match(csv[3], /^2026-03-01,2026-01-02,Acme,Old SRE,Pune,SRE,,,https:/);
}
// ---- per-entry timeout_seconds ----------------------------------------------------
{
  const v = (t) => validateConfig({ title_filter: baseFilter, tracked_companies: [entry('A', [], { timeout_seconds: t })] }, providers);
  assert.deepEqual(v(1000).errors, []);
  assert.ok(v(5).errors.some((e) => /timeout_seconds must be/.test(e)));
  assert.ok(v('x').errors.some((e) => /timeout_seconds must be/.test(e)));
  const slow = { id: 'slow', async fetch() { await new Promise((r) => setTimeout(r, 300)); return []; } };
  const cfg = { title_filter: baseFilter };
  const quick = await scanEntry({ name: 'S', provider: 'slow' }, cfg, { slow }, { timeoutMs: 50 });
  assert.equal(quick.status ?? quick.error ? 'err' : 'ok', 'err');
  const ok = await scanEntry({ name: 'S', provider: 'slow', timeout_seconds: 10 }, cfg, { slow }, { timeoutMs: 50 });
  assert.ok(!ok.error, 'entry timeout_seconds overrides the global timeout');
}
// ---- transport key ----------------------------------------------------------------
{
  const v = (transport) => validateConfig({ title_filter: baseFilter, tracked_companies: [entry('A', [], { transport })] }, providers);
  assert.deepEqual(v('curl').errors, []);
  assert.deepEqual(v('auto').errors, []);
  assert.ok(v('wget').errors.some((e) => /transport must be one of curl, auto/.test(e)));
  assert.ok(v(true).errors.some((e) => /transport must be one of/.test(e)));
  assert.deepEqual(validateConfig({ title_filter: baseFilter, tracked_companies: [entry('A', [])] }, providers).errors, []);
  const cfg = { title_filter: baseFilter };
  const calls = [];
  const fakeCurl = ({ base }) => { calls.push(base); return { curl: true }; };
  const probe = fakeProvider();
  function fakeProvider() { return { id: 'probe', async fetch(e, ctx) { return [{ title: 'Engineer', url: 'https://e.com/1', _ctx: ctx.curl ? 'curl' : 'node' }]; } }; }
  const withProbe = new Map([['probe', probe]]);
  const plain = await scanEntry({ name: 'P', provider: 'probe' }, cfg, withProbe, { timeoutMs: 5000, makeCtx, makeCurlCtx: fakeCurl });
  assert.equal(plain.status, 'ok');
  assert.equal(calls.length, 0, 'no transport key never builds a curl ctx');
  const viaCurl = await scanEntry({ name: 'P', provider: 'probe', transport: 'curl' }, cfg, withProbe, { timeoutMs: 5000, makeCtx, makeCurlCtx: fakeCurl });
  assert.equal(viaCurl.status, 'ok');
  assert.deepEqual(calls, [makeCtx], 'curl ctx wraps the normal makeCtx');
  // A curl failure (e.g. curl not installed) is an ordinary per-company error.
  const missing = () => ({ async fetchJson() { throw new Error('curl not found'); } });
  const needsCurl = { id: 'needs', async fetch(e, ctx) { await ctx.fetchJson('https://e.com'); return []; } };
  const bad = await scanEntry({ name: 'B', provider: 'needs', transport: 'curl' }, cfg, new Map([['needs', needsCurl]]), { timeoutMs: 5000, makeCtx, makeCurlCtx: missing });
  assert.equal(bad.status, 'error');
  assert.match(bad.note, /curl not found/);
  const throwsAtBuild = await scanEntry({ name: 'B', provider: 'needs', transport: 'curl' }, cfg, new Map([['needs', needsCurl]]), { timeoutMs: 5000, makeCtx, makeCurlCtx: () => { throw new Error('curl missing'); } });
  assert.equal(throwsAtBuild.status, 'error');
  // auto: retry through curl only after a Cloudflare challenge.
  const challenge = Object.assign(new Error('HTTP 429'), { status: 429, cfMitigated: 'challenge' });
  const nodeCtx = (err) => () => ({ async fetchJson() { throw err; } });
  const curlOk = () => ({ async fetchJson() { return { via: 'curl' }; } });
  assert.deepEqual(await ctxForEntry({ transport: 'auto' }, nodeCtx(challenge), curlOk).fetchJson('u'), { via: 'curl' });
  await assert.rejects(ctxForEntry({ transport: 'auto' }, nodeCtx(new Error('boom')), curlOk).fetchJson('u'), /boom/);
  await assert.rejects(ctxForEntry({}, nodeCtx(challenge), curlOk).fetchJson('u'), /429/);
}
// ---- loadConfig errors -----------------------------------------------------------
assert.throws(() => loadConfig(path.join(tmpdir(), 'jr-does-not-exist.yml')), /not found/);

console.log('radar tests ok');
// ---- scan order: slow boards start first, results stay in config order -----
{
  assert.equal(expectedWeight({ name: 'a' }), 0);
  assert.equal(expectedWeight({ name: 'a', timeout_seconds: 600, max_pages: 100 }), 1100);
  const started = [];
  const orderProvider = {
    id: 'order',
    async fetch(e) { started.push(e.name); return []; },
  };
  const orderProviders = new Map([['order', orderProvider]]);
  const orderConfig = {
    title_filter: baseFilter,
    settings: { concurrency: 1 },
    tracked_companies: [
      { name: 'Fast', provider: 'order' },
      { name: 'Slow', provider: 'order', timeout_seconds: 900 },
      { name: 'Medium', provider: 'order', max_pages: 50 },
    ],
  };
  const results = await scanAll(orderConfig, orderProviders, { makeCtx });
  assert.deepEqual(started, ['Slow', 'Medium', 'Fast'], 'slow entries start first');
  assert.deepEqual(results.map((r) => r.name), ['Fast', 'Slow', 'Medium'], 'results keep config order');
}
// ---- per-provider limits ----------------------------------------------------
{
  const items = [
    { n: 'a1', g: 'a' }, { n: 'a2', g: 'a' }, { n: 'a3', g: 'a' },
    { n: 'b1', g: 'b' }, { n: 'b2', g: 'b' }, { n: 'c1', g: '' },
  ];
  const live = { a: 0, b: 0 };
  const peak = { a: 0, b: 0 };
  const startedBeforeA3Done = [];
  let a3Done = false;
  const res = await runPool(items, 4, async (it) => {
    if (it.g) { live[it.g]++; peak[it.g] = Math.max(peak[it.g], live[it.g]); }
    if (!a3Done) startedBeforeA3Done.push(it.n);
    await new Promise((r) => setTimeout(r, it.g === 'a' ? 20 : 5));
    if (it.n === 'a3') a3Done = true;
    if (it.g) live[it.g]--;
    return it.n;
  }, { groupOf: (it) => it.g, groupLimits: { a: 1 } });
  assert.deepEqual(res, ['a1', 'a2', 'a3', 'b1', 'b2', 'c1'], 'results keep item order');
  assert.equal(peak.a, 1, 'group a never runs more than one at a time');
  assert.ok(peak.b >= 2, 'group b is not held back by the cap on a');
  assert.ok(startedBeforeA3Done.includes('b2') && startedBeforeA3Done.includes('c1'), 'free lanes run other providers while a is capped');
  const bad = validateConfig({ title_filter: baseFilter, settings: { provider_limits: { workday: 0 } }, tracked_companies: [entry('A', [])] }, providers);
  assert.ok(bad.errors.some((e) => /provider_limits\.workday/.test(e)));
  const good = validateConfig({ title_filter: baseFilter, settings: { provider_limits: { workday: 4 } }, tracked_companies: [entry('A', [])] }, providers);
  assert.deepEqual(good.errors, []);
  assert.deepEqual(good.warnings.filter((w) => /provider_limits/.test(w)), []);
}

// ---- visa hints ---------------------------------------------------------------
{
  assert.equal(visaTag({ location: 'Pune, India', description: 'We sponsor visas.' }), '', 'India postings are not checked');
  assert.equal(visaTag({ location: '', description: 'We sponsor visas.' }), '', 'no location is not checked');
  assert.equal(visaTag({ location: 'Austin, TX' }), 'unknown', 'no description');
  assert.equal(describeVisa('Visa sponsorship is available for this role. Relocation assistance is provided.'), 'visa, relocation');
  assert.equal(describeVisa('We are unable to provide visa sponsorship for this role.'), 'no-sponsorship');
  assert.equal(describeVisa('No visa sponsorship. You must be authorized to work in the United States.'), 'no-sponsorship, local-auth-required');
  assert.equal(describeVisa('This role does not offer sponsorship, but we do sponsor H-1B transfers elsewhere.'), 'no-sponsorship, visa', 'both signals are shown');
  assert.equal(describeVisa('Work from anywhere in the world.'), 'remote-anywhere');
  assert.equal(describeVisa('We are a fully remote company.'), 'remote');
  assert.equal(describeVisa('Build backend services in Go.'), 'no-mention');
  assert.equal(describeVisa('We do not discriminate on age, citizenship or marital status.'), 'no-mention', 'equal-opportunity wording is not a requirement');
  assert.equal(visaTag({ location: 'Hybrid · Austin, TX', description: 'We offer visa sponsorship.' }), 'visa');
  assert.equal(visaTag({ location: 'Remote · Bengaluru, India; Remote · United States', description: 'No sponsorship.' }), '', 'a location that includes India is not abroad');
}
