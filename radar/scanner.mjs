// Fetches every enabled entry through its provider and applies the title filter.
// No AI, no writes: it returns plain results for state.mjs and report.mjs.
import { isCloudflareChallenge, makeHttpCtx } from '../providers/_http.mjs';
import { makeCurlCtx as defaultMakeCurlCtx } from './curl-transport.mjs';
import { buildTitleFilter } from '../title-keywords.mjs';
import { resolveProvider } from '../providers/_registry.mjs';
import { withConnectionScope } from '../providers/_connection-scope.mjs';
import { boardTruncation } from '../lib/board-truncation.mjs';
import { canonicalJobKey, normalizeUrl } from '../url-key.mjs';
import { enabledEntries, entryTitleFilter, resolveSettings } from './config.mjs';
import { buildLocationFilter } from './filters.mjs';
import { visaTag } from './visa.mjs';
import { minRequiredYears } from './experience.mjs';
import { enrichExperience, withIbmExperienceBodies } from './experience-details.mjs';

/**
 * @typedef {object} EntryResult
 * @property {string} name        Entry name from portals.yml.
 * @property {string} provider    Provider id, or '' when none resolved.
 * @property {'ok'|'error'} status
 * @property {{key: string, title: string, url: string, company: string, location: string, posted: string, matchedOn: string, visa: string, postedAt?: number}[]} jobs
 *   Postings that passed the filters. `posted` is the board's date (YYYY-MM-DD) or ''; `matchedOn` lists the positive keywords the title matched.
 * @property {number} fetched     Postings the provider returned before filtering.
 * @property {boolean} complete   True only when the whole board was read, so a missing posting may count as closed.
 * @property {string} note        Why the read is partial, or the failure message.
 * @property {number} ms
 */

const cleanText = (v) => String(v ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();

function absoluteHttpUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    const u = new URL(value.trim());
    return /^https?:$/.test(u.protocol) ? u.href : null;
  } catch {
    return null;
  }
}

