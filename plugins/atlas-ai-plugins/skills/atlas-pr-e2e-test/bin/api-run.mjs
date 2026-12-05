#!/usr/bin/env node
// The mechanical part of an API/BFF run in two commands, so the agent only writes the cases:
//
//   node api-run.mjs prepare --context .test-pr/pr.json --project <path to the Web API project>
//                    [--deployed <DEV url>] [--launch-profile https] [--ready "Now listening on"]
//                    [--pr-port <n>] [--base-port <n>] [--no-base]   (ports: free ones, chosen by the OS)
//     → setup, a detached worktree of the base (the PR's target commit), both built in parallel, both
//       started in parallel, openapi-probe (with --samples) and openapi-diff, and run.json pre-filled
//       (PR, build, api block with the required headers). Prints what the cases need.
//   … write .test-pr/cases.json …
//   node api-run.mjs smoke --context .test-pr/pr.json --project <…> [prepare options] [finish options]
//     → for a PR that only bumps dependencies (pr-context testability "smoke"): prepare, then two
//       cases written here (no breaking contract change; one list GET answers 200 as in the base), then finish.
//   node api-run.mjs finish --context .test-pr/pr.json [--workers 4] [--dry-run] [--keep]
//     → the @parallel pass, the serial pass, build-evidence, publish-evidence (--dry-run: nothing
//       posted), then every process stopped and the base worktree removed (--keep leaves them up).
//
// --context is what pr-context.mjs wrote (its checkout.dir is the code under test).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const bin = path.dirname(fileURLToPath(import.meta.url));
const [action, ...args] = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(`--${k}`); return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : d; };
const flag = (k) => args.includes(`--${k}`);
const started = Date.now();
const log = (m) => console.log(`[${Math.round((Date.now() - started) / 1000)}s] ${m}`);

const contextFile = opt('context');
if (!['prepare', 'finish', 'smoke'].includes(action) || !contextFile) {
  console.error('usage: api-run.mjs prepare|smoke|finish --context .test-pr/pr.json [options] (see the header of this file)');
  process.exit(2);
}
const context = JSON.parse(fs.readFileSync(contextFile, 'utf8'));
const repo = path.resolve(context.checkout?.dir ?? opt('repo', '.'));
const testPr = path.join(repo, '.test-pr');
const env = { ...process.env, TEST_PR_DIR: testPr };

/** Runs a command (through a shell only when asked, for npx), hidden; resolves with its exit code and output. */
function run(cmd, cmdArgs, { cwd = repo, shell = false, extraEnv = {} } = {}) {
  return new Promise((resolve) => {
    const child = spawn(shell ? [cmd, ...cmdArgs].join(' ') : cmd, shell ? [] : cmdArgs,
      { cwd, shell, windowsHide: true, env: { ...env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, out }));
  });
}
const must = (r, what) => { if (r.code !== 0) { console.error(`${what} failed:\n${r.out.slice(-1500)}`); process.exit(1); } return r; };

