// One scan run: read config, fetch, update state, write the report.
import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { enabledEntries, resolveSettings, validateConfig } from './config.mjs';
import { scanAll } from './scanner.mjs';
import { applyRun, loadState, saveState } from './state.mjs';
import { renderAllOpen, renderCsv, renderReport } from './report.mjs';
import { writeFileAtomic } from './fsutil.mjs';
import { meetsExperienceCutoff } from './experience.mjs';

/**
 * @param {object} o
 * @param {object} o.config        parsed portals.yml
 * @param {Map<string, object>} o.providers
 * @param {string} o.dataDir       directory holding seen.tsv and the report files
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
  const allOpenPath = path.join(dataDir, 'all-open.md');
  const csvPath = path.join(dataDir, 'openings.csv');

  const previous = loadState(statePath);
  const experienceCache = new Map();
  if (config.experience_filter) {
    for (const row of previous ?? []) {
      if (row.status !== 'open' || !row.min_years) continue;
      if (!experienceCache.has(row.source)) experienceCache.set(row.source, new Map());
      experienceCache.get(row.source).set(row.key, row.min_years);
    }
  }
  let isBaseline = baseline;
  if (previous === null && !baseline) {
    isBaseline = true;
    log('No saved state yet: treating this run as the baseline.');
  }

  const results = await scanAll(config, providers, {
    only,
    makeCtx,
    experienceCache,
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
  const info = {
    today,
    newWindowDays: settings.new_window_days,
    baseline: isBaseline,
    stats,
    enabledNames: enabledEntries(config).map((e) => e.name),
    experienceCutoff: config.experience_filter?.drop_at_or_above,
  };
  const enabled = new Set(info.enabledNames);
  const openRows = rows.filter((row) => row.status === 'open' && enabled.has(row.source));
  const experienceHidden = openRows.filter((row) => meetsExperienceCutoff(row, info.experienceCutoff)).length;
  const visibleOpen = openRows.length - experienceHidden;
  const report = renderReport(rows, results, info);
  const allOpen = renderAllOpen(rows, results, info);
  const csv = renderCsv(rows, results, info);

  if (!dryRun) {
    saveState(statePath, rows);
    // Keep a file untouched when nothing changed, so git sees no diff.
    for (const [file, text] of [[reportPath, report], [allOpenPath, allOpen], [csvPath, csv]]) {
      const same = existsSync(file) && readFileSync(file, 'utf8') === text;
      if (!same) writeFileAtomic(file, text);
    }
  }
  return { results, rows, stats, report, allOpen, csv, experienceHidden, visibleOpen, baseline: isBaseline, today, statePath, reportPath, allOpenPath, csvPath };
}
