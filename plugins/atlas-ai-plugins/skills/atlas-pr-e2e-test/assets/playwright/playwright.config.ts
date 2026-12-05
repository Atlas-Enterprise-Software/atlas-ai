import { defineConfig } from '@playwright/test';

// One config, four projects. Nothing opens a window on the user's screen except `login`:
//  - login:   headed, only to sign in once; the persistent profile keeps the session
//  - explore: finding the controls (never published)
//  - record:  the clean run whose video, trace and screenshots become the evidence
//  - report:  walks through evidence.html, for cases with nothing to show on screen
// TEST_PR_DIR is the .test-pr folder of the run (results/, evidence.html live there).
// TEST_PR_HEADED=1 shows the browser of explore/record, to watch a run. TEST_PR_WORKERS (default 1)
// runs that many cases at once: pass it only with --grep @parallel (see recording.md).
const testPrDir = process.env.TEST_PR_DIR ?? '..';
const headless = process.env.TEST_PR_HEADED !== '1';
// Playwright empties outputDir at the start of every run. One folder per run keeps the videos
// of cases recorded earlier when a single case is re-recorded (results/*.json point into them).
const runStamp = process.env.TEST_PR_RUN ??= new Date().toISOString().replace(/\D/g, '').slice(0, 14);
const NOT_CASES = /(report|login|explore)\.spec\.ts$/;

export default defineConfig({
  testDir: './specs',
  outputDir: `${testPrDir}/artifacts/${runStamp}`,
  globalSetup: './global-setup.ts',
  timeout: 10 * 60_000, // event-driven chains can take minutes to settle
  expect: { timeout: 30_000 },
  // Tests of one file may share workers; the serial pass keeps one worker, so it still runs in order.
  workers: Number(process.env.TEST_PR_WORKERS ?? 1),
  fullyParallel: true,
  retries: 0, // a flaky pass is not evidence
  reporter: [['list'], ['json', { outputFile: `${testPrDir}/artifacts/${runStamp}/playwright-report.json` }]],
  use: {
    viewport: { width: 1440, height: 900 },
    ignoreHTTPSErrors: true, // local dev certificates
    actionTimeout: 30_000,
    navigationTimeout: 60_000,
    // The UI is shown as the user sees it: their locale and time zone unless the run sets others.
    locale: process.env.TEST_PR_LOCALE ?? Intl.DateTimeFormat().resolvedOptions().locale,
    timezoneId: process.env.TEST_PR_TIMEZONE ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
  },
  projects: [
    { name: 'login', testMatch: /login\.spec\.ts/, timeout: 6 * 60_000, use: { headless: false, video: 'off', trace: 'off' } },
    { name: 'explore', testMatch: /explore\.spec\.ts$/, use: { headless, video: 'off', trace: 'off' } },
    {
      name: 'record',
      testIgnore: NOT_CASES,
      use: { headless, video: { mode: 'on', size: { width: 1440, height: 900 } }, trace: 'on', screenshot: 'on' },
    },
    {
      name: 'report',
      testMatch: /report\.spec\.ts/,
      use: { headless: true, video: { mode: 'on', size: { width: 1280, height: 800 } } },
    },
  ],
});