if (action === 'prepare' || action === 'smoke') {
  const project = opt('project');
  if (!project) { console.error('prepare needs --project <path to the Web API project, relative to the repository>'); process.exit(2); }
  const profile = opt('launch-profile', 'https');
  const ready = opt('ready', 'Now listening on');
  // Free ports from the OS, so two runs (or a developer's own app) never collide.
  const freePort = () => new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
  const prUrl = `https://localhost:${opt('pr-port') ?? await freePort()}`;
  const baseUrl = `https://localhost:${opt('base-port') ?? await freePort()}`;
  const withBase = !flag('no-base') && context.pr.targetCommit;
  const baseDir = path.join(testPr, 'base');

  must(await run(process.execPath, [path.join(bin, 'setup.mjs'), repo]), 'setup');
  log('setup done');
  if (withBase) {
    if (fs.existsSync(baseDir)) await run('git', ['worktree', 'remove', '--force', baseDir]);
    must(await run('git', ['worktree', 'add', '--detach', baseDir, context.pr.targetCommit]), 'base worktree');
  }
  const builds = [run('dotnet', ['build', project, '-c', 'Debug', '-nologo', '-v', 'q'])];
  if (withBase) builds.push(run('dotnet', ['build', project, '-c', 'Debug', '-nologo', '-v', 'q'], { cwd: baseDir }));
  (await Promise.all(builds)).forEach((r, i) => must(r, i ? 'base build' : 'PR build'));
  log('built');

  const start = (name, cwd, url) => run(process.execPath, [path.join(bin, 'local.mjs'), 'start', name, '--cwd', cwd, '--ready', ready, '--',
    'dotnet', 'run', '--project', project, '--launch-profile', profile, '--no-build', '--urls', url]);
  const starts = [start('pr', repo, prUrl)];
  if (withBase) starts.push(start('base', baseDir, baseUrl));
  (await Promise.all(starts)).forEach((r, i) => must(r, i ? 'base start' : 'PR start'));
  log('started');

  const probeArgs = [path.join(bin, 'openapi-probe.mjs'), prUrl, '--samples', '--out', path.join(testPr, 'api.json')];
  if (opt('deployed')) probeArgs.push('--deployed', opt('deployed'));
  must(await run(process.execPath, probeArgs), 'openapi-probe');
  const probe = JSON.parse(fs.readFileSync(path.join(testPr, 'api.json'), 'utf8'));
  let diff = '';
  if (withBase && probe.openApi) {
    must(await run(process.execPath, [path.join(bin, 'openapi-diff.mjs'), `${baseUrl}${probe.openApi}`, `${prUrl}${probe.openApi}`, '--out', path.join(testPr, 'openapi-diff.md')]), 'openapi-diff');
    diff = fs.readFileSync(path.join(testPr, 'openapi-diff.md'), 'utf8');
  }
  log('probed');

  const runFile = path.join(testPr, 'run.json');
  if (fs.existsSync(runFile)) {
    // A re-run keeps the cases' settings but must say what it tested now: the commit and the build.
    const existing = JSON.parse(fs.readFileSync(runFile, 'utf8'));
    existing.pr = { id: context.pr.id, title: context.pr.title, url: context.pr.url };
    existing.commit = context.checkout?.head ?? context.pr.lastSourceCommit;
    if (context.prBuild) existing.build = { status: context.prBuild.result ?? context.prBuild.status, url: context.prBuild.url };
    fs.writeFileSync(runFile, JSON.stringify(existing, null, 2));
  } else {
    const headers = Object.fromEntries(probe.requiredHeaders.filter((h) => h.onMost).map((h) => [h.name, 'test-pr']));
    fs.writeFileSync(runFile, JSON.stringify({
      pr: { id: context.pr.id, title: context.pr.title, url: context.pr.url },
      type: 'API', where: 'local', level: 'isolated', environment: 'DEV data, local runs',
      commit: context.checkout?.head ?? context.pr.lastSourceCommit,
      build: context.prBuild ? { status: context.prBuild.result ?? context.prBuild.status, url: context.prBuild.url } : undefined,
      chain: `Swagger UI → ▶ ${context.pr.repo} (PR, local)${withBase ? ` — compared with the base ${String(context.pr.targetCommit).slice(0, 7)} (local)` : ''}`,
      api: { url: prUrl, ...(withBase ? { base: baseUrl } : {}), docs: probe.docsUi ?? '/swagger/index.html', headers, ignore: ['traceId'] },
      notes: [], findings: [],
    }, null, 2));
  }
  console.log(JSON.stringify({
    ready: true, seconds: Math.round((Date.now() - started) / 1000), pr: prUrl, base: withBase ? baseUrl : null,
    docs: probe.docsUi, requiredHeaders: probe.requiredHeaders.map((h) => h.name), deployedNeedsKey: probe.deployed?.needsKey ?? null,
    contract: diff.split('\n')[0] || null, samples: probe.samples,
    next: 'write .test-pr/cases.json (call + expect per case; contract: true for the contract), then: api-run.mjs finish',
  }, null, 2));

  if (action === 'smoke') {
    // The smallest proof that the bump did not break the app: it starts, its contract holds, and one
    // list it serves answers as before.
    const [listPath] = Object.keys(probe.samples ?? {});
    const [pathOnly, qs] = (listPath ?? '').split('?');
    const cases = [
      ...(withBase && probe.openApi ? [{ id: '1', title: 'No breaking contract change against the base', contract: true }] : []),
      listPath
        ? { id: '2', title: `GET ${pathOnly} answers 200${withBase ? ' as in the base' : ''}`,
            call: { method: 'GET', path: pathOnly, query: Object.fromEntries(new URLSearchParams(qs ?? '')) },
            expect: { status: 200, ...(withBase ? { sameAsBase: true } : {}) } }
        : { id: '2', title: 'The API starts and serves its OpenAPI document', status: 'not-run',
            reason: 'No list GET answered without parameters; the start and the probe passed' },
    ];
    fs.writeFileSync(path.join(testPr, 'cases.json'), JSON.stringify({ cases }, null, 2));
    const runJson = JSON.parse(fs.readFileSync(runFile, 'utf8'));
    runJson.notes = [...new Set([...(runJson.notes ?? []), 'Smoke run: the PR only changes dependency versions or build files'])];
    fs.writeFileSync(runFile, JSON.stringify(runJson, null, 2));
    log('smoke cases written');
  }
}

