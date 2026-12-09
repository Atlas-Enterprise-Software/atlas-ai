import { test as base, expect, type BrowserContext, type Locator, type Page, type TestInfo } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Evidence fixtures for /test-pr.
//
// - A persistent browser profile under ~/.atlas/test-pr/browser-profile keeps the single
//   sign-on session between runs: the user signs in once, in the `login` project's window, and
//   every later run reuses it headless. Parallel workers use copies of it (global-setup.ts).
//   It lives outside every repository and is never attached to a PR.
// - `evidence.step()` captions the video, runs the action and takes a screenshot. The screenshots
//   of every step and check, in order, become the GIF preview (bin/build-evidence.mjs).
// - `evidence.check()` records an expected result as passed/failed without stopping the case,
//   so one failing check still leaves the full picture; the case fails at the end if any did.
// - `{ mark }` on a step or check draws a box and an arrow, with a label, on the elements to look
//   at: where the step clicks (shot before the action) or what the check is about. Marks are
//   removed right after the screenshot, so they never cover the next action.
// - Results land in $TEST_PR_DIR/results/<case>.json for bin/build-evidence.mjs.

const testPrDir = path.resolve(process.env.TEST_PR_DIR ?? '..');
/** How long, in ms, a mark (the arrow on the control clicked, the box on what a check reads) stays
 *  in the video, so a reviewer can read it without pausing: TEST_PR_HOLD_MS, default 2000. Only a
 *  page that records a video waits (record, not explore); TEST_PR_HOLD_MS=0 turns it off. */
const HOLD_MS = Number(process.env.TEST_PR_HOLD_MS ?? 2000);
const profileRoot = path.join(os.homedir(), '.atlas', 'test-pr');
/**
 * Cookies the `login` project saved after a sign-in, one file per host. Session cookies (no expiry)
 * do not survive closing a browser profile, and headless browsers often cannot repeat the
 * operating system's single sign-on, so every context starts with them. Local only, never published.
 */
export const authDir = path.join(profileRoot, 'auth');
function savedCookies(): Parameters<BrowserContext['addCookies']>[0] {
  if (!fs.existsSync(authDir)) return [];
  const now = Date.now() / 1000;
  return fs.readdirSync(authDir).filter((f) => f.endsWith('.json'))
    .flatMap((f) => JSON.parse(fs.readFileSync(path.join(authDir, f), 'utf8')).cookies ?? [])
    .filter((c: { expires: number }) => c.expires === -1 || c.expires > now);
}
/** Worker 0 uses the main profile; other workers their own copy, so browsers never share one. */
const profileFor = (parallelIndex: number) =>
  path.join(profileRoot, parallelIndex === 0 ? 'browser-profile' : `browser-profile-w${parallelIndex}`);

// expect() messages carry terminal colours; evidence is read in a browser and a PR.
const stripAnsi = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, '');

// ---------- test data: what this run creates, and only that, may be deleted ----------
// Every record a case creates is written to $TEST_PR_DIR/created.jsonl the moment its id is known,
// with the run's marker. Clean-up deletes the entries of that ledger, and nothing else: never a
// record found by a broad search, never one an earlier run or another person created.
// Append-only (one JSON line per event), so parallel workers never overwrite each other's lines.

interface CreatedRecord { kind: string; id: string; marker: string; caseId?: string; at: string; deleted?: string }
const ledger = path.join(testPrDir, 'created.jsonl');
const append = (event: object) => fs.appendFileSync(ledger, `${JSON.stringify(event)}\n`);
function readLedger(): CreatedRecord[] {
  if (!fs.existsSync(ledger)) return [];
  const records = new Map<string, CreatedRecord>();
  for (const line of fs.readFileSync(ledger, 'utf8').split('\n').filter(Boolean)) {
    const e = JSON.parse(line);
    const key = `${e.marker}|${e.kind}|${e.id}`;
    if (e.deleted) { const r = records.get(key); if (r) r.deleted = e.deleted; } else records.set(key, e);
  }
  return [...records.values()];
}

