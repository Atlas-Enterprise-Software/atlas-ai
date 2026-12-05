// Records a walk through evidence.html: the video for cases with nothing to show on screen
// (an event-driven function tested on its own, an API tested by direct calls).
import { test } from '@playwright/test';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const testPrDir = path.resolve(process.env.TEST_PR_DIR ?? '..');

test('evidence walkthrough', async ({ page }) => {
  await page.goto(pathToFileURL(path.join(testPrDir, 'evidence.html')).href);
  await page.waitForTimeout(1_500);
  const rows = page.locator('[data-evidence-row]');
  const count = await rows.count();
  for (let i = 0; i < count; i++) {
    const row = rows.nth(i);
    await row.scrollIntoViewIfNeeded();
    await row.evaluate((el) => el.classList.add('focus'));
    await page.waitForTimeout(1_200);
    await row.evaluate((el) => el.classList.remove('focus'));
  }
  await page.waitForTimeout(1_000);
});