if (action === 'finish' || action === 'smoke') {
  const e2e = path.join(testPr, 'e2e');
  const workers = opt('workers', '4');
  const pass1 = await run('npx', ['playwright', 'test', '--project=record', '--grep', '@parallel', '--pass-with-no-tests', '--reporter=line'],
    { cwd: e2e, shell: true, extraEnv: { TEST_PR_WORKERS: workers } });
  const pass2 = await run('npx', ['playwright', 'test', '--project=record', '--grep-invert', '@parallel', '--pass-with-no-tests', '--reporter=line'],
    { cwd: e2e, shell: true, extraEnv: { TEST_PR_WORKERS: '1' } });
  log(`recorded (parallel pass exit ${pass1.code}, serial pass exit ${pass2.code})`);
  must(await run(process.execPath, [path.join(bin, 'build-evidence.mjs'), testPr]), 'build-evidence');
  const { org, project, repo: repoName, id } = context.pr;
  const publishArgs = [path.join(bin, 'publish-evidence.mjs'), testPr, '--org', org, '--project', project, '--repo', repoName, '--pr', String(id)];
  if (flag('dry-run')) publishArgs.push('--dry-run');
  const published = await run(process.execPath, publishArgs);
  log(published.code === 0 ? 'evidence published' : 'publishing failed (evidence kept locally)');
  if (!flag('keep')) {
    await run(process.execPath, [path.join(bin, 'local.mjs'), 'stop']);
    const baseDir = path.join(testPr, 'base');
    if (fs.existsSync(baseDir)) await run('git', ['worktree', 'remove', '--force', baseDir]);
    log('stopped and cleaned up');
  }
  const summary = JSON.parse(fs.readFileSync(path.join(testPr, 'summary.json'), 'utf8'));
  const where = fs.existsSync(path.join(testPr, 'published.json')) ? JSON.parse(fs.readFileSync(path.join(testPr, 'published.json'), 'utf8')).url : null;
  console.log(JSON.stringify({
    seconds: Math.round((Date.now() - started) / 1000), counts: summary.counts, published: flag('dry-run') ? 'dry run' : where,
    failures: [pass1, pass2].flatMap((p) => p.out.split('\n').filter((l) => /✘|Error:|Expected results not met/.test(l))).slice(0, 10),
    publishOutput: published.out.trim().split('\n').slice(-3),
  }, null, 2));
}
