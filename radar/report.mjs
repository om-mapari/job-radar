// Renders the report files from the stored rows and this run's results:
//   data/openings.md   the daily read: what is new, a per-company summary, closed and failed boards
//   data/all-open.md   every open matching posting, grouped by company
//   data/openings.csv  the same postings, one per row (GitHub shows it as a searchable table)
// Every file holds dates but no times, so a run that finds nothing new changes only the date line.
import { daysBetween } from './state.mjs';
import { meetsExperienceCutoff } from './experience.mjs';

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
const dash = (v) => (v ? v : '-');

/**
 * A location short enough for one table cell: the first three places and "+N more".
 * Only " · ", " | " and ";" split places, because "Pune, Maharashtra, India" is one place.
 */
export function shortLocation(value, maxPlaces = 3, maxChars = 80) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const places = text.split(/\s*(?:·|\||;)\s*/).filter(Boolean);
  let out = places.length > maxPlaces ? `${places.slice(0, maxPlaces).join(' · ')} +${places.length - maxPlaces} more` : places.join(' · ');
  if (out.length > maxChars) out = `${out.slice(0, maxChars - 1).trimEnd()}…`;
  return out;
}

/** GitHub's heading anchor: lower case, punctuation dropped, spaces to hyphens. */
export function headingAnchor(text) {
  return String(text).toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').trim().replace(/\s/g, '-');
}

// Newest posted date first; a posting with no date goes after the dated ones.
const byPostedDesc = (a, b) => (b.posted || '').localeCompare(a.posted || '');
const byNewest = (a, b) => b.first_seen.localeCompare(a.first_seen) || byPostedDesc(a, b)
  || a.company.localeCompare(b.company) || a.title.localeCompare(b.title);

/** Rows and counts every renderer needs. */
function viewOf(rows, results, info) {
  const enabled = new Set(info.enabledNames);
  const visible = rows.filter((r) => enabled.has(r.source) && !meetsExperienceCutoff(r, info.experienceCutoff));
  const open = visible.filter((r) => r.status === 'open');
  const closed = visible.filter((r) => r.status === 'closed');
  const fresh = open.filter((r) => r.origin === 'scan' && daysBetween(r.first_seen, info.today) < info.newWindowDays).sort(byNewest);
  const failed = results.filter((r) => r.status !== 'ok');
  const partial = results.filter((r) => r.status === 'ok' && !r.complete);
  return { open, closed, fresh, failed, partial };
}

function tally(list) {
  const m = new Map();
  for (const r of list) m.set(r.source, (m.get(r.source) ?? 0) + 1);
  return m;
}

function readStatus(r) {
  if (r.status !== 'ok') return '**failed**';
  if (!r.complete) return '**partial**';
  return 'complete';
}

/**
 * data/openings.md
 * @param {object[]} rows       stored state rows (after this run)
 * @param {object[]} results    this run's per-entry results
 * @param {{today: string, newWindowDays: number, baseline: boolean, stats: object, enabledNames: string[]}} info
 */
export function renderReport(rows, results, info) {
  const { today, newWindowDays, baseline } = info;
  const { open, closed, fresh, failed, partial } = viewOf(rows, results, info);
  const out = [];
  out.push('# Openings', '');
  out.push(`_Last checked ${today} (UTC). ${count(results.length - failed.length, 'company', 'companies')} checked`
    + `${failed.length ? `, ${failed.length} could not be checked` : ''}`
    + `${partial.length ? `, ${partial.length} read in part` : ''}. `
    + `${baseline ? 'Baseline run: everything currently open was recorded as already seen. ' : ''}`
    + `${count(fresh.length, 'new posting')} in the last ${count(newWindowDays, 'day')}, ${count(open.length, 'posting')} open now._`, '');
  out.push('Every open posting: [all-open.md](all-open.md). Searchable table: [openings.csv](openings.csv).', '');
  if (info.experienceCutoff) out.push(`Reports hide postings with a stated overall minimum of ${info.experienceCutoff} years or more. Postings with an unknown minimum stay visible.`, '');
  out.push('**Posted** is the date the job board gives (`-` when it gives none). **First seen** is the day this scanner first found the posting. '
    + '**Matched on** is the title keyword that let the posting in. '
    + '**Visa** is filled only for postings outside India, from keywords in the job description: `visa`, `relocation`, `remote-anywhere`, `remote`, '
    + '`no-sponsorship`, `local-auth-required`, `no-mention`, or `unknown` when the board gives no description. It is a hint, so read the posting.', '');

  out.push(`## New in the last ${count(newWindowDays, 'day')}`, '');
  if (fresh.length === 0) out.push(baseline ? '_Nothing yet. New postings will appear here from the next run._' : '_Nothing new._');
  else {
    out.push('| First seen | Posted | Company | Role | Location | Matched on | Visa |', '| --- | --- | --- | --- | --- | --- | --- |');
    for (const r of fresh) {
      out.push(`| ${r.first_seen} | ${dash(r.posted)} | ${mdText(r.company)} | ${link(r.title, r.url)} | ${dash(mdText(shortLocation(r.location)))} | ${dash(mdText(r.matched_on))} | ${dash(mdText(r.visa))} |`);
    }
  }
  out.push('');

  out.push('## Companies', '');
  out.push(`**On board** is every posting the board listed. **Matching** is how many passed your ${info.experienceCutoff ? 'title, location, and experience' : 'title and location'} filters and are open now.`, '');
  if (results.length === 0) out.push('_No companies were checked._');
  else {
    const openBy = tally(open);
    const newBy = tally(fresh);
    out.push('| Company | Board | On board | Matching | New | Read |', '| --- | --- | ---: | ---: | ---: | --- |');
    for (const r of [...results].sort((a, b) => a.name.localeCompare(b.name))) {
      const ok = r.status === 'ok';
      out.push(`| ${mdText(r.name)} | ${dash(mdText(r.provider))} | ${ok ? r.fetched : '-'} | ${openBy.get(r.name) ?? 0} | ${newBy.get(r.name) ?? 0} | ${readStatus(r)} |`);
    }
  }
  out.push('');

  out.push('## Recently closed', '');
  if (closed.length === 0) out.push('_None._');
  else {
    out.push('| Closed | Company | Role | First seen |', '| --- | --- | --- | --- |');
    for (const r of closed.sort((a, b) => b.closed_at.localeCompare(a.closed_at) || a.company.localeCompare(b.company) || a.title.localeCompare(b.title))) {
      out.push(`| ${r.closed_at} | ${mdText(r.company)} | ${mdText(r.title)} | ${r.first_seen} |`);
    }
  }
  out.push('');

  out.push('## Could not check', '');
  if (failed.length === 0) out.push('_Every company loaded._');
  else {
    out.push('| Company | Board | Problem |', '| --- | --- | --- |');
    for (const r of failed) out.push(`| ${mdText(r.name)} | ${dash(mdText(r.provider))} | ${mdText(r.note)} |`);
    out.push('', 'Postings for these companies were left as they were. Nothing was marked closed.');
  }
  out.push('');

  if (partial.length) {
    out.push('## Read in part', '', 'These boards were not read completely, so some postings may be missing and none were marked closed.', '');
    out.push('| Company | Board | Why |', '| --- | --- | --- |');
    for (const r of partial) out.push(`| ${mdText(r.name)} | ${dash(mdText(r.provider))} | ${mdText(r.note) || 'incomplete'} |`);
    out.push('');
  }
  return `${out.join('\n')}\n`;
}

