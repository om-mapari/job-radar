import { htmlToText } from '../providers/_html-to-text.mjs';

const wordYears = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];
const number = String.raw`(?:\d{1,2}(?:\.\d+)?|${wordYears.join('|')})`;
const unit = String.raw`(?:years?|yrs?\.?)\b`;
const amount = String.raw`(?<low>${number})(?:\s*\(\d{1,2}\))?(?:\s*${unit}(?=\s*(?:-|to\b)))?(?:\s*(?:-|to\b|and\b)\s*(?<high>${number}))?\s*(?:\+|plus\b)?`;
const inYears = new RegExp(String.raw`(?<![\w./])${amount}\s*${unit}`, 'gi');
const label = new RegExp(String.raw`^(?:years? of experience|(?:overall |total |work |professional )?experience(?: (?:required|range))?|exp\.?)\s*[:=-]\s*${amount}(?![\w.])`, 'i');

const requiredHeading = /\b(?:minimum|basic|required|essential|mandatory) (?:qualifications|requirements|skills)\s*[:)]|^(?:qualifications|requirements|what (?:you(?:'ll| will) need|we(?:'re| are) looking for))\s*:|^(?:minimum|basic|required|essential|mandatory) (?:qualifications|requirements|skills)$/i;
const optionalHeading = /\b(?:preferred|desired|desirable|bonus|nice[- ]to[- ]have|additional) (?:qualifications|requirements|skills|experience)\s*[:)]|^(?:preferred qualifications|preferred skills|desired qualifications|nice[- ]to[- ]have|bonus points|good to have)$/i;
const neutralHeading = /^(?:about(?: us| the role| the team| the company)?|responsibilities|what you(?:'ll| will) do|benefits|why join us)\b[^.]{0,25}:?$|^\s*(?:job )?(?:responsibilities|benefits|about us)\s*:/i;
const optional = /\b(?:preferred|optional|nice[- ]to[- ]have|good[- ]to[- ]have|bonus|desirable|a plus|an advantage|ideally)\b/i;
const companySubject = /\b(?:we (?:have|are|bring|were|started|began|serve|support|celebrate|deliver|have been)|(?:company|firm|team|organisation|organization) (?:has|brings|was founded))\b/i;
const companyHistory = /\b(?:last|past|next|our)\s*(?:(?:over|more than)\s+)?$|\b(?:founded|anniversary|serving customers|our journey)\b/i;
const noExperienceWithDegree = /\b(?:doctorate|ph\.?d|master(?:'s)?|bachelor(?:'s)?)(?=\b|\.)[^.;]{0,70}\b(?:with no (?:prior |previous |professional |work )*experience|without (?:any )?(?:prior |previous |professional |work )*experience)\b/i;
const overall = /^(?:\s*[’']?\s*(?:of\s+)?)(?:professional coding|(?:(?:overall|total|relevant|related|prior|professional|commercial|industry|industrial|work|working|in-industry|hands-on|non-internship|software(?: development| engineering)?|application development|product development|development|engineering|technical|it)\s+)*experience)\b/i;
const specialty = /^\s+(?:in|with|using|developing|administering|operating|managing|building|designing|delivering|working)\b/i;
const generalField = /^\s+(?:in|with|working in)\s+(?:(?:a|an|the)\s+)?(?:software(?: (?:development|engineering))?|software or application engineering|(?:similar|related|relevant) (?:roles?|fields?)|(?:relevant )?it(?: industry)?|(?:the )?(?:software|technology|tech) industry|(?:a )?professional (?:setting|environment)|(?:devops|platform engineering|site reliability engineering|systems software|platform and application development)(?=\s*(?:[,.;)]|$)|\s+or\b))\b/i;
const explicitOverall = /\b(?:minimum\s+)?(?:overall|total) experience\s+(?:of|is|must be)\s*$/i;

function postingLines(text) {
  return text.normalize('NFKC')
    .replace(/[–—‑−]/g, '-')
    .replace(/[’‘]/g, "'")
    .replace(/<\/?(?:p|div|li|ul|ol|h[1-6]|section|tr|br)\b[^>]*>|[•●▪]/gi, '\n')
    .split(/\r?\n|(?<=[.!?;])\s+(?=[A-Z])/)
    .flatMap((line) => htmlToText(line).split(/\s*(?=\b(?:minimum|basic|required|preferred|desired) qualifications\s*:)/i))
    .map((line) => line.trim().replace(/^[-*]\s+/, ''))
    .filter(Boolean);
}

const years = (value) => /^\d/.test(value) ? Number(value) : wordYears.indexOf(value.toLowerCase());

function bound(match) {
  const low = years(match.groups.low);
  const high = match.groups.high === undefined ? low : years(match.groups.high);
  return low >= 0 && high >= low && high <= 50 && low <= 30 ? low : null;
}

/** Lowest clearly stated overall requirement. Unknown and skill-only descriptions return null. */
export function minRequiredYears(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const lines = postingLines(text);
  const values = [];
  let section = '';
  for (const line of lines) {
    if (optionalHeading.test(line)) section = 'optional';
    else if (requiredHeading.test(line)) section = 'required';
    else if (neutralHeading.test(line)) section = '';
    if (section === 'optional' || companySubject.test(line)) continue;
    if (noExperienceWithDegree.test(line) && !optional.test(line)) values.push(0);

    const labeled = label.exec(line);
    if (labeled && !optional.test(line)) {
      const rest = line.slice(labeled[0].length).replace(new RegExp(`^\\s*${unit}`, 'i'), '');
      if (!specialty.test(rest) || generalField.test(rest)) values.push(bound(labeled));
    }

    for (const match of line.matchAll(inYears)) {
      const before = line.slice(0, match.index);
      const after = line.slice(match.index + match[0].length);
      const clause = before.split(/[,;]|\s+or\s+(?=(?:a |an )?(?:bachelor|master|ph\.?d|doctorate))/i).at(-1);
      if (/\b(?:up to|less than|at most|maximum(?: of)?|including|at least in|about|around|roughly|approximately|circa|typically|preferably)\s*$/i.test(clause) || companyHistory.test(clause)) continue;
      if (/\b(?:with|in|including|of which|out of which)\s+(?:(?:at least|minimum(?: of)?)\s+)?$/i.test(clause) && /\b(?:years?|yrs?)\b/i.test(clause)) continue;
      if (optional.test(clause)
        || optional.test(after.split(/[,;]|\b(?:including|with at least|or (?:a |an )?(?:bachelor|master|ph\.?d|doctorate))\b/i, 1)[0])
        || /,\s*(?:preferred|optional|desirable)\s*[.!]?\s*$/i.test(after)) continue;
      if (/^\s+(?:ago|old|of history|in business|of service|of growth)\b/i.test(after)) continue;

      const general = overall.exec(after);
      if (general && (!specialty.test(after.slice(general[0].length)) || generalField.test(after.slice(general[0].length)) || /\b(?:overall|total|professional software|software engineering|software development)\b/i.test(general[0]))) {
        values.push(bound(match));
      } else if (explicitOverall.test(clause) || generalField.test(after) || /^\s+(?:of\s+)?(?:overall\s+)?experience\s+(?:is\s+)?required\b/i.test(after)) {
        values.push(bound(match));
      } else if (/^\s*(?:\+|or more)?\s+required\b/i.test(after)
        || (/^\s*(?:[.;,)]|$)/.test(after) && /\b(?:degree|bachelor|master|ph\.?d|doctorate)\b/i.test(clause))
        || (/^\s*(?:experience\s*[:=-]?\s*)?$/i.test(before) && /^\s*(?:\+|or more)?\s*[.!]?\s*$/.test(after) && (match.groups.high !== undefined || section === 'required'))) {
        values.push(bound(match));
      }
    }
  }
  const valid = values.filter((value) => value !== null);
  return valid.length ? Math.min(...valid) : null;
}

export function experienceYears(body, reportedYears = '') {
  const description = minRequiredYears(body);
  const field = reportedYears ? minRequiredYears(`Experience: ${reportedYears}`) : null;
  // When overall figures disagree, only hide at a cutoff supported by both.
  return field === null ? description : description === null ? field : Math.min(description, field);
}

export function meetsExperienceCutoff(row, cutoff) {
  return Number.isInteger(cutoff) && typeof row.min_years === 'string'
    && /^\d+(?:\.\d+)?$/.test(row.min_years) && Number(row.min_years) >= cutoff;
}
