// Remembers every posting seen, in data/seen.tsv, and decides what is new or closed.
import { existsSync, readFileSync } from 'node:fs';
import { writeFileAtomic } from './fsutil.mjs';

export const COLUMNS = ['key', 'source', 'company', 'title', 'url', 'location', 'first_seen', 'last_seen', 'status', 'missed', 'miss_date', 'closed_at', 'origin', 'posted', 'matched_on', 'visa', 'min_years'];

const clean = (v) => String(v ?? '').replace(/[\t\r\n\u0000-\u001f]+/g, ' ').trim();

export function loadState(file) {
  if (!existsSync(file)) return null;
  return parseState(readFileSync(file, 'utf8'));
}

export function parseState(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n').filter((l) => l.trim() !== '');
  if (lines.length === 0) return [];
  const header = lines[0].split('\t');
  const idx = Object.fromEntries(COLUMNS.map((c) => [c, header.indexOf(c)]));
  if (idx.key < 0 || idx.source < 0) throw new Error('seen.tsv has an unexpected header');
  return lines.slice(1).map((line) => {
    const cells = line.split('\t');
    return Object.fromEntries(COLUMNS.map((c) => [c, idx[c] >= 0 ? cells[idx[c]] ?? '' : '']));
  });
}

export function serializeState(rows) {
  const sorted = [...rows].sort((a, b) => a.source.localeCompare(b.source) || a.key.localeCompare(b.key));
  return `${[COLUMNS.join('\t'), ...sorted.map((r) => COLUMNS.map((c) => clean(r[c])).join('\t'))].join('\n')}\n`;
}

export function saveState(file, rows) {
  writeFileAtomic(file, serializeState(rows));
}

/** Whole days from ISO date a to ISO date b (YYYY-MM-DD). */
export function daysBetween(a, b) {
  const t = (d) => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)));
  return Math.round((t(b) - t(a)) / 86_400_000);
}

const idOf = (source, key) => `${source}\u0000${key}`;

/**
 * Fold one run's results into the stored rows.
 *
 * - A posting seen for the first time is new, unless this is a baseline run.
 * - A closed posting that comes back counts as new again.
 * - A posting is closed only after it is missing from `closeAfterMisses` separate
 *   days, and only when the board was read completely.
 * - A company that failed to load leaves its rows untouched.
 *
 * @returns {{rows: object[], stats: {added: number, reopened: number, closed: number, pruned: number}}}
 */
export function applyRun(rows, results, { today, baseline = false, closeAfterMisses = 2, keepClosedDays = 7 }) {
  const byId = new Map(rows.map((r) => [idOf(r.source, r.key), { ...r }]));
  const stats = { added: 0, reopened: 0, closed: 0, pruned: 0 };
  const origin = baseline ? 'baseline' : 'scan';

  for (const res of results) {
    if (res.status !== 'ok') continue;
    const seenIds = new Set();
    for (const job of res.jobs) {
      const id = idOf(res.name, job.key);
      seenIds.add(id);
      const prev = byId.get(id);
      const fields = {
        company: job.company, title: job.title, url: job.url, location: job.location,
        // Keep a known posted date when a later read of the same posting has none.
        posted: job.posted || prev?.posted || '',
        matched_on: job.matchedOn ?? prev?.matched_on ?? '',
        visa: job.visa ?? prev?.visa ?? '',
        min_years: String(job.minYears ?? (prev?.status === 'open' ? prev.min_years : '') ?? ''),
      };
      if (!prev) {
        byId.set(id, {
          key: job.key, source: res.name, ...fields,
          first_seen: today, last_seen: today, status: 'open', missed: '0', miss_date: '', closed_at: '', origin,
        });
        if (!baseline) stats.added++;
      } else {
        const wasClosed = prev.status === 'closed';
        Object.assign(prev, fields, { last_seen: today, status: 'open', missed: '0', miss_date: '', closed_at: '' });
        if (wasClosed) {
          prev.first_seen = today;
          prev.origin = origin;
          if (!baseline) stats.reopened++;
        }
      }
    }
    if (!res.complete) continue;
    for (const row of byId.values()) {
      if (row.source !== res.name || row.status !== 'open' || seenIds.has(idOf(row.source, row.key))) continue;
      if (row.miss_date === today) continue; // one miss per day, so two runs in a day do not close a posting
      row.missed = String(Number(row.missed || 0) + 1);
      row.miss_date = today;
      if (Number(row.missed) >= closeAfterMisses) {
        row.status = 'closed';
        row.closed_at = today;
        stats.closed++;
      }
    }
  }

  for (const [id, row] of byId) {
    if (row.status === 'closed' && row.closed_at && daysBetween(row.closed_at, today) > keepClosedDays) {
      byId.delete(id);
      stats.pruned++;
    }
  }
  return { rows: [...byId.values()], stats };
}
