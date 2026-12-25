import { setTimeout as delay } from 'node:timers/promises';
import { flattenJsonLd, isJobPosting } from '../providers/_json-ld.mjs';
import { experienceYears } from './experience.mjs';
import { enrichIbmExperience } from './ibm-experience.mjs';

const asText = (values) => values.filter((value) => typeof value === 'string' && value.trim()).join('\n');
const request = { redirect: 'error', timeoutMs: 5500 };

/** Collect IBM's full descriptions from the same pages the job list already fetches. */
export function withIbmExperienceBodies(ctx, bodies) {
  return {
    ...ctx,
    async fetchJson(url, options) {
      if (url !== 'https://www-api.ibm.com/search/api/v2' || options?.method !== 'POST') {
        return ctx.fetchJson(url, options);
      }
      const query = JSON.parse(options.body);
      if (!Array.isArray(query._source)) return ctx.fetchJson(url, options);
      const result = await ctx.fetchJson(url, {
        ...options,
        body: JSON.stringify({ ...query, _source: [...query._source, 'body'] }),
      });
      const hits = result?.hits?.hits;
      if (!Array.isArray(hits)) return result;
      for (const { _source: source } of hits.filter(Boolean)) {
        if (typeof source?.url !== 'string' || typeof source.body !== 'string') continue;
        const description = source.body.trim();
        // The indexed description ends with these job attributes, then a skills list.
        const footer = [source.field_keyword_05, source.field_keyword_08, source.field_keyword_17,
          source.field_keyword_18, source.field_keyword_19]
          .filter((value) => typeof value === 'string' && value.trim()).map((value) => value.trim()).join(' ');
        const end = source.field_keyword_05 && source.field_keyword_19 ? description.lastIndexOf(' ' + footer) : -1;
        const body = end >= 0 ? description.slice(0, end).trim() : description;
        // IBM sometimes flattens consecutive Experience and Role fields into prose.
        const fields = body.replace(/\b((?:preferred\s+|desired\s+|optional\s+)?Experience:\s*\d[\d\s.+–-]*(?:years?|yrs?)?)\s+(?=Role\s*:)/gi, '\n$1\n');
        if (fields) bodies.set(source.url.trim(), fields);
      }
      return result;
    },
  };
}