/** data/all-open.md: every open posting, grouped by company, newest posted first. */
export function renderAllOpen(rows, results, info) {
  const { today } = info;
  const { open } = viewOf(rows, results, info);
  const out = ['# All open postings', ''];
  out.push(`_Last checked ${today} (UTC). ${count(open.length, 'posting')} open at ${count(new Set(open.map((r) => r.source)).size, 'company', 'companies')}. `
    + 'New postings and the per-company summary are in [openings.md](openings.md)._', '');
  if (open.length === 0) {
    out.push('_No open postings match your filters._', '');
    return `${out.join('\n')}\n`;
  }
  const bySource = new Map();
  for (const r of open) {
    if (!bySource.has(r.source)) bySource.set(r.source, []);
    bySource.get(r.source).push(r);
  }
  const sources = [...bySource.keys()].sort((a, b) => a.localeCompare(b));
  // A one-line index, so a long file is still quick to jump around in.
  out.push(sources.map((s) => {
    const heading = `${s} (${bySource.get(s).length})`;
    return `[${mdText(heading)}](#${headingAnchor(heading)})`;
  }).join(' · '), '');
  for (const source of sources) {
    const list = bySource.get(source).sort((a, b) => byPostedDesc(a, b) || a.title.localeCompare(b.title));
    out.push(`## ${mdText(source)} (${list.length})`, '');
    out.push('| Posted | Role | Location | First seen | Matched on | Visa |', '| --- | --- | --- | --- | --- | --- |');
    for (const r of list) {
      out.push(`| ${dash(r.posted)} | ${link(r.title, r.url)} | ${dash(mdText(shortLocation(r.location)))} | ${r.first_seen} | ${dash(mdText(r.matched_on))} | ${dash(mdText(r.visa))} |`);
    }
    out.push('');
  }
  return `${out.join('\n')}\n`;
}

/**
 * One CSV cell. Quotes when needed, and defuses a leading = + - @ (or tab/CR) so a spreadsheet
 * never runs a posting title as a formula: the text comes from outside and is not trusted.
 */
export function csvCell(value) {
  let s = String(value ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const CSV_COLUMNS = ['first_seen', 'posted', 'company', 'title', 'location', 'matched_on', 'visa', 'new', 'url'];

/** data/openings.csv: every open posting, newest first seen first. */
export function renderCsv(rows, results, info) {
  const { open, fresh } = viewOf(rows, results, info);
  const freshIds = new Set(fresh.map((r) => `${r.source}\u0000${r.key}`));
  const showYears = Boolean(info.experienceCutoff);
  const lines = [[...CSV_COLUMNS, ...(showYears ? ['min_years'] : [])].join(',')];
  for (const r of [...open].sort(byNewest)) {
    const isNew = freshIds.has(`${r.source}\u0000${r.key}`) ? 'yes' : '';
    const cells = [r.first_seen, r.posted, r.company, r.title, r.location, r.matched_on, r.visa, isNew, mdUrl(r.url) ? r.url : ''];
    if (showYears) cells.push(/^\d+(?:\.\d+)?$/.test(r.min_years) ? r.min_years : '');
    lines.push(cells.map(csvCell).join(','));
  }
  return `${lines.join('\n')}\n`;
}
