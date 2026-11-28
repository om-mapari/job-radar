// One scan run: read config, fetch, update state, write the report.
import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { enabledEntries, resolveSettings, validateConfig } from './config.mjs';
import { scanAll } from './scanner.mjs';
import { applyRun, loadState, saveState } from './state.mjs';
import { renderReport } from './report.mjs';
import { writeFileAtomic } from './fsutil.mjs';

/**
 * @param {object} o
 * @param {object} o.config        parsed portals.yml
 * @param {Map<string, object>} o.providers
 * @param {string} o.dataDir       directory holding seen.tsv and openings.md
 * @param {boolean} [o.dryRun]     compute everything, write nothing
 * @param {boolean} [o.baseline]   record what is open as already seen
 * @param {string[]} [o.only]      scan just these company names
 * @param {Date} [o.now]
 * @param {(line: string) => void} [o.log]
 * @param {Function} [o.makeCtx]   test hook for the HTTP context
 */
export async function runScan({ config, providers, dataDir, dryRun = false, baseline = false, only = [], now = new Date(), log = () => {}, makeCtx }) {
  const { errors } = validateConfig(config, providers);
  if (errors.length) {
    const err = new Error(`portals.yml has ${errors.length} problem${errors.length === 1 ? '' : 's'}:\n  - ${errors.join('\n  - ')}`);
    err.code = 'INVALID_CONFIG';
    throw err;
  }

  const settings = resolveSettings(config);
  const today = now.toISOString().slice(0, 10);
  const statePath = path.join(dataDir, 'seen.tsv');
  const reportPath = path.join(dataDir, 'openings.md');

  const previous = loadState(statePath);
  let isBaseline = baseline;
  if (previous === null && !baseline) {
    isBaseline = true;
    log('No saved state yet: treating this run as the baseline.');
  }

  const results = await scanAll(config, providers, {
    only,
    makeCtx,
    onResult: (r) => {
      const detail = r.status === 'ok'
        ? `${r.fetched} postings read, ${r.jobs.length} match${r.note ? ` (${r.note})` : ''}`
        : `FAILED: ${r.note}`;
      log(`${r.status === 'ok' ? 'ok  ' : 'FAIL'} ${r.name}${r.provider ? ` [${r.provider}]` : ''}: ${detail}`);
    },
  });
  if (results.length === 0) {
    const err = new Error(only.length ? `No enabled company matches: ${only.join(', ')}` : 'No enabled companies to scan');
    err.code = 'NOTHING_TO_SCAN';
    throw err;
  }

  const { rows, stats } = applyRun(previous ?? [], results, {
    today,
    baseline: isBaseline,
    closeAfterMisses: settings.close_after_missed_runs,
    keepClosedDays: settings.keep_closed_days,
  });
  const report = renderReport(rows, results, {
    today,
    newWindowDays: settings.new_window_days,
    baseline: isBaseline,
    stats,
    enabledNames: enabledEntries(config).map((e) => e.name),
  });

  if (!dryRun) {
    saveState(statePath, rows);
    // Keep the file untouched when nothing changed, so git sees no diff.
    const same = existsSync(reportPath) && readFileSync(reportPath, 'utf8') === report;
    if (!same) writeFileAtomic(reportPath, report);
  }
  return { results, rows, stats, report, baseline: isBaseline, today, statePath, reportPath };
}
