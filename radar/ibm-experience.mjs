import { setTimeout as delay } from 'node:timers/promises';
import { minRequiredYears } from './experience.mjs';

const ibmOrigin = 'https://careers.ibm.com';
const detailPath = '/en_US/careers/JobDetail';
const fieldSelector = '.article--details .article__content__view__field__value';
export const ibmPageChecked = '-page';

async function readExperience(page, jobId) {
  const url = new URL(detailPath, ibmOrigin);
  url.searchParams.set('jobId', jobId);
  const widget = page.waitForResponse((response) => {
    const source = new URL(response.url());
    return source.origin === ibmOrigin && source.pathname === detailPath + 'Widget'
      && source.searchParams.get('jobId') === jobId;
  }, { timeout: 12000 });
  const [response] = await Promise.all([widget, page.goto(url.href, { waitUntil: 'commit', timeout: 12000 })]);
  if (!response.ok()) {
    const error = new Error('IBM detail widget returned HTTP ' + response.status());
    error.status = response.status();
    throw error;
  }

  const fields = page.locator(fieldSelector);
  // This section is inserted with the widget. The job shell loads before it.
  await page.getByText('Required technical and professional expertise', { exact: true })
    .waitFor({ state: 'attached', timeout: 3000 });
  const values = await fields.filter({ hasText: /^\s*Years of Experience\s*:/i }).allTextContents();
  return values.length ? minRequiredYears(values.join('\n')) : null;
}

export async function enrichIbmExperience(pending, signal) {
  if (signal.aborted || !pending.length) return 0;
  let browser;
  const stop = () => { void browser?.close().catch(() => {}); };
  try {
    const { chromium } = await import('playwright');
    browser = await chromium.launch({ timeout: 10000 });
    if (signal.aborted) return 0;
    signal.addEventListener('abort', stop, { once: true });
    const page = await browser.newPage();
    let failed = 0;
    for (const [index, { row }] of pending.entries()) {
      if (signal.aborted) break;
      const url = new URL(row.url);
      const jobId = url.searchParams.get('jobId');
      if (url.origin !== ibmOrigin || !/\/careers\/JobDetail$/i.test(url.pathname) || !/^\d+$/.test(jobId ?? '')) continue;
      if (index > 0) await delay(235, undefined, { signal });
      try {
        const years = await readExperience(page, jobId);
        if (!signal.aborted) row.minYears = years ?? ibmPageChecked;
      } catch (error) {
        if (signal.aborted) break;
        failed++;
        if ([401, 403, 429].includes(error?.status)) return failed + pending.length - index - 1;
      }
    }
    return failed;
  } catch (error) {
    if (signal.aborted) throw error;
    return pending.length;
  } finally {
    signal.removeEventListener('abort', stop);
    await browser?.close().catch(() => {});
  }
}
