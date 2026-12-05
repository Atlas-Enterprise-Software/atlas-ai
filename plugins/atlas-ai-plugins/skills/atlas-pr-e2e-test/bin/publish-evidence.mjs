#!/usr/bin/env node
// Publishes the evidence of a /test-pr run to an Azure DevOps pull request, in one step:
// uploads the attachments, fills their URLs in, and puts the evidence where it fits.
//
//   node publish-evidence.mjs <.test-pr dir> --org <org> --project <project> --repo <repo> --pr <id> [--dry-run]
//
// Placement (one rule, the same every time):
//   - Active PR, and the current description plus the evidence fit LIMIT → in the description,
//     between START/END markers (an older "## Test evidence" section is replaced).
//   - Otherwise → in a PR comment, and the description gets a two-line summary linking to it
//     (when even that fits). Completed or abandoned PR → comment only.
//   - A re-run updates its own earlier comment and description block instead of adding new ones.
//   - The comment's thread is left Active, so it shows expanded on the PR's overview (Azure DevOps
//     collapses resolved threads): the author resolves it once read. --resolved posts it resolved.
//   - The description's summary is what a reviewer sees first: the headline, one row per case and
//     the first recording, then the link to the comment (shortened until it fits the limit).
// --dry-run prints where everything would go and posts nothing (what --no-publish uses).
//
// Needs build-evidence.mjs to have run (evidence.md, attachments.json, summary.json). Auth: the
// AZURE_DEVOPS_TOKEN (bearer) or AZURE_DEVOPS_EXT_PAT (PAT) environment variable, else `az login`
// — the token is requested for the organization's own tenant, whatever tenant `az` is set to.
// Refuses to post evidence that looks like it carries a secret.
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

// Azure DevOps rejects a PR description above this many characters.
const DESCRIPTION_LIMIT = 4000;
// URLs of uploaded attachments are about this long; used to size the evidence in a dry run.
const ATTACHMENT_URL_ESTIMATE = 200;
// The Azure DevOps resource (application) id that Entra ID issues tokens for.
const AZURE_DEVOPS_RESOURCE_ID = '499b84ac-1321-427f-aa17-267ca6975798';
const START = '<!-- test-pr:start -->';
const END = '<!-- test-pr:end -->';
const COMMENT_MARKER = '<!-- test-pr:evidence -->';
const THREAD_ACTIVE = 1;
const THREAD_CLOSED = 4;

const SECRET_PATTERNS = [
  [/AccountKey=[A-Za-z0-9+/=]{20,}/i, 'storage account key'],
  [/SharedAccess(Key|Signature)=[^;\s]{10,}/i, 'shared access key'],
  [/\b(Password|Pwd)\s*=\s*[^;\s'"]{3,}/i, 'password in a connection string'],
  [/\beyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,}/, 'JSON web token'],
  [/[?&](sig|code|key)=[A-Za-z0-9%+/=_-]{20,}/i, 'signed URL or function key'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'private key'],
  [/\b(ghp|gho|ghs|github_pat)_[A-Za-z0-9_]{20,}/, 'GitHub token'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'AWS access key'],
  [/\bxox[abpr]-[A-Za-z0-9-]{10,}/, 'Slack token'],
];

const args = process.argv.slice(2);
const dirArg = args[0]?.startsWith('--') ? undefined : args[0];
const opt = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : undefined;
};
const org = opt('org');
const project = opt('project');
const repo = opt('repo');
const prId = opt('pr');
const dryRun = args.includes('--dry-run');
if (!dirArg || !org || !project || !repo || !prId) {
  console.error('usage: publish-evidence.mjs <.test-pr dir> --org <org> --project <project> --repo <repo> --pr <id> [--dry-run]');
  process.exit(2);
}

const dir = path.resolve(dirArg);
const readText = (f) => fs.readFileSync(path.join(dir, f), 'utf8');
const readJson = (f) => JSON.parse(readText(f));
for (const f of ['evidence.md', 'attachments.json', 'summary.json']) {
  if (!fs.existsSync(path.join(dir, f))) {
    console.error(`${f} missing in ${dir}: run build-evidence.mjs first`);
    process.exit(2);
  }
}
const evidence = readText('evidence.md');
const attachments = readJson('attachments.json');
const summary = readJson('summary.json');

// ---------- secrets ----------
const leaks = SECRET_PATTERNS.filter(([re]) => re.test(evidence)).map(([, what]) => what);
if (leaks.length) {
  console.error(`refused: evidence.md looks like it carries a secret (${leaks.join(', ')}). Remove it and build the evidence again.`);
  process.exit(3);
}

// ---------- Azure DevOps REST ----------
const enc = encodeURIComponent;

