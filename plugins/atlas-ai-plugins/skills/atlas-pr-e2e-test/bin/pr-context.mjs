#!/usr/bin/env node
// Everything a run needs to know about an Azure DevOps pull request, in one call, plus the PR's
// code checked out in the developer's clone the way the skill requires:
//
//   node pr-context.mjs <PR url> [--clone <dir>] [--out .test-pr/pr.json]
//
// Prints JSON: title, description, status, branches and commits (last source, target, merge), the
// changed files (paths only — read the diffs of the ones that carry behaviour), the linked work
// items with their acceptance criteria, the latest PR build, and for a completed PR the CI/CD runs of
// its merge commit (is it deployed?), and "testability": nothing-to-test | smoke | full, from the
// kinds of files changed (see below).
//
// With --clone: clones the repository into <dir> when missing, then
//   - active PR    → fetch, switch to the source branch, pull --ff-only; HEAD must be the PR's last commit;
//   - completed PR → fetch, switch to the target branch, pull --ff-only; it must contain the merge commit.
// A clone with uncommitted work, or a branch that cannot fast-forward, is never touched: a detached
// worktree of the commit to test is added at <dir>/.test-pr/src instead, and "checkout" says so.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { adoAuth, parsePrUrl } from './azure-lib.mjs';

const args = process.argv.slice(2);
const url = args[0];
const opt = (k) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : undefined; };
if (!url || url.startsWith('--')) {
  console.error('usage: pr-context.mjs <PR url> [--clone <dir>] [--out file.json]');
  process.exit(2);
}
const { org, project, repo, id } = parsePrUrl(url);
const auth = await adoAuth(org);
const enc = encodeURIComponent;
const api = (p) => `https://dev.azure.com/${enc(org)}/${enc(project)}/_apis${p}${p.includes('?') ? '&' : '?'}api-version=7.1`;
async function get(u) {
  const r = await fetch(u, { headers: { Authorization: auth } });
  if (!r.ok || !String(r.headers.get('content-type')).includes('json')) throw new Error(`GET ${u}: ${r.status}`);
  return r.json();
}
const text = (html) => String(html ?? '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|li|div|h\d)>/gi, '\n').replace(/<[^>]+>/g, '')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  .replace(/\n{3,}/g, '\n\n').trim();

const pr = await get(api(`/git/repositories/${enc(repo)}/pullrequests/${id}`));
const iterations = (await get(api(`/git/repositories/${enc(repo)}/pullRequests/${id}/iterations`))).value ?? [];
const last = iterations.at(-1)?.id;
const changes = last ? ((await get(api(`/git/repositories/${enc(repo)}/pullRequests/${id}/iterations/${last}/changes?$top=1000`))).changeEntries ?? []) : [];
const wiRefs = (await get(api(`/git/repositories/${enc(repo)}/pullRequests/${id}/workitems`))).value ?? [];
const workItems = wiRefs.length
  ? ((await get(`https://dev.azure.com/${enc(org)}/_apis/wit/workitems?ids=${wiRefs.map((w) => w.id).join(',')}&fields=System.Title,System.WorkItemType,System.Description,Microsoft.VSTS.Common.AcceptanceCriteria,Microsoft.VSTS.TCM.ReproSteps&api-version=7.1`)).value ?? [])
    // Whole texts, never cut: the cases come from all of it, not only from the acceptance criteria.
    .map((w) => ({ id: w.id, type: w.fields['System.WorkItemType'], title: w.fields['System.Title'], description: text(w.fields['System.Description']),
      acceptanceCriteria: text(w.fields['Microsoft.VSTS.Common.AcceptanceCriteria']), reproSteps: text(w.fields['Microsoft.VSTS.TCM.ReproSteps']) || undefined }))
  : [];
const prBuild = (await get(api(`/build/builds?branchName=${enc(`refs/pull/${id}/merge`)}&$top=1&queryOrder=queueTimeDescending`))).value?.[0];

const status = pr.status; // active | completed | abandoned
const mergeCommit = status === 'completed' ? pr.lastMergeCommit?.commitId : undefined;
let deployments = [];
if (mergeCommit) {
  const runs = (await get(api(`/build/builds?repositoryId=${pr.repository.id}&repositoryType=TfsGit&branchName=${enc(pr.targetRefName)}&$top=20&queryOrder=queueTimeDescending`))).value ?? [];
  deployments = runs.filter((b) => b.sourceVersion === mergeCommit)
    .map((b) => ({ pipeline: b.definition?.name, number: b.buildNumber, status: b.status, result: b.result, finished: b.finishTime }));
}

const context = {
  pr: { id, org, project, repo, url: `https://dev.azure.com/${enc(org)}/${enc(project)}/_git/${enc(repo)}/pullrequest/${id}`,
    title: pr.title, status, draft: pr.isDraft, description: pr.description ?? '',
    sourceBranch: pr.sourceRefName?.replace('refs/heads/', ''), targetBranch: pr.targetRefName?.replace('refs/heads/', ''),
    lastSourceCommit: pr.lastMergeSourceCommit?.commitId, targetCommit: pr.lastMergeTargetCommit?.commitId, mergeCommit,
    remoteUrl: pr.repository?.remoteUrl },
  changedFiles: changes.map((c) => ({ path: c.item?.path ?? c.originalPath, change: c.changeType })),
  workItems,
  prBuild: prBuild ? { number: prBuild.buildNumber, status: prBuild.status, result: prBuild.result, url: prBuild._links?.web?.href, commit: prBuild.sourceVersion } : null,
  deployments,
};

// ---------- testability ----------
// What kind of run the changed files call for, decided before anything is set up:
//   nothing-to-test → only tests, infrastructure as code, pipelines or docs changed: nothing that runs
//                     differently. The evidence says so, with the PR build, and no environment is started.
//   smoke           → only dependency versions or build files changed (a NuGet or npm bump, an SDK
//                     version): start the component and make one simple call (a GET, the home page).
//   full            → anything else: the cases come from the diff and the work item.
const KINDS = [
  ['tests', /(^|\/)(tests?|__tests__|spec)\/|\.(Unit|Component|Integration|IoC|Ioc|Functional|Acceptance)?Tests?\b|[._-](spec|test)s?\.[jt]sx?$|Tests?\.cs$/i],
  ['infrastructure', /(^|\/)(provisioning|infra|infrastructure|deploy|pulumi|terraform|bicep)\/|Pulumi[^/]*\.ya?ml$|\.(bicep|tf|tfvars)$/i],
  ['pipelines', /(^|\/)(pipelines?|\.github\/workflows|\.azuredevops)\/|(^|\/)(azure-)?pipelines?[^/]*\.ya?ml$|(^|\/)pipeline-[^/]*\.ya?ml$/i],
  ['docs', /\.(md|txt|adoc|rst)$|(^|\/)docs?\/|(^|\/)(LICENSE|CODEOWNERS|\.editorconfig|\.gitignore|\.gitattributes)$/i],
  ['dependencies', /(^|\/)(Directory\.Packages\.props|Directory\.Build\.props|packages\.lock\.json|nuget\.config|global\.json|package\.json|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|requirements[^/]*\.txt|poetry\.lock|go\.(mod|sum)|pom\.xml|build\.gradle(\.kts)?)$|\.csproj$/i],
];
const byKind = {};
for (const f of context.changedFiles) {
  const kind = KINDS.find(([, re]) => re.test(f.path))?.[0] ?? 'code';
  (byKind[kind] ??= []).push(f.path);
}
const only = (...kinds) => Object.keys(byKind).every((k) => kinds.includes(k));
const listed = Object.entries(byKind).map(([k, v]) => `${k} (${v.length})`).join(', ');
context.testability = context.changedFiles.length === 0
  ? { verdict: 'nothing-to-test', reason: 'The PR changes no files.' }
  : only('tests', 'infrastructure', 'pipelines', 'docs')
    ? { verdict: 'nothing-to-test', reason: `The PR only changes ${listed}: nothing that runs differently.` }
    : only('tests', 'infrastructure', 'pipelines', 'docs', 'dependencies')
      ? { verdict: 'smoke', reason: `The PR only changes ${listed}: start it and make one simple call.` }
      : { verdict: 'full', reason: `The PR changes ${listed}.` };
context.testability.files = byKind;

// ---------- checkout ----------
const clone = opt('clone');
if (clone) {
  const dir = path.resolve(clone);
  const git = (...a) => spawnSync('git', a, { cwd: dir, encoding: 'utf8', windowsHide: true });
  const ok = (r) => r.status === 0;
  const notes = [];
  if (!fs.existsSync(path.join(dir, '.git'))) {
    const r = spawnSync('git', ['clone', '-q', pr.repository.remoteUrl, dir], { encoding: 'utf8', windowsHide: true });
    if (!ok(r)) throw new Error(`git clone failed: ${r.stderr}`);
    notes.push('cloned');
  }
  const branch = status === 'completed' ? context.pr.targetBranch : context.pr.sourceBranch;
  const fetched = git('fetch', '-q', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`);
  if (!ok(fetched)) throw new Error(`git fetch ${branch} failed: ${fetched.stderr}`);
  const expected = status === 'completed' ? `origin/${branch}` : context.pr.lastSourceCommit;
  const dirty = git('status', '--porcelain').stdout.trim() !== '';
  let testDir = dir;
  let switched = false;
  if (!dirty) {
    const exists = ok(git('rev-parse', '--verify', '-q', `refs/heads/${branch}`));
    const sw = exists ? git('switch', '-q', branch) : git('switch', '-q', '-c', branch, `origin/${branch}`);
    switched = ok(sw) && ok(git('merge', '--ff-only', '-q', `origin/${branch}`));
  }
  if (!switched) {
    const worktree = path.join(dir, '.test-pr', 'src');
    fs.mkdirSync(path.dirname(worktree), { recursive: true });
    if (fs.existsSync(worktree)) git('worktree', 'remove', '--force', worktree);
    const wt = git('worktree', 'add', '--detach', worktree, expected);
    if (!ok(wt)) throw new Error(`git worktree add failed: ${wt.stderr}`);
    testDir = worktree;
    notes.push(dirty ? 'the clone has uncommitted work: tested in a detached worktree' : 'the branch cannot fast-forward: tested in a detached worktree');
  }
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: testDir, encoding: 'utf8', windowsHide: true }).stdout.trim();
  const valid = status === 'completed'
    ? spawnSync('git', ['merge-base', '--is-ancestor', mergeCommit, 'HEAD'], { cwd: testDir, windowsHide: true }).status === 0
    : head === context.pr.lastSourceCommit;
  const ahead = status === 'completed' && valid
    ? Number(spawnSync('git', ['rev-list', '--count', `${mergeCommit}..HEAD`], { cwd: testDir, encoding: 'utf8', windowsHide: true }).stdout.trim())
    : 0;
  context.checkout = { dir: testDir, branch, head, valid, commitsAfterMerge: ahead, notes };
  // .test-pr never reaches a commit.
  const exclude = path.join(dir, '.git', 'info', 'exclude');
  const current = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '';
  if (!/^\.test-pr\/?$/m.test(current)) fs.appendFileSync(exclude, `${current && !current.endsWith('\n') ? '\n' : ''}.test-pr/\n`);

  // A run of another PR in the same clone leaves its cases, results and media behind, and the next
  // evidence would mix them in: move them to .test-pr/previous/<its PR>/ (the scaffold, the logs and
  // the process registry stay, they are rebuilt or reused).
  const testPr = path.join(dir, '.test-pr');
  const previousRun = path.join(testPr, 'run.json');
  const previousId = fs.existsSync(previousRun) ? (() => { try { return JSON.parse(fs.readFileSync(previousRun, 'utf8')).pr?.id; } catch { return 'unknown'; } })() : undefined;
  if (previousId !== undefined && String(previousId) !== String(id)) {
    const archive = path.join(testPr, 'previous', String(previousId));
    fs.mkdirSync(archive, { recursive: true });
    const keep = new Set(['e2e', 'logs', 'processes', 'previous', 'restore.md', 'src', 'base', 'pr.json']);
    const moved = [];
    for (const f of fs.readdirSync(testPr)) {
      if (keep.has(f)) continue;
      try { fs.renameSync(path.join(testPr, f), path.join(archive, f)); moved.push(f); } catch { /* in use: left in place */ }
    }
    // Hand-written specs of that run, not the shared ones setup copies.
    const specs = path.join(testPr, 'e2e', 'specs');
    const shared = /^(report|api-cases|ui-cases|event-cases|explore|login)\.spec\.ts$|^(swagger|event-driven)\.ts$/;
    if (fs.existsSync(specs)) {
      for (const f of fs.readdirSync(specs)) {
        if (shared.test(f)) continue;
        try { fs.renameSync(path.join(specs, f), path.join(archive, f)); moved.push(`e2e/specs/${f}`); } catch { /* in use */ }
      }
    }
    notes.push(`previous run of PR ${previousId} moved to .test-pr/previous/${previousId} (${moved.length} items)`);
  }
}

const json = JSON.stringify(context, null, 2);
if (opt('out')) { fs.mkdirSync(path.dirname(path.resolve(opt('out'))), { recursive: true }); fs.writeFileSync(opt('out'), json); }
console.log(json);
