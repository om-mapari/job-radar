// Reads and validates portals.yml. This file is ours: the sync never touches it.
import { existsSync, readFileSync } from 'node:fs';
import { loadYaml } from '../lib/yaml-document.mjs';
import { resolveProvider } from '../providers/_registry.mjs';
import { buildTitleFilter } from '../title-keywords.mjs';

export const DEFAULT_SETTINGS = {
  concurrency: 6,
  company_timeout_seconds: 120,
  close_after_missed_runs: 2,
  keep_closed_days: 7,
  new_window_days: 7,
  provider_limits: {},
};

const SETTING_RANGES = {
  concurrency: [1, 20],
  company_timeout_seconds: [10, 900],
  close_after_missed_runs: [1, 10],
  keep_closed_days: [1, 90],
  new_window_days: [1, 60],
};

/** Values accepted for an entry's transport key. Without the key, requests use the normal transport. */
export const TRANSPORTS = ['curl', 'auto'];
const TOP_LEVEL_KEYS = new Set(['title_filter', 'location_filter', 'experience_filter', 'tracked_companies', 'job_boards', 'settings']);

/** Parse portals.yml. Throws a readable error when the file is missing or malformed. */
export function loadConfig(file) {
  if (!existsSync(file)) throw new Error(`Config not found: ${file}`);
  let parsed;
  try {
    parsed = loadYaml(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`${file} is not valid YAML: ${err.message}`);
  }
  if (parsed === null || parsed === undefined) return {};
  if (typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${file} must be a YAML mapping`);
  return parsed;
}

export function resolveSettings(config) {
  return { ...DEFAULT_SETTINGS, ...(config?.settings && typeof config.settings === 'object' ? config.settings : {}) };
}

/** Every entry from tracked_companies and job_boards that is not switched off. */
export function enabledEntries(config) {
  const list = [
    ...(Array.isArray(config?.tracked_companies) ? config.tracked_companies : []),
    ...(Array.isArray(config?.job_boards) ? config.job_boards : []),
  ];
  return list.filter((e) => e && typeof e === 'object' && e.enabled !== false);
}

/** Title matcher for an entry: its own positive list replaces the global one; its negative list is added to the global one. */
export function entryTitleFilter(config, entry) {
  const global = config?.title_filter || {};
  const own = entry?.title_filter || {};
  const list = (v) => (Array.isArray(v) ? v : []);
  return buildTitleFilter({
    positive: own.positive ?? global.positive,
    negative: [...list(global.negative), ...list(own.negative)],
  });
}

const isNonEmptyString = (v) => typeof v === 'string' && v.trim() !== '';

function checkFilterBlock(block, label, errors, { requirePositive }) {
  if (block === undefined) return;
  if (!block || typeof block !== 'object' || Array.isArray(block)) {
    errors.push(`${label} must be a mapping with positive/negative lists`);
    return;
  }
  for (const key of ['positive', 'negative']) {
    const v = block[key];
    if (v === undefined) continue;
    if (!Array.isArray(v) || v.some((x) => !isNonEmptyString(x))) {
      errors.push(`${label}.${key} must be a list of non-empty strings`);
    }
  }
  if (requirePositive && (!Array.isArray(block.positive) || block.positive.length === 0)) {
    errors.push(`${label}.positive is empty: every posting would match. List at least one title keyword`);
  }
}

/**
 * Check portals.yml against the loaded providers.
 * @returns {{errors: string[], warnings: string[], routes: {name: string, provider: string, enabled: boolean}[]}}
 */
export function validateConfig(config, providers) {
  const errors = [];
  const warnings = [];
  const routes = [];

  for (const key of Object.keys(config || {})) {
    if (!TOP_LEVEL_KEYS.has(key)) warnings.push(`unknown top-level key "${key}" is ignored`);
  }

  checkFilterBlock(config?.title_filter, 'title_filter', errors, { requirePositive: true });
  if (config?.title_filter === undefined) errors.push('title_filter is missing: add title_filter.positive with your keywords');

  const experience = config?.experience_filter;
  if (experience !== undefined) {
    if (!experience || typeof experience !== 'object' || Array.isArray(experience)) {
      errors.push('experience_filter must be a mapping');
    } else {
      if (!Number.isSafeInteger(experience.drop_at_or_above) || experience.drop_at_or_above < 1) {
        errors.push('experience_filter.drop_at_or_above must be a positive whole number');
      }
      for (const key of Object.keys(experience)) {
        if (key !== 'drop_at_or_above') warnings.push(`experience_filter.${key} is not recognised and is ignored`);
      }
    }
  }

  const loc = config?.location_filter;
  if (loc !== undefined) {
    if (!loc || typeof loc !== 'object' || Array.isArray(loc)) errors.push('location_filter must be a mapping with allow/block lists');
    else {
      for (const key of Object.keys(loc)) {
        if (key !== 'allow' && key !== 'block') warnings.push(`location_filter.${key} is not recognised and is ignored (use allow and block)`);
      }
      for (const key of ['allow', 'block']) {
        if (loc[key] !== undefined && (!Array.isArray(loc[key]) || loc[key].some((x) => !isNonEmptyString(x)))) {
          errors.push(`location_filter.${key} must be a list of non-empty strings`);
        }
      }
    }
  }

  const settings = config?.settings;
  if (settings !== undefined) {
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) errors.push('settings must be a mapping');
    else {
      for (const [key, value] of Object.entries(settings)) {
        if (key === 'provider_limits') {
          if (!value || typeof value !== 'object' || Array.isArray(value)) errors.push('settings.provider_limits must be a mapping of provider id to a whole number from 1 to 20');
          else {
            for (const [id, n] of Object.entries(value)) {
              if (!Number.isInteger(n) || n < 1 || n > 20) errors.push(`settings.provider_limits.${id} must be a whole number from 1 to 20`);
            }
          }
          continue;
        }
        const range = SETTING_RANGES[key];
        if (!range) { warnings.push(`unknown setting "${key}" is ignored`); continue; }
        if (!Number.isInteger(value) || value < range[0] || value > range[1]) {
          errors.push(`settings.${key} must be a whole number from ${range[0]} to ${range[1]}`);
        }
      }
    }
  }

  const groups = [['tracked_companies', config?.tracked_companies], ['job_boards', config?.job_boards]];
  let total = 0;
  const names = new Map();
  for (const [group, list] of groups) {
    if (list === undefined) continue;
    if (!Array.isArray(list)) { errors.push(`${group} must be a list`); continue; }
    list.forEach((entry, i) => {
      const where = `${group}[${i}]`;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) { errors.push(`${where} must be a mapping`); return; }
      total++;
      if (!isNonEmptyString(entry.name)) { errors.push(`${where} has no name`); return; }
      const label = `${group} "${entry.name}"`;
      const lower = entry.name.trim().toLowerCase();
      if (names.has(lower)) errors.push(`${label} is listed twice (also ${names.get(lower)})`);
      else names.set(lower, group);
      if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean') errors.push(`${label}: enabled must be true or false`);
      if (entry.transport !== undefined && !TRANSPORTS.includes(entry.transport)) {
        errors.push(`${label}: transport must be one of ${TRANSPORTS.join(", ")} (got ${JSON.stringify(entry.transport)})`);
      }
      if (entry.timeout_seconds !== undefined && !(Number.isFinite(entry.timeout_seconds) && entry.timeout_seconds >= 10 && entry.timeout_seconds <= 1800)) {
        errors.push(`${label}: timeout_seconds must be a number from 10 to 1800`);
      }
      for (const key of ['careers_url', 'api']) {
        if (entry[key] === undefined) continue;
        let url = null;
        try { url = new URL(String(entry[key])); } catch { /* reported below */ }
        if (!url || !/^https?:$/.test(url.protocol)) errors.push(`${label}: ${key} is not a valid http(s) URL`);
        else if (url.protocol === 'http:') warnings.push(`${label}: ${key} uses http; most providers require https`);
      }
      checkFilterBlock(entry.title_filter, `${label} title_filter`, errors, { requirePositive: false });
      const enabled = entry.enabled !== false;
      const resolved = resolveProvider(entry, providers);
      if (resolved && 'error' in resolved) {
        errors.push(`${label}: ${resolved.error}`);
        routes.push({ name: entry.name, provider: '(unknown)', enabled });
      } else if (!resolved) {
        const msg = `${label}: no provider recognizes this entry. Set provider: <id> (see \`npm run providers -- --list\`) or fix careers_url`;
        if (enabled) errors.push(msg); // a disabled entry may wait for a provider without nagging
        routes.push({ name: entry.name, provider: '(none)', enabled });
      } else {
        routes.push({ name: entry.name, provider: resolved.provider.id, enabled });
      }
    });
  }
  if (total === 0) errors.push('no companies: add at least one entry under tracked_companies');
  else if (routes.every((r) => !r.enabled)) warnings.push('every company is disabled; a scan will check nothing');

  return { errors, warnings, routes };
}