/** The Entra tenant the organization lives in, from the header Azure DevOps sends without auth. */
async function organizationTenant() {
  const response = await fetch(`https://dev.azure.com/${enc(org)}/_apis/connectionData`, { redirect: 'manual' });
  const tenant = response.headers.get('x-vss-resourcetenant')?.split(',')[0]?.trim();
  return /^[0-9a-f-]{36}$/i.test(tenant ?? '') && tenant !== '00000000-0000-0000-0000-000000000000' ? tenant : undefined;
}

async function authHeader() {
  if (process.env.AZURE_DEVOPS_TOKEN) return `Bearer ${process.env.AZURE_DEVOPS_TOKEN}`;
  if (process.env.AZURE_DEVOPS_EXT_PAT) return `Basic ${Buffer.from(`:${process.env.AZURE_DEVOPS_EXT_PAT}`).toString('base64')}`;
  const tenant = await organizationTenant();
  // Every argument is a constant or a validated GUID, so the command line is safe to build.
  const command = `az account get-access-token --resource ${AZURE_DEVOPS_RESOURCE_ID}${tenant ? ` --tenant ${tenant}` : ''} --query accessToken -o tsv`;
  try {
    return `Bearer ${execSync(command, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim()}`;
  } catch {
    console.error(`no Azure DevOps token: run \`az login${tenant ? ` --tenant ${tenant}` : ''}\`, or set AZURE_DEVOPS_EXT_PAT`);
    process.exit(4);
  }
}
const auth = await authHeader();
const repoApi = `https://dev.azure.com/${enc(org)}/${enc(project)}/_apis/git/repositories/${enc(repo)}`;
const prApi = `${repoApi}/pullRequests/${prId}`;
const prWeb = `https://dev.azure.com/${enc(org)}/${enc(project)}/_git/${enc(repo)}/pullrequest/${prId}`;

async function call(method, url, body, contentType = 'application/json') {
  const sep = url.includes('?') ? '&' : '?';
  const response = await fetch(`${url}${sep}api-version=7.1`, {
    method,
    headers: { Authorization: auth, ...(body !== undefined ? { 'Content-Type': contentType } : {}) },
    body: body === undefined ? undefined : contentType === 'application/json' ? JSON.stringify(body) : body,
  });
  if (!response.ok) throw new Error(`${method} ${url}: ${response.status} ${(await response.text()).slice(0, 300)}`);
  // A rejected token gets a 203 with the sign-in page instead of a 401.
  if (!String(response.headers.get('content-type')).includes('json')) {
    throw new Error(`${method} ${url}: not signed in to this organization (got ${response.status} ${response.headers.get('content-type')})`);
  }
  const text = await response.text();
  return text ? JSON.parse(text) : {};
}

// ---------- placement ----------
/** The description without any earlier /test-pr evidence (marked block, or a legacy "## Test evidence" section). */
function withoutEvidence(description) {
  let d = description ?? '';
  const s = d.indexOf(START);
  const e = d.indexOf(END);
  if (s >= 0 && e > s) d = d.slice(0, s) + d.slice(e + END.length);
  const legacy = d.search(/^## Test evidence\s*$/m);
  if (legacy >= 0) {
    const rest = d.slice(legacy + 1);
    const next = rest.search(/^## /m);
    d = d.slice(0, legacy) + (next >= 0 ? rest.slice(next) : '');
  }
  return d.replace(/\n{3,}/g, '\n\n').trimEnd();
}
const block = (content) => `${START}\n${content.trim()}\n${END}`;
const join = (base, extra) => (base ? `${base}\n\n${extra}` : extra);
/** Headline, one row per case, the first recording and the link: as much of it as fits in `room`. */
function summaryBlock(link, urls, room) {
  const cases = summary.cases ?? [];
  const lead = cases.find((c) => c.gif && c.status === 'failed')
    ?? cases.find((c) => c.gif && c.status === 'passed' && !/contract/i.test(c.title));
  const gif = lead && urls[`gif:${lead.id}`] ? `![#${lead.id} ${lead.title}](${urls[`gif:${lead.id}`]})` : '';
  const more = `All recordings, videos and checks: [test evidence comment](${link})`;
  const table = (rows) => (rows ? ['| # | Case | Result |', '|---|------|--------|',
    ...cases.slice(0, rows).map((c) => `| ${c.id} | ${c.title.replaceAll('|', '\\|')} | ${c.icon} |`),
    ...(cases.length > rows ? [`| | … ${cases.length - rows} more in the comment | |`] : [])].join('\n') : '');
  for (const [withGif, rows] of [[true, cases.length], [false, cases.length], [false, 10], [false, 0]]) {
    const text = block(['## Test evidence', summary.headline, table(rows), withGif && gif, more].filter(Boolean).join('\n\n'));
    if (text.length <= room) return text;
  }
  return block(`## Test evidence\n\n${summary.headline}\n\n${more}`);
}

const pr = await call('GET', prApi);
const status = pr.status; // active | completed | abandoned
const base = withoutEvidence(pr.description);
const threads = (await call('GET', `${prApi}/threads`)).value ?? [];
const me = (await fetch(`https://dev.azure.com/${enc(org)}/_apis/connectionData`, { headers: { Authorization: auth } }).then((r) => r.json())).authenticatedUser?.id;
const ownThread = threads.find((t) => !t.isDeleted && t.comments?.[0] && !t.comments[0].isDeleted
  && String(t.comments[0].content ?? '').includes(COMMENT_MARKER) && t.comments[0].author?.id === me);

let final = evidence;
if (dryRun) {
  final = evidence.replace(/\{\{(\w+):([^}]+)\}\}/g, () => 'x'.repeat(ATTACHMENT_URL_ESTIMATE));
} else {
  const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 12);
  const urls = {};
  for (const { placeholder, file } of attachments) {
    const name = `testpr-${stamp}-${path.basename(file)}`;
    try {
      const uploaded = await call('POST', `${prApi}/attachments/${enc(name)}`, fs.readFileSync(file), 'application/octet-stream');
      urls[placeholder] = uploaded.url;
      console.log(`attached ${placeholder}`);
    } catch (error) {
      // One file the platform refuses (type, size) must not cost the rest of the evidence.
      console.warn(`not attached ${placeholder}: ${String(error.message).slice(0, 200)}`);
    }
  }
  fs.writeFileSync(path.join(dir, 'urls.json'), JSON.stringify(urls, null, 2));
  // Links whose file was not attached are dropped, so the evidence never shows a broken link.
  final = evidence
    .replace(/[ \t]*(?:·[ \t]*)?!?\[[^\]]*\]\(\{\{(\w+):([^}]+)\}\}\)/g, (m, kind, key) => (urls[`${kind}:${key}`] ? m : ''))
    .replace(/\{\{(\w+):([^}]+)\}\}/g, (m, kind, key) => urls[`${kind}:${key}`] ?? m)
    .replace(/\n{3,}/g, '\n\n');
  fs.writeFileSync(path.join(dir, 'evidence.final.md'), final);
}

