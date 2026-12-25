#!/usr/bin/env node
// Checks the companies in portals.yml for openings and updates data/openings.md.
// No AI: it only calls each company's public job board.
//
//   node scan.mjs                   normal run: list what is new
//   node scan.mjs --baseline        record everything currently open as already seen
//   node scan.mjs --dry-run         print results, write nothing
//   node scan.mjs --company "Name"  scan one company (repeat the flag for several)
//   node scan.mjs --config file     use another portals file
//   node scan.mjs --data-dir dir    keep seen.tsv and the report files somewhere else
//
// Exit codes: 0 ok, 1 invalid config / nothing to scan / every company failed.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadProviders } from './providers/_registry.mjs';
import { loadConfig } from './radar/config.mjs';
import { runScan } from './radar/run.mjs';
import { meetsExperienceCutoff } from './radar/experience.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const HELP = `Usage: node scan.mjs [--baseline] [--dry-run] [--company <name>]... [--config <file>] [--data-dir <dir>]`;

function parseArgs(argv) {
  const o = { baseline: false, dryRun: false, only: [], config: path.join(root, 'portals.yml'), dataDir: path.join(root, 'data'), help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === '--baseline') o.baseline = true;
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--company') o.only.push(value());
    else if (a === '--config') o.config = path.resolve(value());
    else if (a === '--data-dir') o.dataDir = path.resolve(value());
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return o;
}

let opts;
try {
  opts = parseArgs(process.argv.slice(2));
} catch (err) {
  console.error(`${err.message}\n${HELP}`);
  process.exit(1);
}
if (opts.help) {
  console.log(HELP);
  process.exit(0);
}

try {
  const startedAt = Date.now();
  const config = loadConfig(opts.config);
  const providers = await loadProviders(path.join(root, 'providers'));
  const run = await runScan({
    config,
    providers,
    dataDir: opts.dataDir,
    dryRun: opts.dryRun,
    baseline: opts.baseline,
    only: opts.only,
    log: (line) => console.log(line),
  });

  if (opts.dryRun) {
    console.log('\nMatching postings (dry run, nothing written):');
    for (const r of run.results.filter((x) => x.status === 'ok')) {
      const jobs = r.jobs.filter((j) => !meetsExperienceCutoff({ min_years: String(j.minYears ?? '') }, config.experience_filter?.drop_at_or_above));
      console.log(`\n${r.name} (${jobs.length})`);
      for (const j of jobs) console.log(`  - ${j.title}${j.location ? ` [${j.location}]` : ''}${j.posted ? ` (posted ${j.posted})` : ''}${j.matchedOn ? ` {${j.matchedOn}}` : ''}\n    ${j.url}`);
    }
  }
  const slowest = [...run.results].filter((r) => Number.isFinite(r.ms)).sort((a, b) => b.ms - a.ms).slice(0, 12);
  if (run.results.length > 5) {
    console.log(`\nTotal time ${Math.round((Date.now() - startedAt) / 1000)}s for ${run.results.length} companies. Slowest:`);
    for (const r of slowest) console.log(`  ${String(Math.round(r.ms / 1000)).padStart(5)}s  ${r.name} (${r.status}, ${r.fetched} read)`);
  }
  const failed = run.results.filter((r) => r.status !== 'ok').length;
  console.log(`\n${run.results.length - failed}/${run.results.length} companies ok, ${run.visibleOpen} postings open`
    + `${config.experience_filter ? `, ${run.experienceHidden} hidden by experience` : ''}`
    + `${run.baseline ? ' (baseline recorded)' : `, ${run.stats.added + run.stats.reopened} new, ${run.stats.closed} closed`}`
    + `${opts.dryRun ? '' : `. Wrote ${path.relative(process.cwd(), run.reportPath) || run.reportPath}`}`);
  process.exit(failed === run.results.length ? 1 : 0);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