/** Run fn with a per-entry deadline. On timeout the scope's signal aborts the provider's requests. */
async function withDeadline(fn, ms) {
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`timed out after ${Math.round(ms / 1000)}s`);
      err.code = 'ENTRY_TIMEOUT';
      controller.abort(err);
      reject(err);
    }, ms);
  });
  try {
    return await Promise.race([withConnectionScope(() => fn(controller.signal), { signal: controller.signal }), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Run worker over items with `limit` lanes. `groupOf(item)` names the provider an
 * item belongs to, and `groupLimits[group]` caps how many of that group run at
 * once. A lane that finds every waiting item blocked sleeps until one finishes,
 * so a capped provider never stops other providers from using the free lanes.
 * Results come back in item order.
 */
export async function runPool(items, limit, worker, { groupOf = () => '', groupLimits = {} } = {}) {
  const out = new Array(items.length);
  const pending = items.map((item, index) => ({ item, index, group: groupOf(item) || '' }));
  const running = new Map();
  const sleepers = [];
  const wakeAll = () => { for (const wake of sleepers.splice(0)) wake(); };
  const canStart = (p) => !p.group || (running.get(p.group) ?? 0) < (groupLimits[p.group] ?? Infinity);
  const lanes = Array.from({ length: Math.min(Math.max(limit, 1), items.length) }, async () => {
    for (; ;) {
      let at = -1;
      for (; ;) {
        if (pending.length === 0) return;
        at = pending.findIndex(canStart);
        if (at !== -1) break;
        await new Promise((resolve) => sleepers.push(resolve));
      }
      const [p] = pending.splice(at, 1);
      running.set(p.group, (running.get(p.group) ?? 0) + 1);
      try {
        out[p.index] = await worker(p.item, p.index);
      } finally {
        running.set(p.group, running.get(p.group) - 1);
        wakeAll();
      }
    }
  });
  await Promise.all(lanes);
  return out;
}

/** The board's posting date as YYYY-MM-DD, or '' when it is missing or implausible. */
export function postedDate(postedAt, now = Date.now()) {
  if (!Number.isFinite(postedAt)) return '';
  // Before 2000 or more than two days ahead is a parsing slip, not a real date.
  if (postedAt < Date.UTC(2000, 0, 1) || postedAt > now + 2 * 86_400_000) return '';
  return new Date(postedAt).toISOString().slice(0, 10);
}
/** For each positive keyword, a matcher of its own, so the report can say which keyword let a title in. */
function keywordMatchers(config, entry) {
  const list = entry?.title_filter?.positive ?? config?.title_filter?.positive;
  if (!Array.isArray(list)) return [];
  return list.filter((k) => typeof k === 'string' && k.trim()).map((k) => ({ keyword: k.trim(), test: buildTitleFilter({ positive: [k] }) }));
}
/**
 * The request context for one entry. `transport: curl` sends every request through curl;
 * `transport: auto` uses the normal transport and retries once through curl after a Cloudflare challenge.
 * A curl failure (including a missing binary) is thrown by the request, so it becomes a normal per-company error.
 */
export function ctxForEntry(entry, makeCtx, makeCurlCtx) {
  if (entry?.transport === 'curl') return makeCurlCtx({ base: makeCtx });
  const ctx = makeCtx();
  if (entry?.transport !== 'auto') return ctx;
  let curl;
  const wrap = (name) => async (...args) => {
    try {
      return await ctx[name](...args);
    } catch (err) {
      if (!isCloudflareChallenge(err)) throw err;
      curl ??= makeCurlCtx({ base: makeCtx });
      return curl[name](...args);
    }
  };
  return { ...ctx, fetchJson: wrap('fetchJson'), fetchText: wrap('fetchText'), fetchResponse: wrap('fetchResponse') };
}
/** Scan one entry. Never throws: a failure becomes an `error` result. */
export async function scanEntry(entry, config, providers, { timeoutMs, makeCtx = makeHttpCtx, makeCurlCtx = defaultMakeCurlCtx, experienceCache = new Map() } = {}) {
  const started = Date.now();
  const base = { name: entry.name, provider: '', status: 'error', jobs: [], fetched: 0, complete: false, note: '', ms: 0 };
  const done = (patch) => ({ ...base, ...patch, ms: Date.now() - started });
  try {
    const resolved = resolveProvider(entry, providers);
    if (!resolved) return done({ note: 'no provider recognizes this entry' });
    if ('error' in resolved) return done({ note: resolved.error });
    const { provider } = resolved;
    const filter = entryTitleFilter(config, entry);
    const locationOk = buildLocationFilter(config?.location_filter);
    const keywords = keywordMatchers(config, entry);
    const ctx = { ...ctxForEntry(entry, makeCtx, makeCurlCtx), titleWanted: (title) => filter(title) };
    const ibmBodies = config.experience_filter && provider.id === 'ibm' ? new Map() : null;
    const providerCtx = ibmBodies ? withIbmExperienceBodies(ctx, ibmBodies) : ctx;
    const budget = entry.timeout_seconds ? entry.timeout_seconds * 1000 : timeoutMs ?? resolveSettings(config).company_timeout_seconds * 1000;
    const raw = await withDeadline(() => provider.fetch(entry, providerCtx), budget);
    if (!Array.isArray(raw)) return done({ provider: provider.id, note: 'provider returned something other than a list' });

    const seen = new Set();
    const jobs = [];
    const experiencePending = [];
    let invalid = 0;
    for (const job of raw) {
      const url = absoluteHttpUrl(job?.url);
      const title = cleanText(job?.title);
      if (!url || !title) { invalid++; continue; }
      const key = canonicalJobKey(url) || normalizeUrl(url) || url;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!filter(title)) continue;
      if (!locationOk(job)) continue;
      const row = {
        key, title, url, company: cleanText(job.company) || entry.name, location: cleanText(job.location),
        posted: postedDate(job.postedAt),
        matchedOn: keywords.filter((k) => k.test(title)).map((k) => k.keyword).join(', '),
        visa: visaTag(job),
      };
      if (Number.isFinite(job.postedAt)) row.postedAt = job.postedAt;
      if (config.experience_filter) {
        const cached = experienceCache.get(key);
        const ibmBody = ibmBodies?.get(job.url.trim());
        const years = provider.id === 'oraclecloud' ? null : minRequiredYears(ibmBody ?? job.description);
        if (years !== null) row.minYears = years;
        else if (cached !== undefined && !(ibmBodies && cached === '-')) row.minYears = cached;
        else experiencePending.push({ row, description: job.description });
      }
      jobs.push(row);
    }

    // A partial read must never close postings: a missing row may simply be unread.
    const truncation = boardTruncation(raw);
    const partialRead = truncation && truncation.reason !== 'descriptions-omitted';
    const keywordScoped = Boolean(raw.queryScope);
    let complete = !partialRead && !keywordScoped;
    const notes = [];
    if (partialRead) notes.push(`partial read (${truncation.reason}${Number.isFinite(truncation.fetched) && Number.isFinite(truncation.total) ? `, ${truncation.fetched} of ${truncation.total}` : ''})`);
    if (keywordScoped) notes.push('read through keyword queries only');
    if (invalid) notes.push(`${invalid} posting${invalid === 1 ? '' : 's'} skipped (no title or valid URL)`);
    if (seen.size === 0) { complete = false; notes.push('board returned no postings'); }
    const detailBudget = Math.min(60_000, budget - (Date.now() - started));
    if (experiencePending.length && detailBudget > 0) {
      try {
        const failures = await withDeadline((signal) => enrichExperience(provider.id, experiencePending, ctx, signal, entry), detailBudget);
        if (failures) notes.push(`${failures} experience details unavailable`);
      } catch {
        for (const { row } of experiencePending) {
          if (row.minYears === undefined) row.minYears = '';
        }
        notes.push('experience detail time budget exhausted');
      }
    }
    return done({ provider: provider.id, status: 'ok', jobs, fetched: seen.size, complete, note: notes.join('; ') });
  } catch (err) {
    return done({ note: cleanText(err?.message || err) || 'unknown error' });
  }
}

/**
 * Scan every enabled entry (or the named ones) with bounded concurrency.
 * @param {object} config parsed portals.yml
 * @param {Map<string, object>} providers
 * @param {{only?: string[], onResult?: (r: EntryResult) => void, makeCtx?: Function}} [opts]
 * @returns {Promise<EntryResult[]>}
 */
export async function scanAll(config, providers, { only = [], onResult, makeCtx, experienceCache = new Map() } = {}) {
  const settings = resolveSettings(config);
  const wanted = only.map((n) => n.trim().toLowerCase()).filter(Boolean);
  const entries = enabledEntries(config).filter((e) => wanted.length === 0 || wanted.includes(String(e.name).trim().toLowerCase()));
  // Start the slow boards first. With a fixed number of lanes, a board that
  // starts last runs alone at the end and sets the total time. Results go back
  // in config order so reports do not change.
  const ranked = entries.map((entry, index) => ({ entry, index, weight: expectedWeight(entry) }))
    .sort((a, b) => b.weight - a.weight || a.index - b.index);
  // Some hosts (Workday, Eightfold) start refusing requests when many of their
  // boards are read at the same moment, so settings.provider_limits caps those.
  const groupOf = ({ entry }) => {
    const resolved = resolveProvider(entry, providers);
    return resolved && !('error' in resolved) ? resolved.provider.id : '';
  };
  const ordered = await runPool(ranked, settings.concurrency, async ({ entry }) => {
    const result = await scanEntry(entry, config, providers, {
      timeoutMs: settings.company_timeout_seconds * 1000, makeCtx, experienceCache: experienceCache.get(entry.name),
    });
    onResult?.(result);
    return result;
  }, { groupOf, groupLimits: settings.provider_limits ?? {} });
  const results = new Array(entries.length);
  ranked.forEach(({ index }, k) => { results[index] = ordered[k]; });
  return results;
}

/**
 * A rough guess of how long an entry takes, used only to order the scan.
 * Entries that raise their own timeout or page cap are the slow ones.
 */
export function expectedWeight(entry) {
  const timeout = Number.isFinite(entry?.timeout_seconds) ? entry.timeout_seconds : 0;
  const pages = Number.isFinite(entry?.max_pages) ? entry.max_pages : 0;
  return timeout + pages * 5;
}