/** This run's marker, TEST-PR-<prId>-<run>: put it in a free-text field of everything the run creates. */
export function runMarker(): string {
  const run = fs.existsSync(path.join(testPrDir, 'run.json')) ? JSON.parse(fs.readFileSync(path.join(testPrDir, 'run.json'), 'utf8')) : {};
  return `TEST-PR-${run.pr?.id ?? 'local'}-${process.env.TEST_PR_RUN ?? 'run'}`;
}
/** A marker unique to one record of this run (its code or name), so even two records never clash. */
export const uniqueMarker = () => `${runMarker()}-${Math.random().toString(36).slice(2, 7)}`;

/** Records a created record in the ledger: call it as soon as the create answers with the id. */
export function trackCreated(kind: string, id: string, caseId?: string): void {
  append({ kind, id: String(id), marker: runMarker(), caseId, at: new Date().toISOString() });
}
/** Whether this run created the record, so it may be deleted. Ask before every delete. */
export const createdByThisRun = (kind: string, id: string) =>
  readLedger().some((r) => r.kind === kind && r.id === String(id) && r.marker === runMarker() && !r.deleted);
/** Call right before every delete: throws unless this run created the record. */
export function assertCreatedByThisRun(kind: string, id: string): void {
  if (!createdByThisRun(kind, id)) throw new Error(`Refused: ${kind} ${id} was not created by this run (${runMarker()}), so it is not deleted.`);
}
/** Marks a ledger entry as deleted once the delete succeeded; the evidence lists what is left. */
export function trackDeleted(kind: string, id: string): void {
  assertCreatedByThisRun(kind, id);
  append({ kind, id: String(id), marker: runMarker(), deleted: new Date().toISOString() });
}

export type CheckWhere = 'screen' | 'http' | 'downstream';

/** An element to point at, with the text next to the arrow (e.g. 'was: X → now: Y'). */
export interface Mark { target: Locator; label?: string }
export type MarkInput = Locator | Mark | (Locator | Mark)[];
type MarkTone = 'action' | 'ok' | 'ko';
// Red boxes and arrows read at a glance on any UI; the bubble's icon says what the mark is.
const MARK_COLOR = '#e11d48';
const MARK_ICONS: Record<MarkTone, string> = { action: '👆', ok: '✅', ko: '❌' };
const isLocator = (value: Locator | Mark): value is Locator => typeof (value as Locator).boundingBox === 'function';

interface StepRecord { kind: 'step'; title: string; screenshot?: string; at: string }
interface CheckRecord {
  kind: 'check';
  title: string;
  where: CheckWhere;
  passed: boolean;
  detail?: string;
  screenshot?: string;
  at: string;
}

export class Evidence {
  private readonly entries: (StepRecord | CheckRecord)[] = [];
  private readonly notes: Record<string, unknown> = {};
  private shot = 0;

  constructor(
    private readonly page: Page,
    private readonly testInfo: TestInfo,
    readonly caseId: string,
  ) {}

  /**
   * A user-visible action. Captioned on the video and screenshotted after it runs. With `mark`,
   * the control it uses is pointed at in an extra screenshot taken before the action.
   */
  async step(title: string, action: () => Promise<void>, options: { mark?: MarkInput } = {}): Promise<void> {
    await caption(this.page, title);
    if (options.mark) {
      const before = await this.withMarks(options.mark, 'action', () => this.screenshot());
      this.entries.push({ kind: 'step', title: `➜ ${title}`, screenshot: before, at: new Date().toISOString() });
    }
    await base.step(title, action);
    // The action may have navigated or replaced the page, taking the caption with it.
    await caption(this.page, `▶ ${title}`);
    this.entries.push({ kind: 'step', title, screenshot: await this.screenshot(), at: new Date().toISOString() });
  }

