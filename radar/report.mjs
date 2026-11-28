// Renders data/openings.md from the stored rows and this run's results.
import { daysBetween } from './state.mjs';

const MD_SPECIAL = /[\\`*_[\]<>|~#]/g;

/** Plain text made safe for Markdown: posting titles come from outside and are not trusted. */
export function mdText(value) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().replace(MD_SPECIAL, '\\$&');
}

/** A link target that cannot break out of the (...) of a Markdown link. Returns '' for a non-http(s) URL. */
export function mdUrl(value) {
  let u;
  try { u = new URL(String(value ?? '').trim()); } catch { return ''; }
  if (!/^https?:$/.test(u.protocol)) return '';
  return u.href.replace(/[()\s<>"]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);
}

function link(title, url) {
  const href = mdUrl(url);
  const text = mdText(title) || '(untitled)';
  return href ? `[${text}](${href})` : text;
}

const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * @param {object[]} rows       stored state rows (after this run)
 * @param {object[]} results    this run's per-entry results
 * @param {{today: string, newWindowDays: number, baseline: boolean, stats: object, enabledNames: string[]}} info
 */
export function renderReport(rows, results, info) {
  const { today, newWindowDays, baseline, stats, enabledNames } = info;
  const enabled = new Set(enabledNames);
  const visible = rows.filter((r) => enabled.has(r.source));
  const open = visible.filter((r) => r.status === 'open');
  const closed = visible.filter((r) => r.status === 'closed');
  const fresh = open
    .filter((r) => r.origin === 'scan' && daysBetween(r.first_seen, today) < newWindowDays)
    .sort((a, b) => b.first_seen.localeCompare(a.first_seen) || a.company.localeCompare(b.company) || a.title.localeCompare(b.title));
  const failed = results.filter((r) => r.status !== 'ok');
  const partial = results.filter((r) => r.status === 'ok' && !r.complete);

  const out = [];
  out.push('# Openings', '');
  // Date only, so a run that finds nothing new leaves the rest of the file byte-identical.
  out.push(`_Last checked ${today} (UTC). ${count(results.length - failed.length, 'company', 'companies')} checked`
    + `${failed.length ? `, ${failed.length} could not be checked` : ''}. `
    + `${baseline ? 'Baseline run: everything currently open was recorded as already seen. ' : ''}`
    + `${count(fresh.length, 'new posting')} in the last ${count(newWindowDays, 'day')}, ${count(open.length, 'posting')} open now._`, '');

  out.push(`## New in the last ${count(newWindowDays, 'day')}`, '');
  if (fresh.length === 0) out.push(baseline ? '_Nothing yet. New postings will appear here from the next run._' : '_Nothing new._');
  else {
    out.push('| First seen | Company | Role | Location |', '| --- | --- | --- | --- |');
    for (const r of fresh) out.push(`| ${r.first_seen} | ${mdText(r.company)} | ${link(r.title, r.url)} | ${mdText(r.location)} |`);
  }
  out.push('');

  out.push('## Open now', '');
  if (open.length === 0) out.push('_No open postings match your filters._', '');
  const bySource = new Map();
  for (const r of open) {
    if (!bySource.has(r.source)) bySource.set(r.source, []);
    bySource.get(r.source).push(r);
  }
  for (const source of [...bySource.keys()].sort((a, b) => a.localeCompare(b))) {
    const list = bySource.get(source).sort((a, b) => a.title.localeCompare(b.title));
    out.push(`### ${mdText(source)} (${list.length})`, '');
    for (const r of list) out.push(`- ${link(r.title, r.url)}${r.location ? ` · ${mdText(r.location)}` : ''} · first seen ${r.first_seen}`);
    out.push('');
  }

  out.push('## Recently closed', '');
  if (closed.length === 0) out.push('_None._');
  else {
    for (const r of closed.sort((a, b) => b.closed_at.localeCompare(a.closed_at) || a.company.localeCompare(b.company))) {
      out.push(`- ${mdText(r.company)}: ~~${mdText(r.title)}~~ · closed ${r.closed_at}`);
    }
  }
  out.push('');

  out.push('## Could not check', '');
  if (failed.length === 0) out.push('_Every company loaded._');
  else {
    out.push('| Company | Provider | Problem |', '| --- | --- | --- |');
    for (const r of failed) out.push(`| ${mdText(r.name)} | ${mdText(r.provider) || '-'} | ${mdText(r.note)} |`);
    out.push('', 'Postings for these companies were left as they were. Nothing was marked closed.');
  }
  out.push('');

  if (partial.length) {
    out.push('## Read in part', '', 'These boards were not read completely, so some postings may be missing and none were marked closed.', '');
    for (const r of partial) out.push(`- ${mdText(r.name)}: ${mdText(r.note) || 'incomplete'}`);
    out.push('');
  }
  return `${out.join('\n')}\n`;
}
