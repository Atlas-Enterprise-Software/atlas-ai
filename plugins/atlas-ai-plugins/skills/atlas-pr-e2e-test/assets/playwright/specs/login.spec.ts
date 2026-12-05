// The only window a run opens: the user signs in to the UI once, and the persistent profile keeps
// the session for every headless run after it.
//   TEST_PR_UI_URL=https://<app> npx playwright test --project=login
import fs from 'node:fs';
import path from 'node:path';
import { test, caption, authDir } from '../fixtures';

const UI_URL = process.env.TEST_PR_UI_URL;
const SIGN_IN_TIMEOUT_MS = 5 * 60_000;

test('sign in', async ({ page }) => {
  test.skip(!UI_URL, 'TEST_PR_UI_URL is not set');
  const host = new URL(UI_URL!).host;
  await page.goto(UI_URL!);
  // Signed in when the app's own page is back, after any trip to the identity provider.
  const backHome = async () => new URL(page.url()).host === host && !/signin-oidc|login|auth/i.test(new URL(page.url()).pathname);
  if (!(await backHome())) await caption(page, 'Sign in in this window — it closes by itself when you are in');
  await page.waitForURL((u) => u.host === host && !/signin-oidc|login|auth/i.test(u.pathname), { timeout: SIGN_IN_TIMEOUT_MS });
  await page.waitForLoadState('networkidle').catch(() => undefined);
  // Keep every cookie of the session, session cookies included, for the headless runs after this.
  fs.mkdirSync(authDir, { recursive: true });
  await page.context().storageState({ path: path.join(authDir, `${host.replace(/[^\w.-]/g, '_')}.json`) });
});