  /**
   * An expected result. Never throws: failures are recorded and fail the case at the end. With
   * `mark`, the elements the check is about are boxed and pointed at in red in its screenshot,
   * with a ✅ or ❌ bubble depending on the result.
   */
  async check(title: string, where: CheckWhere, assertion: () => Promise<unknown>, options: { mark?: MarkInput } = {}): Promise<void> {
    await caption(this.page, `✔? ${title}`);
    let passed = true;
    let detail: string | undefined;
    try {
      const value = await base.step(`check: ${title}`, assertion);
      if (value !== undefined) detail = typeof value === 'string' ? value : JSON.stringify(value);
    } catch (error) {
      passed = false;
      detail = stripAnsi(error instanceof Error ? error.message : String(error)).split('\n').slice(0, 6).join('\n');
    }
    await caption(this.page, `${passed ? '✅' : '❌'} ${title}`);
    this.entries.push({
      kind: 'check', title, where, passed, detail,
      // Every check is a frame of the GIF preview: the caption carries its ✅/❌ over what it checked.
      screenshot: options.mark
        ? await this.withMarks(options.mark, passed ? 'ok' : 'ko', () => this.screenshot())
        : await this.screenshot(),
      at: new Date().toISOString(),
    });
  }

  /** Data the case created or observed (ids, numbers) — listed in the evidence. */
  note(key: string, value: unknown): void {
    this.notes[key] = value;
  }

  get failed(): CheckRecord[] {
    return this.entries.filter((e): e is CheckRecord => e.kind === 'check' && !e.passed);
  }

