import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Runs once before any worker starts.
// 1. Two browsers cannot open the same profile at once. With TEST_PR_WORKERS > 1, every extra
//    worker gets a fresh copy of the signed-in profile (cookies included).
// 2. Warms the APIs of run.json ("api.url", "api.base") with one request for their OpenAPI document:
//    some apps build it on the first request and fail when several workers ask for it at once.
const ROOT = path.join(os.homedir(), '.atlas', 'test-pr');
const MAIN = path.join(ROOT, 'browser-profile');
// Files Chromium uses to lock a profile to one process: never copied.
const LOCKS = /^(Singleton(Lock|Cookie|Socket)|lockfile|.*\.lock)$/i;
const DOC_PATHS = ['/swagger/v1/swagger.json', '/openapi/v1.json', '/swagger/v1/openapi.json', '/openapi.json'];
const WARM_UP_TIMEOUT_MS = 60_000;

function copyProfiles(workers: number): void {
  if (workers <= 1 || !fs.existsSync(MAIN)) return;
  for (let i = 1; i < workers; i++) {
    const copy = path.join(ROOT, `browser-profile-w${i}`);
    fs.rmSync(copy, { recursive: true, force: true });
    fs.cpSync(MAIN, copy, { recursive: true, filter: (src) => !LOCKS.test(path.basename(src)) });
  }
}

async function warmUp(): Promise<void> {
  const runFile = path.join(process.env.TEST_PR_DIR ?? '..', 'run.json');
  if (!fs.existsSync(runFile)) return;
  const api = JSON.parse(fs.readFileSync(runFile, 'utf8')).api;
  const urls = [api?.url, api?.base].filter(Boolean) as string[];
  if (urls.some((u) => /^https:\/\/(localhost|127\.0\.0\.1)/.test(u))) process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'; // dev certificates
  for (const url of urls) {
    for (const doc of DOC_PATHS) {
      const ok = await fetch(url.replace(/\/$/, '') + doc, { signal: AbortSignal.timeout(WARM_UP_TIMEOUT_MS) }).then((r) => r.ok, () => false);
      if (ok) break;
    }
  }
}

export default async function globalSetup(): Promise<void> {
  copyProfiles(Number(process.env.TEST_PR_WORKERS ?? 1));
  await warmUp();
}
