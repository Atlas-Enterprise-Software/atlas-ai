// One headless pass over the screens a run needs: for each path of TEST_PR_EXPLORE (relative to
// TEST_PR_UI_URL, no leading "/"), what a case can use on it. Usage: references/recording.md, section 2.
import { test } from '../fixtures';
import type { Page } from '@playwright/test';

const UI = (process.env.TEST_PR_UI_URL ?? '').replace(/\/$/, '');
// "C:/Program Files/Git/orders" is what Git Bash makes of "/orders": keep only the part after Git/.
const unMsys = (p: string) => p.replace(/^[A-Za-z]:[\/].*?[\/]Git[\/]/i, '/');
const PATHS = (process.env.TEST_PR_EXPLORE ?? '/').split(',').map((p) => unMsys(p.trim())).filter(Boolean);
const urlOf = (p: string) => (p.startsWith('http') ? p : `${UI}/${p.replace(/^\/+/, '')}`);
const WAIT_MS = Number(process.env.TEST_PR_EXPLORE_WAIT ?? 8000);
const CLICK = process.env.TEST_PR_EXPLORE_CLICK;
const MAX = 40;

const MIN_WAIT_MS = 2500;
const readNames = (page: Page, selector: string) => page.locator(selector).evaluateAll((els) => [...new Set(els
  .filter((e) => e.getClientRects().length > 0)
  .map((e) => ((e.getAttribute('aria-label') || (e as HTMLElement).innerText || e.getAttribute('title') || e.getAttribute('placeholder') || '').trim().replace(/\s+/g, ' ').slice(0, 50)))
  .filter(Boolean))]);
/** Reads again once when the page navigated in the middle of the read. */
const names = (page: Page, selector: string) => readNames(page, selector)
  .catch(async () => { await page.waitForTimeout(1000); return readNames(page, selector); });

/**
 * Waits until the page stops changing, at most WAIT_MS: apps that render after load (over a socket,
 * after a loading screen) look stable on their loading screen, so it waits a minimum first and needs
 * three equal readings with at least one visible control.
 */
async function settle(page: Page) {
  const until = Date.now() + WAIT_MS;
  await page.waitForTimeout(MIN_WAIT_MS);
  let last = -1;
  let stable = 0;
  while (Date.now() < until && stable < 3) {
    await page.waitForTimeout(800);
    const size = await page.evaluate(() => {
      const shown = (e: Element) => e.getClientRects().length > 0;
      // A loading indicator on screen means the page is not done, however still it looks.
      const busy = [...document.querySelectorAll('[aria-busy="true"], [role=progressbar], [class*="spinner"], [class*="loading"], [class*="loader"]')].some(shown);
      const controls = [...document.querySelectorAll('button, a[href], input')].filter(shown).length;
      return busy || controls === 0 ? -1 : document.body.innerText.length + controls;
    }).catch(() => -1);
    stable = size === last && size > 0 ? stable + 1 : 0;
    last = size;
  }
}

async function describe(page: Page, label: string) {
  const lines = [
    `── ${label}: ${page.url()}`,
    `buttons:  ${(await names(page, 'button, [role=button]')).slice(0, MAX).join(' | ')}`,
    `links:    ${(await names(page, 'a[href]')).slice(0, MAX).join(' | ')}`,
    `inputs:   ${(await names(page, 'input, textarea, select, [role=combobox], [role=textbox]')).slice(0, MAX).join(' | ')}`,
    `headings: ${(await names(page, 'h1, h2, h3, h4, [role=heading]')).slice(0, MAX).join(' | ')}`,
    `tabs:     ${(await names(page, '[role=tab]')).slice(0, MAX).join(' | ')}`,
    `dialogs:  ${(await names(page, '[role=dialog], .modal.show')).slice(0, 5).join(' | ')}`,
    `text:     ${(await page.locator('body').innerText()).replace(/\s+/g, ' ').slice(0, 1200)}`,
  ];
  console.log(lines.join('\n'));
}

for (const p of PATHS) {
  test(`explore ${p}`, async ({ page }) => {
    test.setTimeout(3 * 60_000);
    await page.goto(urlOf(p));
    await settle(page);
    await describe(page, p);
    if (CLICK) {
      const control = page.getByRole('button', { name: CLICK }).or(page.getByRole('link', { name: CLICK })).first();
      if (await control.count()) {
        await control.click();
        await settle(page);
        await describe(page, `${p} after clicking "${CLICK}"`);
      } else {
        console.log(`── no "${CLICK}" on ${p}`);
      }
    }
  });
}