  async save(videoPath?: string, tracePath?: string): Promise<void> {
    const dir = path.join(testPrDir, 'results');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, `${this.caseId}.json`),
      JSON.stringify({
        caseId: this.caseId,
        title: this.testInfo.title,
        status: this.failed.length === 0 && this.testInfo.status === 'passed' ? 'passed' : 'failed',
        error: this.testInfo.error?.message?.split('\n').slice(0, 6).join('\n'),
        durationMs: this.testInfo.duration,
        video: videoPath,
        trace: tracePath,
        notes: this.notes,
        entries: this.entries,
      }, null, 2),
    );
  }

  /** Draws the marks, runs `capture`, and removes them again, whatever `capture` does. */
  private async withMarks<T>(input: MarkInput, tone: MarkTone, capture: () => Promise<T>): Promise<T> {
    const marks = (Array.isArray(input) ? input : [input]).map((m) => (isLocator(m) ? { target: m } : m));
    const boxes: { x: number; y: number; width: number; height: number; label?: string }[] = [];
    for (const mark of marks) {
      const element = mark.target.first();
      // Short timeouts: a missing target is the usual case of a failed check, and waiting the
      // whole action timeout for it would add 30 s per frame without drawing anything.
      await element.scrollIntoViewIfNeeded({ timeout: 2_000 }).catch(() => undefined);
      const box = await element.boundingBox({ timeout: 2_000 }).catch(() => null);
      if (box) boxes.push({ ...box, label: mark.label });
    }
    await drawMarks(this.page, boxes, MARK_COLOR, MARK_ICONS[tone]);
    try {
      const result = await capture();
      if (boxes.length && HOLD_MS > 0 && this.page.video()) await this.page.waitForTimeout(HOLD_MS);
      return result;
    } finally {
      await clearMarks(this.page);
    }
  }

  private async screenshot(): Promise<string | undefined> {
    if (this.page.isClosed()) return undefined;
    const dir = path.join(testPrDir, 'results', 'shots');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${this.caseId}-${String(++this.shot).padStart(2, '0')}.png`);
    await this.page.screenshot({ path: file }).catch(() => undefined);
    return fs.existsSync(file) ? file : undefined;
  }
}

/**
 * Dims the page except the marked elements, boxes each one and points at it with an arrow from a
 * label bubble, on a layer above the page that ignores the mouse. The bubble sits above the
 * element when there is room, else below, and starts with `icon`.
 */
async function drawMarks(
  page: Page,
  boxes: { x: number; y: number; width: number; height: number; label?: string }[],
  color: string,
  icon = '',
): Promise<void> {
  if (page.isClosed() || boxes.length === 0) return;
  await page
    .evaluate(({ boxes, color, icon }) => {
      document.getElementById('__test_pr_marks')?.remove();
      const layer = document.createElement('div');
      layer.id = '__test_pr_marks';
      layer.setAttribute('aria-hidden', 'true');
      Object.assign(layer.style, { position: 'fixed', inset: '0', zIndex: '2147483646', pointerEvents: 'none' });
      const svgNs = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(svgNs, 'svg');
      svg.setAttribute('width', String(innerWidth));
      svg.setAttribute('height', String(innerHeight));
      const pad = 4;
      // Spotlight: a translucent veil with a hole over each marked element.
      const holes = boxes.map((b) => `<rect x="${b.x - pad}" y="${b.y - pad}" width="${b.width + pad * 2}" height="${b.height + pad * 2}" rx="6" fill="black"/>`).join('');
      svg.innerHTML = `<defs>
        <marker id="__tpr_head" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="${color}"/></marker>
        <mask id="__tpr_spot"><rect width="100%" height="100%" fill="white"/>${holes}</mask>
      </defs>
      <rect width="100%" height="100%" fill="rgba(15,23,42,.38)" mask="url(#__tpr_spot)"/>`;
      layer.appendChild(svg);
      document.body.appendChild(layer);
      for (const box of boxes) {
        const rect = document.createElementNS(svgNs, 'rect');
        Object.entries({ x: box.x - pad, y: box.y - pad, width: box.width + pad * 2, height: box.height + pad * 2, rx: 6,
          fill: 'none', stroke: color, 'stroke-width': 3.5 }).forEach(([k, v]) => rect.setAttribute(k, String(v)));
        svg.appendChild(rect);
      }

      // Bubbles go in one row, in the same left-to-right order as their elements, so no arrow
      // crosses another; a row too wide for the screen becomes one level per bubble.
      const items = boxes.filter((b) => b.label).sort((a, b) => a.x - b.x).map((box) => {
        const bubble = document.createElement('div');
        bubble.textContent = `${icon ? `${icon} ` : ''}${box.label}`;
        Object.assign(bubble.style, {
          position: 'fixed', maxWidth: '380px', padding: '8px 12px', borderRadius: '10px', background: '#111827', color: '#fff',
          border: `3px solid ${color}`, font: '600 15px/1.4 system-ui, sans-serif', boxShadow: '0 6px 18px rgba(0,0,0,.35)',
        });
        layer.appendChild(bubble);
        return { box, bubble, bw: bubble.offsetWidth, bh: bubble.offsetHeight };
      });
      if (items.length === 0) return;
      const gap = 46;
      const spacing = 16;
      const maxH = Math.max(...items.map((i) => i.bh));
      const topEdge = Math.min(...items.map((i) => i.box.y)) - pad;
      const bottomEdge = Math.max(...items.map((i) => i.box.y + i.box.height)) + pad;
      const above = topEdge - gap - maxH > 8;
      const rowTop = above ? topEdge - gap - maxH : Math.min(bottomEdge + gap, innerHeight - maxH - 8);
      const rowWidth = items.reduce((sum, i) => sum + i.bw, 0) + spacing * (items.length - 1);
      const leftmost = Math.min(...items.map((i) => i.box.x));
      const rightmost = Math.max(...items.map((i) => i.box.x + i.box.width));
      const clampX = (x: number, w: number) => Math.min(Math.max(8, x), innerWidth - w - 8);
      const clampY = (y: number, h: number) => Math.min(Math.max(8, y), innerHeight - h - 8);

      const positions = rowWidth <= innerWidth - 16
        ? (() => {
            // A lone bubble sits a little to the left, so its arrow is diagonal and easy to see.
            let x = clampX((leftmost + rightmost) / 2 - rowWidth / 2 - (items.length === 1 ? 60 : 0), rowWidth);
            return items.map((i) => {
              const position = { left: x, top: above ? rowTop + (maxH - i.bh) : rowTop };
              x += i.bw + spacing;
              return position;
            });
          })()
        : items.map((i, k) => ({
            left: clampX(i.box.x + i.box.width / 2 - i.bw / 2, i.bw),
            top: clampY(above ? rowTop - (items.length - 1 - k) * (maxH + 10) : rowTop + k * (maxH + 10), i.bh),
          }));

      items.forEach(({ box, bubble, bw, bh }, k) => {
        const { left, top } = positions[k];
        bubble.style.left = `${left}px`;
        bubble.style.top = `${top}px`;
        const bubbleIsAbove = top + bh <= box.y;
        const line = document.createElementNS(svgNs, 'line');
        Object.entries({
          x1: left + bw / 2, y1: bubbleIsAbove ? top + bh : top,
          x2: box.x + box.width / 2, y2: bubbleIsAbove ? box.y - pad - 2 : box.y + box.height + pad + 2,
          stroke: color, 'stroke-width': 4, 'stroke-linecap': 'round', 'marker-end': 'url(#__tpr_head)',
        }).forEach(([key, value]) => line.setAttribute(key, String(value)));
        svg.appendChild(line);
      });
    }, { boxes, color, icon })
    .catch(() => undefined);
}

/** Removes the marks drawn by `drawMarks`; does nothing on a closed page. */
async function clearMarks(page: Page): Promise<void> {
  if (page.isClosed()) return;
  await page.evaluate(() => document.getElementById('__test_pr_marks')?.remove()).catch(() => undefined);
}

/**
 * Whether the user can actually see the element: it exists, is visible, has a real size and lies
 * inside the window. Collapsed or off-screen panels (width 0, pushed past the edge) count as not
 * shown, which `toBeVisible()` and `toBeInViewport()` do not always catch. Use with expect.poll.
 */
export async function onScreen(target: Locator): Promise<boolean> {
  if (!(await target.count()) || !(await target.isVisible().catch(() => false))) return false;
  const box = await target.boundingBox().catch(() => null);
  const view = target.page().viewportSize();
  if (!box || !view || box.width < 2 || box.height < 2) return false;
  return box.x < view.width - 1 && box.x + box.width > 1 && box.y < view.height - 1 && box.y + box.height > 1;
}

/** Shows the current step at the bottom of the page, so the video explains itself. */
export async function caption(page: Page, text: string): Promise<void> {
  if (page.isClosed()) return;
  await page
    .evaluate((t) => {
      let el = document.getElementById('__test_pr_caption');
      if (!el) {
        el = document.createElement('div');
        el.id = '__test_pr_caption';
        el.setAttribute('aria-hidden', 'true');
        Object.assign(el.style, {
          position: 'fixed', left: '16px', bottom: '16px', zIndex: '2147483647', maxWidth: '70vw',
          padding: '8px 14px', borderRadius: '8px', background: 'rgba(17,24,39,.88)', color: '#fff',
          font: '600 15px/1.4 system-ui, sans-serif', pointerEvents: 'none', boxShadow: '0 4px 14px rgba(0,0,0,.3)',
        });
        document.body.appendChild(el);
      }
      el.textContent = t;
    }, text)
    .catch(() => undefined); // mid-navigation: the next step captions again
}

/**
 * Hosts of identity providers, whose own sign-in probes (e.g. a seamless-SSO 401) are not the
 * app's errors. Add your provider's hosts with TEST_PR_SIGN_IN_HOSTS (comma-separated host
 * suffixes, e.g. "sso.example.com,idp.example.net").
 */
const SIGN_IN_HOSTS: RegExp[] = [
  /login\.microsoftonline\.com$/, /microsoftazuread-sso\.com$/, /login\.live\.com$/, /aadcdn\./, /\.b2clogin\.com$/,
  /accounts\.google\.com$/, /\.okta\.com$/, /\.oktapreview\.com$/, /\.auth0\.com$/, /\.amazoncognito\.com$/,
];
const EXTRA_SIGN_IN_HOSTS = (process.env.TEST_PR_SIGN_IN_HOSTS ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
const isSignInHost = (host: string) =>
  SIGN_IN_HOSTS.some((h) => h.test(host)) || EXTRA_SIGN_IN_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));

/**
 * Collects what a user would call "an error" while a case runs: console errors, uncaught page
 * exceptions and HTTP answers >= 400, except from the identity provider's hosts. Call it right
 * after signing in, and check `errors` is empty at the end of each case.
 */
export function watchAppErrors(page: Page, ignore: RegExp[] = []): { errors: string[]; reset: () => void } {
  const errors: string[] = [];
  const ignored = (url: string) => {
    try {
      return isSignInHost(new URL(url).hostname.toLowerCase()) || ignore.some((re) => re.test(url));
    } catch {
      return false;
    }
  };
  page.on('console', (message) => {
    if (message.type() !== 'error' || ignored(message.location()?.url ?? '')) return;
    errors.push(`console: ${message.text().slice(0, 200)}`);
  });
  page.on('pageerror', (error) => errors.push(`exception: ${error.message.slice(0, 200)}`));
  page.on('response', (response) => {
    if (response.status() >= 400 && !ignored(response.url())) {
      errors.push(`HTTP ${response.status()} ${response.request().method()} ${response.url().slice(0, 160)}`);
    }
  });
  return { errors, reset: () => errors.splice(0) };
}

/**
 * Opens `url` and waits until `signedIn` is visible. Headless (the default), a missing session
 * fails at once with what to run: the `login` project opens the only window of the run, the user
 * signs in there, and the persistent profile keeps the session. Headed, it waits for the user.
 */
export async function ensureSignedIn(page: Page, url: string, signedIn: (p: Page) => ReturnType<Page['locator']>): Promise<void> {
  await page.goto(url);
  const marker = signedIn(page);
  if (await marker.isVisible({ timeout: 15_000 }).catch(() => false)) return;
  if (process.env.TEST_PR_HEADED !== '1') {
    const at = new URL(page.url());
    const onApp = at.host === new URL(url).host;
    throw new Error(onApp
      ? `The app at ${at.host} loaded (${at.pathname}) but the signed-in marker did not appear: check the marker or wait longer, the session may be fine.`
      : `Not signed in to ${new URL(url).host} (the page went to ${at.host}). Run once: TEST_PR_UI_URL=${new URL(url).origin} npx playwright test --project=login`
        + ' (a browser window opens for the sign-in), then record again.');
  }
  await caption(page, 'Sign in in this window — the test then carries on by itself');
  await expect(marker).toBeVisible({ timeout: 5 * 60_000 });
}

type Fixtures = { evidence: Evidence };

export const test = base.extend<Fixtures>({
  // Persistent context instead of the default one, for the SSO session.
  context: async ({ playwright }, use, testInfo) => {
    const opts = testInfo.project.use;
    const videoOpt = opts.video;
    const recordVideo = typeof videoOpt === 'object' && videoOpt.mode !== 'off'
      ? { dir: testInfo.outputPath('video'), size: videoOpt.size }
      : undefined;
    const profileDir = profileFor(testInfo.parallelIndex);
    fs.mkdirSync(profileDir, { recursive: true });
    const context: BrowserContext = await playwright.chromium.launchPersistentContext(profileDir, {
      headless: opts.headless ?? true,
      viewport: opts.viewport ?? undefined,
      ignoreHTTPSErrors: opts.ignoreHTTPSErrors,
      locale: opts.locale,
      timezoneId: opts.timezoneId,
      channel: process.env.TEST_PR_BROWSER_CHANNEL, // e.g. "msedge" where Chromium is blocked
      recordVideo,
    });
    const cookies = savedCookies();
    if (cookies.length) await context.addCookies(cookies);
    // No manual tracing: Playwright instruments contexts launched through the `playwright`
    // fixture and writes trace.zip itself according to the project's `trace` option.
    await use(context);
    await context.close();
  },
  page: async ({ context }, use) => {
    const page = context.pages()[0] ?? (await context.newPage());
    await use(page);
  },
  // Depends on `context` only so it is torn down before the context closes.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  evidence: async ({ page, context: _context }, use, testInfo) => {
    const caseId = testInfo.title.match(/^#?(\w+)/)?.[1] ?? `case-${testInfo.testId}`;
    const evidence = new Evidence(page, testInfo, caseId);
    await use(evidence);
    const video = page.video();
    // The video file is complete only once the context closes; the context fixture closes it
    // after this one, so record the path now and let build-evidence pick the finished file.
    const videoPath = video ? await video.path().catch(() => undefined) : undefined;
    await evidence.save(videoPath, testInfo.project.use.trace !== 'off' ? testInfo.outputPath('trace.zip') : undefined);
    if (evidence.failed.length > 0) {
      throw new Error(`Expected results not met: ${evidence.failed.map((c) => c.title).join(' · ')}`);
    }
  },
});

export { expect };