const inDescription = status === 'active' && join(base, block(final)).length <= DESCRIPTION_LIMIT;
const threadStatus = args.includes('--resolved') ? THREAD_CLOSED : THREAD_ACTIVE;
const plan = {
  pr: prWeb,
  status,
  placement: inDescription ? 'description' : 'comment',
  comment: inDescription ? (ownThread ? 'earlier evidence comment marked as superseded' : 'none') : ownThread ? `update thread ${ownThread.id}` : 'new thread',
  threadStatus: inDescription ? undefined : threadStatus === THREAD_ACTIVE ? 'active' : 'closed',
  description: status !== 'active' ? 'unchanged (PR not active)' : inDescription ? 'evidence section' : 'summary (headline, cases, first recording) linking to the comment',
  evidenceChars: final.length,
  attachments: attachments.length,
};

if (dryRun) {
  console.log(JSON.stringify({ dryRun: true, ...plan }, null, 2));
  process.exit(0);
}

let threadId = ownThread?.id;
if (inDescription) {
  await call('PATCH', prApi, { description: join(base, block(final)) });
  if (ownThread) {
    await call('PATCH', `${prApi}/threads/${ownThread.id}/comments/${ownThread.comments[0].id}`,
      { content: `${COMMENT_MARKER}\n_Superseded: the latest test evidence is in the PR description._` });
    await call('PATCH', `${prApi}/threads/${ownThread.id}`, { status: THREAD_CLOSED });
  }
} else {
  const content = `${COMMENT_MARKER}\n${final}`;
  if (ownThread) {
    await call('PATCH', `${prApi}/threads/${ownThread.id}/comments/${ownThread.comments[0].id}`, { content });
    await call('PATCH', `${prApi}/threads/${ownThread.id}`, { status: threadStatus });
  } else {
    const created = await call('POST', `${prApi}/threads`, { comments: [{ parentCommentId: 0, content, commentType: 1 }], status: threadStatus });
    threadId = created.id;
  }
  if (status === 'active') {
    const link = `${prWeb}?discussionId=${threadId}`;
    const room = DESCRIPTION_LIMIT - (base ? base.length + 2 : 0);
    const urls = fs.existsSync(path.join(dir, 'urls.json')) ? readJson('urls.json') : {};
    const next = room > 200 ? join(base, summaryBlock(link, urls, room)) : base;
    if (next !== (pr.description ?? '').trimEnd()) await call('PATCH', prApi, { description: next });
  }
}

const where = inDescription ? prWeb : `${prWeb}?discussionId=${threadId}`;
fs.writeFileSync(path.join(dir, 'published.json'), JSON.stringify({ ...plan, threadId, url: where, at: new Date().toISOString() }, null, 2));
console.log(`published to the ${plan.placement}: ${where}`);
