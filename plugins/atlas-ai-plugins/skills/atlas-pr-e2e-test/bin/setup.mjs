#!/usr/bin/env node
// Prepares a /test-pr run in one step, in the repository under test:
//   - .test-pr/ created and excluded from git (.git/info/exclude),
//   - the Playwright project scaffolded in .test-pr/e2e, with its dependencies installed once per
//     machine in ~/.atlas/test-pr/playwright and linked (a junction on Windows),
//   - the helpers and the data-driven API spec copied next to it,
//   - the tools the run may need checked (node, dotnet, az, ffmpeg, func, docker); ffmpeg is installed
//     when missing, in ~/.atlas/test-pr/tools/ffmpeg (no admin rights).
//
//   node setup.mjs <repo dir>          → prints a JSON summary; exit 1 only when the scaffold failed
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ensureFfmpeg } from './ffmpeg.mjs';

const repo = path.resolve(process.argv[2] ?? '.');
const skill = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const assets = path.join(skill, 'assets', 'playwright');
const testPr = path.join(repo, '.test-pr');
const e2e = path.join(testPr, 'e2e');
const shared = path.join(os.homedir(), '.atlas', 'test-pr', 'playwright');
const isWindows = process.platform === 'win32';
// Every argument is a constant of this script, so one command line is safe to build (and needs a shell for .cmd launchers).
const run = (cmd, args, cwd) => spawnSync([cmd, ...args].join(' '), { cwd, encoding: 'utf8', shell: true, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
const version = (cmd, args = ['--version']) => {
  const r = run(cmd, args);
  return r.status === 0 ? (r.stdout || r.stderr).split(/\r?\n/)[0].trim() : null;
};

// ---------- .test-pr, excluded from git ----------
for (const d of [testPr, path.join(testPr, 'logs'), path.join(testPr, 'results'), path.join(e2e, 'specs')]) fs.mkdirSync(d, { recursive: true });
const exclude = path.join(repo, '.git', 'info', 'exclude');
if (fs.existsSync(path.dirname(exclude))) {
  const current = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '';
  if (!/^\.test-pr\/?$/m.test(current)) fs.appendFileSync(exclude, `${current.endsWith('\n') || !current ? '' : '\n'}.test-pr/\n`);
}
if (!fs.existsSync(path.join(testPr, 'restore.md'))) fs.writeFileSync(path.join(testPr, 'restore.md'), '');

// ---------- Playwright, installed once per machine ----------
const pkg = path.join(assets, 'package.json');
let installed = 'reused';
if (!fs.existsSync(path.join(shared, 'package.json')) || fs.readFileSync(pkg, 'utf8') !== fs.readFileSync(path.join(shared, 'package.json'), 'utf8')
  || !fs.existsSync(path.join(shared, 'node_modules', '@playwright', 'test'))) {
  fs.mkdirSync(shared, { recursive: true });
  fs.copyFileSync(pkg, path.join(shared, 'package.json'));
  const npm = run('npm', ['install', '--no-audit', '--no-fund', '--silent'], shared);
  if (npm.status !== 0) {
    console.error(`npm install failed in ${shared}:\n${npm.stderr.slice(0, 800)}`);
    process.exit(1);
  }
  installed = 'installed';
}
if (!process.env.TEST_PR_BROWSER_CHANNEL) run('npx', ['playwright', 'install', 'chromium'], shared); // no-op when present

// ---------- scaffold ----------
for (const f of ['package.json', 'playwright.config.ts', 'global-setup.ts', 'fixtures.ts']) fs.copyFileSync(path.join(assets, f), path.join(e2e, f));
for (const f of fs.readdirSync(path.join(assets, 'helpers'))) fs.copyFileSync(path.join(assets, 'helpers', f), path.join(e2e, 'specs', f));
// The Azure helpers (App Insights, Resource Graph), for the event cases of a `dev` run.
fs.copyFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'azure-lib.mjs'), path.join(e2e, 'specs', 'azure-lib.mjs'));
for (const f of ['report.spec.ts', 'api-cases.spec.ts', 'ui-cases.spec.ts', 'event-cases.spec.ts', 'explore.spec.ts', 'login.spec.ts']) fs.copyFileSync(path.join(assets, 'specs', f), path.join(e2e, 'specs', f));
const link = path.join(e2e, 'node_modules');
if (!fs.existsSync(link)) {
  try {
    fs.symlinkSync(path.join(shared, 'node_modules'), link, 'junction');
  } catch {
    run('npm', ['install', '--no-audit', '--no-fund', '--silent'], e2e); // slower fallback
  }
}

// ---------- tools ----------
const az = version('az');
const tools = {
  node: process.version,
  dotnet: version('dotnet'),
  az,
  azSignedIn: az ? run('az', ['account', 'show', '--query', 'tenantId', '-o', 'tsv']).status === 0 : false,
  // Installed once without admin rights when the machine has none (ffmpeg.mjs).
  ffmpeg: ensureFfmpeg(),
  func: version('func'),
  docker: version('docker'),
};
const missing = [!tools.ffmpeg && 'ffmpeg (could not be installed: no GIF/MP4, the evidence keeps the table and screenshots)', !tools.az && 'az (no DEV checks, no auto token)',
  tools.az && !tools.azSignedIn && 'az login'].filter(Boolean);
console.log(JSON.stringify({ testPrDir: testPr, e2e, playwright: installed, tools, missing }, null, 2));