function jsonLdBody(page, matches = () => true) {
  for (const match of page.matchAll(/<script\b[^>]*\btype=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    try {
      const posting = flattenJsonLd(JSON.parse(match[1])).find((node) => isJobPosting(node) && matches(node));
      if (posting?.description) return asText([posting.description, posting.qualifications, posting.experienceRequirements]);
    } catch { /* Some unrelated scripts are not valid JSON. */ }
  }
  return '';
}

function elementContents(html, className, element = 'div') {
  let start;
  let depth = 0;
  const tags = new RegExp(`<\\/?${element}\\b(?:[^>"']|"[^"]*"|'[^']*')*>`, 'gi');
  for (const { 0: tag, index } of html.matchAll(tags)) {
    const closing = tag.startsWith('</');
    if (start === undefined) {
      const classes = /\sclass\s*=\s*(["'])(.*?)\1/i.exec(tag)?.[2];
      if (closing || !classes?.split(/\s+/).includes(className)) continue;
      start = index + tag.length;
      depth = 1;
      continue;
    }
    depth += closing ? -1 : 1;
    if (depth === 0) return html.slice(start, index);
  }
  return '';
}

function sameBoard(url, entry) {
  return entry?.careers_url && url.origin === new URL(entry.careers_url).origin;
}

function eightfoldId(url) {
  if (url.pathname === '/careers' || url.pathname === '/careers/') {
    return /^\d+$/.test(url.searchParams.get('pid') ?? '') ? url.searchParams.get('pid') : null;
  }
  return /^\/careers\/job\/(\d+)(?:-[^/]+)?\/?$/.exec(url.pathname)?.[1];
}

async function jibePage(url, ctx, signal) {
  try {
    return await ctx.fetchText(url.href, { ...request, redirect: 'manual', signal });
  } catch (error) {
    if (error?.status < 300 || error?.status >= 400 || !error?.location) throw error;
    const detail = new URL(error.location, url);
    // The short job URL can redirect to a branded route on the same board.
    if (detail.origin !== url.origin || detail.username || detail.password || !detail.pathname.endsWith(url.pathname)) return '';
    return ctx.fetchText(detail.href, { ...request, signal });
  }
}

const readers = {
  async oraclecloud(url, ctx, signal) {
    if (!/(?:^|\.)oraclecloud\.com$/.test(url.hostname)) return null;
    const parts = url.pathname.split('/').filter(Boolean);
    const site = parts[parts.indexOf('sites') + 1];
    const id = parts.at(-1);
    if (!site || !/^[\w-]+$/.test(site) || !/^\d+$/.test(id)) return null;
    const api = new URL('/hcmRestApi/resources/latest/recruitingCEJobRequisitionDetails', url);
    api.search = new URLSearchParams({ expand: 'all', onlyData: 'true', finder: `ById;Id="${id}",siteNumber=${site}` });
    const res = await ctx.fetchJson(api.href, { ...request, signal });
    const item = res?.items?.[0];
    if (!item) return null;
    const body = asText([item.ExternalDescriptionStr, item.ExternalResponsibilitiesStr, item.ExternalQualificationsStr]);
    const years = item.requisitionFlexFields?.find?.((field) => /^years(?: of experience)?$/i.test(field?.Prompt ?? ''))?.Value;
    return body || years ? { body, years } : null;
  },
  async workday(url, ctx, signal) {
    const tenant = /^([\w-]+)\.wd[\w-]*\.myworkdayjobs\.com$/.exec(url.hostname)?.[1]?.replace(/-/g, '_');
    const path = /\/([^/]+)(\/job\/.+)$/i.exec(url.pathname);
    if (!tenant || !path) return null;
    const api = new URL(`/wday/cxs/${tenant}/${path[1]}${path[2]}`, url);
    const res = await ctx.fetchJson(api.href, { ...request, signal });
    const body = res?.jobPostingInfo?.jobDescription;
    return body ? { body } : null;
  },
  async smartrecruiters(url, ctx, signal) {
    if (url.hostname !== 'jobs.smartrecruiters.com') return null;
    const posting = /^\/([\w-]+)\/(\d+)(?:-|\/|$)/.exec(url.pathname);
    if (!posting) return null;
    const res = await ctx.fetchJson(`https://api.smartrecruiters.com/v1/companies/${posting[1]}/postings/${posting[2]}`, { ...request, signal });
    const sections = res?.jobAd?.sections;
    const body = asText([sections?.jobDescription?.text, sections?.qualifications?.text]);
    return body ? { body } : null;
  },
  async phenom(url, ctx, signal) {
    if (url.hostname === 'careers.opentext.com' && /^\/global\/en\/job\//.test(url.pathname)) {
      url.pathname = url.pathname.replace('/global/en/', '/us/en/');
    } else if (!['careers.cisco.com', 'careers.statestreet.com', 'careers.opentext.com'].includes(url.hostname)) return null;
    const body = jsonLdBody(await ctx.fetchText(url.href, { ...request, signal }));
    return body ? { body } : null;
  },
  async amazon(url, ctx, signal) {
    if (url.hostname !== 'www.amazon.jobs') return null;
    const page = await ctx.fetchText(url.href, { ...request, signal });
    const body = [...page.matchAll(/<h[23]\b[^>]*>\s*(Basic qualifications|Preferred qualifications)\s*<\/h[23]>\s*([\s\S]*?)<\/div>/gi)]
      .map((match) => `${match[1]}:\n${match[2]}`).join('\n');
    return body ? { body } : null;
  },
  async apple(url, ctx, signal) {
    const jobNumber = /^\/[\w-]+\/details\/(\d+(?:-\d+)?)(?:\/|$)/.exec(url.pathname)?.[1];
    if (url.hostname !== 'jobs.apple.com' || !jobNumber) return null;
    const page = await ctx.fetchText(url.href, { ...request, signal });
    const hydration = /window\.__staticRouterHydrationData\s*=\s*JSON\.parse\(("(?:\\.|[^"\\])*")\)/.exec(page);
    if (!hydration) return null;
    const data = JSON.parse(JSON.parse(hydration[1]));
    const job = data?.loaderData?.jobDetails?.jobsData;
    if (job?.jobNumber !== jobNumber) return null;
    const minimum = asText([job.minimumQualifications]);
    const preferred = asText([job.preferredQualifications]);
    const body = asText([
      job.jobSummary, job.description, job.responsibilities,
      minimum && 'Minimum qualifications:', minimum,
      preferred && 'Preferred qualifications:', preferred,
    ]);
    return body ? { body } : null;
  },
  async avature(url, ctx, signal) {
    const siemens = url.hostname === 'jobs.siemens.com' && /^\/(?:[\w-]+\/)?externaljobs\/JobDetail\/(?:[^/]+\/)?\d+\/?$/i.test(url.pathname);
    const bloomberg = url.hostname === 'bloomberg.avature.net' && /^\/careers\/JobDetail\/(?:[^/]+\/)?\d+\/?$/i.test(url.pathname);
    if (!siemens && !bloomberg) return null;
    const page = await ctx.fetchText(url.href, { ...request, signal });
    const descriptionField = elementContents(page, 'tf_replaceFieldVideoTokens');
    const body = elementContents(descriptionField, 'article__content__view__field__value');
    return body.replace(/<[^>]*>|&nbsp;|\s/gi, '') ? { body } : null;
  },
  async eightfold(url, ctx, signal, entry) {
    const id = eightfoldId(url);
    if (!sameBoard(url, entry) || !id) return null;
    const detail = new URL(url);
    if (detail.hostname === 'mlp.eightfold.ai') detail.hostname = 'career.mlp.com';
    const page = await ctx.fetchText(detail.href, { ...request, signal });
    const body = jsonLdBody(page, (posting) => {
      const published = URL.parse(posting.url ?? '');
      return published && (published.origin === url.origin || published.origin === detail.origin) && eightfoldId(published) === id;
    });
    return body ? { body } : null;
  },
  async radancy(url, ctx, signal, entry) {
    if (!sameBoard(url, entry) || !/\/job\/[^/]+\/[^/]+\/\d+\/\d+\/?$/.test(url.pathname)) return null;
    const body = jsonLdBody(await ctx.fetchText(url.href, { ...request, signal }));
    return body ? { body } : null;
  },
  async jibeapply(url, ctx, signal, entry) {
    if (!sameBoard(url, entry) || !/^\/jobs\/[^/]+$/.test(url.pathname)) return null;
    const body = jsonLdBody(await jibePage(url, ctx, signal));
    return body ? { body } : null;
  },
  async successfactors(url, ctx, signal) {
    if (url.hostname !== 'careers.nomura.com' || !/^\/Nomura\/job\/[^/]+\/\d+\/?$/.test(url.pathname)) return null;
    const page = await ctx.fetchText(url.href, { ...request, signal });
    const body = elementContents(page, 'jobdescription', 'span');
    return body.trim() ? { body } : null;
  },
  async google(url, ctx, signal) {
    if (url.hostname !== 'www.google.com' || !/^\/about\/careers\/applications\/jobs\/results\/\d+(?:-[^/]+)?\/?$/.test(url.pathname)) return null;
    const page = await ctx.fetchText(url.href, { ...request, signal });
    const body = /(<h3\b[^>]*>\s*Minimum qualifications\s*:\s*<\/h3\s*>[\s\S]*?)<h3\b[^>]*>\s*About the job\s*<\/h3\s*>/i.exec(page)?.[1];
    return body ? { body } : null;
  },
  async rippling(url, ctx, signal) {
    const id = /^\/[^/]+\/jobs\/([\da-f-]{36})\/?$/i.exec(url.pathname)?.[1];
    if (url.hostname !== 'ats.rippling.com' || !id) return null;
    const page = await ctx.fetchText(url.href, { ...request, signal });
    const hydration = /<script\b[^>]*\bid=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script\s*>/i.exec(page);
    if (!hydration) return null;
    const job = JSON.parse(hydration[1])?.props?.pageProps?.apiData?.jobPost;
    const body = job?.uuid === id ? job.description?.role : null;
    return typeof body === 'string' && body.trim() ? { body } : null;
  },
  async atlassian(url, ctx, signal) {
    if (!/^(?:globalcareers|careers-[a-z]+)-atlassian\.icims\.com$/.test(url.hostname)
      || !/^\/jobs\/\d+\/[^/]+\/job\/?$/.test(url.pathname)) return null;
    url.searchParams.set('in_iframe', '1');
    const body = jsonLdBody(await ctx.fetchText(url.href, { ...request, signal }));
    return body ? { body } : null;
  },
  async goldman(url, ctx, signal) {
    if (url.hostname !== 'higher.gs.com' || !/^\/roles\/\d+\/?$/.test(url.pathname)) return null;
    const page = await ctx.fetchText(url.href, { ...request, signal });
    const body = elementContents(page, 'job-description');
    return body.trim() ? { body } : null;
  },
};

/** Work sequentially against each board. A failure leaves the job eligible for a later retry. */
export async function enrichExperience(provider, pending, ctx, signal, entry) {
  if (provider === 'ibm') return (ctx.enrichIbmExperience ?? enrichIbmExperience)(pending, signal);
  const reader = Object.hasOwn(readers, provider) ? readers[provider] : null;
  if (!reader) return 0;
  let failed = 0;
  for (const [index, { row, description }] of pending.entries()) {
    if (index > 0) await delay(235, undefined, { signal });
    try {
      const url = new URL(row.url);
      if (url.protocol !== 'https:' || url.username || url.password || url.port) continue;
      const details = await reader(url, ctx, signal, entry);
      if (signal.aborted) break;
      if (!details) { failed++; continue; }
      row.minYears = experienceYears(details.body || description, details.years) ?? '-';
    } catch (err) {
      if (signal.aborted) break;
      failed++;
      if ([401, 403, 429].includes(err?.status)) break;
    }
  }
  return failed;
}
