// Visa and relocation hints for postings outside India. This file is ours: the sync never touches it.
// Plain keyword rules over the posting's description. No AI, no network.
//
// visaTag(job) returns '' for a posting in India or with no location, and otherwise a comma list of:
//   no-sponsorship        the text says it does not sponsor visas
//   local-auth-required   the text asks for the right to work in a named country, a citizenship or a clearance
//   visa                  the text offers visa or work-permit sponsorship
//   relocation            the text offers relocation help
//   remote-anywhere       the text says work from anywhere, or remote in India / APAC
//   remote                the text says fully remote (usually still limited to one country)
//   no-mention            a description was read and none of the above was found
//   unknown               the provider gave no description, so nothing could be checked

const INDIA = /\b(?:india|bengaluru|bangalore|pune|mumbai|hyderabad|chennai|delhi|gurugram|gurgaon|noida|kolkata|ahmedabad|thane|kochi|jaipur|indore|coimbatore|trivandrum|thiruvananthapuram)\b/;

const fold = (v) => String(v ?? '')
  .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[\u2018\u2019]/g, "'").replace(/[\u2010-\u2015]/g, '-')
  .toLowerCase().replace(/\s+/g, ' ');

// A gap inside one sentence: no full stop, semicolon, comma or colon.
const GAP = (n) => `[^.;,:!?]{0,${n}}`;

const NEGATIVE_SPONSOR = [
  new RegExp(`\\b(?:no|not|n't|never|cannot|unable|without)\\b${GAP(45)}\\bsponsor(?:ship|ed|ing|s)?\\b`),
  new RegExp(`\\bsponsorship\\b${GAP(30)}\\b(?:not|n't|unavailable)\\b`),
  new RegExp(`\\b(?:not|n't|no)\\b${GAP(30)}\\b(?:visa|work permit|immigration)\\s+(?:support|assistance|transfer)`),
];

const LOCAL_AUTH = [
  new RegExp(`\\b(?:authori[sz]ed|eligible|legally entitled|permitted|right) to work (?:in|for)\\b${GAP(40)}\\b(?:us|u\\.s\\.|usa|united states|uk|united kingdom|canada|germany|france|netherlands|ireland|australia|singapore|eu|european union|japan|uae)\\b`),
  new RegExp(`\\bmust (?:currently )?(?:reside|live|be located|be based|be a resident)\\b${GAP(25)}\\b(?:in|within)\\b`),
  // Not bare "citizenship": equal-opportunity boilerplate lists it as a protected trait.
  /\b(?:u\.?s\.? citizens?(?: only|ship (?:is )?required)|citizenship (?:is )?required|must be a (?:u\.?s\.? |us )?citizen|active (?:secret|top secret|ts) clearance|security clearance (?:is )?required|ts\/sci)\b/,
];

const VISA = [
  /\bvisa (?:sponsorship|support|assistance|transfer|services?|relocation)\b/,
  new RegExp(`\\bsponsor(?:s|ing|ship)?\\b${GAP(25)}\\b(?:visa|work permit|work authori[sz]ation|h-?1b|immigration|employment authori[sz]ation)\\b`),
  /\b(?:we|will|can|could|able to|happy to|willing to|may|also)\s+(?:also\s+)?sponsor\b/,
  /\bsponsorship\b[^.;,:!?]{0,20}\b(?:available|offered|provided|possible)\b/,
  /\b(?:offer|offers|provide|provides|including|include|includes)\s+(?:visa\s+)?sponsorship\b/,
  /\bimmigration (?:support|assistance|services?|sponsorship|help)\b/,
  /\bwork permit (?:support|assistance|sponsorship)\b/,
  /\bh-?1b (?:sponsorship|visa|transfer|petition)\b/,
  /\b(?:eu )?blue card\b/,
  /\bskilled worker visa\b/,
];

const RELOCATION = [
  /\brelocation (?:assistance|support|package|bonus|allowance|benefits?|stipend|budget|services?|help|is (?:available|offered|provided))\b/,
  /\b(?:offer|offers|provide|provides|include|includes|including|eligible for|covers?|supports?)\s+(?:\w+\s+){0,2}relocation\b/,
  /\bassist(?:ance)? with (?:your )?relocation\b/,
];

const REMOTE_ANYWHERE = [
  /\bwork from anywhere\b/,
  /\bwork(?:ing)? remotely from anywhere\b/,
  new RegExp(`\\bremote\\b${GAP(15)}\\banywhere\\b`),
  /\banywhere in the world\b/,
  /\blocation[- ]independent\b/,
  new RegExp(`\\bremote\\b${GAP(20)}\\b(?:india|apac|asia)\\b`),
  /\bopen to (?:candidates|applicants|talent) (?:globally|from anywhere|worldwide|in india)\b/,
];

const REMOTE = [/\bfully[- ]remote\b/, /\b100% remote\b/, /\bremote[- ]first\b/];

const anyOf = (list, text) => list.some((re) => re.test(text));

/** True when the posting has a location and none of it is in India. */
export function isAbroad(job) {
  const parts = [job?.location, ...(Array.isArray(job?.locations) ? job.locations : [])];
  const text = fold(parts.filter((p) => typeof p === 'string' && p.trim()).join(' | '));
  if (!text.trim()) return false;
  return !INDIA.test(text);
}

/** Hint tags for one description. Exported for tests. */
export function describeVisa(description) {
  if (typeof description !== 'string' || !description.trim()) return 'unknown';
  let text = fold(description);
  const tags = [];
  const noSponsor = anyOf(NEGATIVE_SPONSOR, text);
  if (noSponsor) {
    tags.push('no-sponsorship');
    // Drop the negative sentences, or "no visa sponsorship" would also count as an offer.
    for (const re of NEGATIVE_SPONSOR) text = text.replace(new RegExp(re.source, 'g'), ' ');
  }
  if (anyOf(LOCAL_AUTH, text)) tags.push('local-auth-required');
  if (anyOf(VISA, text)) tags.push('visa');
  if (anyOf(RELOCATION, text)) tags.push('relocation');
  if (anyOf(REMOTE_ANYWHERE, text)) tags.push('remote-anywhere');
  else if (anyOf(REMOTE, text)) tags.push('remote');
  return tags.length ? tags.join(', ') : 'no-mention';
}

/** The visa column for one posting: '' for India or no location, tags otherwise. */
export function visaTag(job) {
  return isAbroad(job) ? describeVisa(job?.description) : '';
}
