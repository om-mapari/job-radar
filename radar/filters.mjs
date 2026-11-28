// Location matching for portals.yml's location_filter. This file is ours: the sync never touches it.
import { foldTitle } from '../title-keywords.mjs';

/** A term of 1-3 letters ("UK", "UAE") must be a whole word; longer terms match as substrings. */
function compileTerm(term) {
  const t = foldTitle(term).trim();
  if (!t) return null;
  if (/^[a-z]{1,3}$/.test(t)) {
    const re = new RegExp(`(?<![a-z0-9])${t}(?![a-z0-9])`);
    return (text) => re.test(text);
  }
  return (text) => text.includes(t);
}

const compileList = (list) => (Array.isArray(list) ? list : []).map(compileTerm).filter(Boolean);

/**
 * Build a (job) => boolean from `location_filter: { allow: [...], block: [...] }`.
 *
 * Rules, in order:
 *   1. A posting with no location text passes: missing data is not a reason to drop it.
 *   2. A location that matches any `allow` term passes.
 *   3. Otherwise a location that matches any `block` term is dropped.
 *   4. Otherwise it passes only when `allow` is empty.
 *
 * Because `allow` wins, "Remote - United States" passes when "Remote" is allowed.
 */
export function buildLocationFilter(block) {
  const allow = compileList(block?.allow);
  const deny = compileList(block?.block);
  if (allow.length === 0 && deny.length === 0) return () => true;
  return (job) => {
    const parts = [job?.location, ...(Array.isArray(job?.locations) ? job.locations : [])];
    const text = foldTitle(parts.filter((p) => typeof p === 'string' && p.trim()).join(' | '));
    if (!text.trim()) return true;
    if (allow.some((m) => m(text))) return true;
    if (deny.some((m) => m(text))) return false;
    return allow.length === 0;
  };
}
