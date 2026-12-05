// Data-driven UI cases: every case of cases.json with `ui` steps is played on screen, each action
// captioned and marked, each expectation checked, and no console errors or HTTP >= 400 at the end.
// Format: references/recording.md, "UIs".
import fs from 'node:fs';
import path from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { test, expect, ensureSignedIn, watchAppErrors, uniqueMarker, onScreen } from '../fixtures';

interface Target { role?: string; name?: string; exact?: boolean; text?: string; label?: string; placeholder?: string; testId?: string; css?: string; nth?: number }
interface Step {
  click?: Target; fill?: Target; value?: string; press?: string; goto?: string; clickOutside?: boolean; wait?: number;
  visible?: Target; hidden?: Target; url?: string; label?: string; title?: string;
}
interface UiCase { id: string; title: string; parallel?: boolean; ui?: { start: string; steps: Step[] } }

const dir = process.env.TEST_PR_DIR!;
const read = (f: string, fallback: any) => (fs.existsSync(path.join(dir, f)) ? JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) : fallback);
const ui = read('run.json', {}).ui as { url: string; signedIn?: Target; ignoreErrors?: string[] } | undefined;
const cases: UiCase[] = ui?.url ? (read('cases.json', { cases: [] }).cases as UiCase[]).filter((c) => c.ui) : [];
const base = (ui?.url ?? '').replace(/\/$/, '');

function locate(page: Page, t: Target): Locator {
  let l: Locator;
  if (t.role) l = page.getByRole(t.role as Parameters<Page['getByRole']>[0], t.name ? { name: t.name, exact: t.exact } : {});
  else if (t.text) l = page.getByText(t.text, { exact: t.exact });
  else if (t.label) l = page.getByLabel(t.label, { exact: t.exact });
  else if (t.placeholder) l = page.getByPlaceholder(t.placeholder, { exact: t.exact });
  else if (t.testId) l = page.getByTestId(t.testId);
  else if (t.css) l = page.locator(t.css);
  else throw new Error(`empty target ${JSON.stringify(t)}`);
  return t.nth !== undefined ? l.nth(t.nth) : l.first();
}
const describeTarget = (t: Target) => t.name ?? t.text ?? t.label ?? t.placeholder ?? t.testId ?? t.css ?? t.role ?? '';

for (const c of cases) {
  test(`#${c.id} ${c.title}`, { tag: c.parallel ? '@parallel' : '@serial' }, async ({ page, evidence }) => {
    const marker = uniqueMarker();
    const signedIn = ui!.signedIn ? (p: Page) => locate(p, ui!.signedIn!) : (p: Page) => p.locator('body');
    await evidence.step(`Open ${c.ui!.start}`, () => ensureSignedIn(page, `${base}${c.ui!.start}`, signedIn));
    const watch = watchAppErrors(page, (ui!.ignoreErrors ?? []).map((r) => new RegExp(r)));

    for (const s of c.ui!.steps) {
      if (s.click) {
        const target = locate(page, s.click);
        await evidence.step(s.label ?? `Click "${describeTarget(s.click)}"`, () => target.click(), { mark: { target, label: s.label ?? describeTarget(s.click) } });
      } else if (s.fill) {
        const target = locate(page, s.fill);
        const value = (s.value ?? '').replace(/\{\{marker\}\}/g, marker);
        await evidence.step(s.label ?? `Fill "${describeTarget(s.fill)}"`, () => target.fill(value), { mark: { target, label: s.label ?? describeTarget(s.fill) } });
      } else if (s.press) {
        await evidence.step(s.label ?? `Press ${s.press}`, () => page.keyboard.press(s.press!));
      } else if (s.goto) {
        await evidence.step(s.label ?? `Go to ${s.goto}`, async () => { await page.goto(s.goto!.startsWith('http') ? s.goto! : `${base}${s.goto}`); });
      } else if (s.clickOutside) {
        // A point near the left edge, half-way down: outside any panel that opens from the right.
        await evidence.step(s.label ?? 'Click outside', () => page.mouse.click(40, Math.round((page.viewportSize()?.height ?? 900) / 2)));
      } else if (s.wait) {
        await page.waitForTimeout(s.wait);
      } else if (s.visible) {
        const target = locate(page, s.visible);
        await evidence.check(s.title ?? `"${describeTarget(s.visible)}" is shown`, 'screen', async () => {
          await expect.poll(() => onScreen(target), { timeout: 30_000 }).toBe(true);
        }, { mark: { target, label: s.label ?? describeTarget(s.visible) } });
      } else if (s.hidden) {
        const target = locate(page, s.hidden);
        await evidence.check(s.title ?? `"${describeTarget(s.hidden)}" is not shown`, 'screen', async () => {
          await expect.poll(() => onScreen(target), { timeout: 30_000 }).toBe(false);
        });
      } else if (s.url) {
        await evidence.check(s.title ?? `URL matches ${s.url}`, 'screen', async () => {
          await expect(page).toHaveURL(new RegExp(s.url!));
          return page.url();
        });
      }
    }
    await evidence.check('No console errors or HTTP ≥ 400', 'screen', async () => expect(watch.errors).toEqual([]));
  });
}
