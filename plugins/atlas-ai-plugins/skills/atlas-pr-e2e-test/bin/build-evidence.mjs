#!/usr/bin/env node
// Builds the evidence of a /test-pr run from .test-pr/cases.json and .test-pr/results/*.json.
//
//   node build-evidence.mjs <.test-pr dir>                  → media/, evidence.md, evidence.html, attachments.json, summary.json
//   node build-evidence.mjs <.test-pr dir> --urls urls.json → evidence.final.md with the attachment URLs filled in
//
// Inputs:  run.json       { pr: {id,title,url}, type, where, level, levelReason, chain, commit, environment,
//                           build: {status,url}, notes: [], findings: [{ severity: warning|info, text }] }
//          cases.json     { cases: [{ id, title, expected: [{what, where}], status?, reason?, trace? }] } (written by the skill)
//          results/*.json (written by fixtures.ts), results/shots/*.png
//          openapi-diff.md (optional, from openapi-diff.mjs)
// Outputs: media/<case>.webm, media/<case>.gif (ffmpeg, inline-friendly preview)
//          evidence.md    PR-ready Markdown with {{gif:<case>}}, {{video:<case>}}, {{shot:<file>}} placeholders
//          evidence.html  self-contained local report (also what the `report` Playwright project records)
//          attachments.json the files to attach, in order, with the placeholder each one fills
//          summary.json   counts and a one-line headline, for the short summary publish-evidence.mjs writes
//
// Every case of cases.json is in the evidence, recorded or not: a case without a recording keeps
// the status the skill gave it (blocked / not-run) and its reason, so a run always has a result.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ensureFfmpeg } from './ffmpeg.mjs';

const [, , dirArg, flag, urlsArg] = process.argv;
if (!dirArg) {
  console.error('usage: build-evidence.mjs <.test-pr dir> [--urls urls.json]');
  process.exit(2);
}
const dir = path.resolve(dirArg);
const read = (f, fallback) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : fallback);

if (flag === '--urls') {
  // Second pass: substitute the URLs the platform returned for each attachment.
  const urls = read(path.resolve(urlsArg), null);
  if (!urls) throw new Error(`cannot read ${urlsArg}`);
  let md = fs.readFileSync(path.join(dir, 'evidence.md'), 'utf8');
  md = md.replace(/\{\{(\w+):([^}]+)\}\}/g, (m, kind, key) => urls[`${kind}:${key}`] ?? m);
  const missing = [...md.matchAll(/\{\{(\w+):([^}]+)\}\}/g)].map((m) => m[0]);
  fs.writeFileSync(path.join(dir, 'evidence.final.md'), md);
  console.log(`evidence.final.md written (${md.length} chars)${missing.length ? `; unresolved: ${missing.join(', ')}` : ''}`);
  process.exit(missing.length ? 1 : 0);
}

const run = read(path.join(dir, 'run.json'), {});
const planned = read(path.join(dir, 'cases.json'), { cases: [] }).cases ?? [];
const resultsDir = path.join(dir, 'results');
const recorded = fs.existsSync(resultsDir)
  ? fs.readdirSync(resultsDir).filter((f) => f.endsWith('.json')).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      .map((f) => read(path.join(resultsDir, f)))
  : [];
// A PR with nothing that runs (pr-context's testability "nothing-to-test"): run.json →
// "nothingToTest": "<why>". The evidence says so, with the PR build, and nothing else.
if (run.nothingToTest && recorded.length === 0) {
  const today = new Date().toISOString().slice(0, 10);
  const build = run.build?.status ? ` · PR build: ${run.build.url ? `[${run.build.status}](${run.build.url})` : run.build.status}` : '';
  const headline = `ℹ️ **Nothing to test** · ${run.nothingToTest}${build}${run.commit ? ` · commit \`${String(run.commit).slice(0, 8)}\`` : ''} · ${today}`;
  const files = Object.entries(run.files ?? {}).map(([k, v]) => `- ${k}: ${v.map((f) => `\`${f}\``).join(', ')}`);
  const md = ['## Test evidence', '', headline, ...(files.length ? ['', 'Changed files:', ...files] : []), '',
    '<sub>Recorded with <code>/test-pr</code> (atlas-ai-plugins).</sub>', ''].join('\n');
  fs.writeFileSync(path.join(dir, 'evidence.md'), md);
  fs.writeFileSync(path.join(dir, 'evidence.html'), `<!doctype html><meta charset="utf-8"><title>Test evidence</title><pre>${md.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}</pre>`);
  fs.writeFileSync(path.join(dir, 'attachments.json'), '[]');
  fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({ icon: 'ℹ️', counts: { passed: 0, failed: 0, blocked: 0, notRun: 0, total: 0 }, headline, command: '/test-pr', needsAttention: false, leftovers: 0, cases: [] }, null, 2));
  console.log(`ℹ️ nothing to test · evidence.md (${md.length} chars)`);
  process.exit(0);
}
if (planned.length === 0 && recorded.length === 0) {
  console.error(`nothing to report: no cases in ${path.join(dir, 'cases.json')} and no results in ${resultsDir}`);
  process.exit(1);
}

// One entry per case: the recording when there is one, else the planned case with its status.
const byId = new Map(recorded.map((r) => [String(r.caseId), r]));
const fromPlan = (c) => ({
  caseId: String(c.id),
  title: `#${c.id} ${c.title}`,
  status: c.status === 'blocked' ? 'blocked' : 'not-run',
  reason: c.reason,
  trace: c.trace,
  expected: c.expected ?? [],
  entries: [],
  notes: {},
});
const results = [
  ...planned.map((c) => byId.get(String(c.id)) ?? fromPlan(c)),
  ...recorded.filter((r) => !planned.some((c) => String(c.id) === String(r.caseId))),
];

const media = path.join(dir, 'media');
fs.mkdirSync(media, { recursive: true });
// windowsHide everywhere: no console window flashes on the user's screen while evidence is built.
const HIDDEN = { windowsHide: true };
// The machine's ffmpeg, else a private copy installed once (ffmpeg.mjs): without it, no GIF or MP4.
const FFMPEG = ensureFfmpeg();
const hasFfmpeg = !!FFMPEG;

// A GIF above this size is retried smaller: PR pages load it inline.
const MAX_GIF_BYTES = 9 * 1024 * 1024;
// Widths tried in order for the slideshow preview, largest first.
const SLIDESHOW_WIDTHS = [960, 800, 640];
// [width, fps, speed-up] tried in order for the video fallback.
const VIDEO_GIF_ATTEMPTS = [[960, 6, 2], [800, 5, 3], [640, 4, 4]];
const STATUS_ICON = { passed: '✅', failed: '❌', blocked: '⚠️', 'not-run': '📝' };
const STATUS_TEXT = { passed: 'passed', failed: 'failed', blocked: 'blocked', 'not-run': 'not run' };

// Azure DevOps turns "#<number>" into a link to that work item. Case numbers are not work items,
// so a word joiner after "#" keeps the text as it reads without creating the link.
const noWorkItemLinks = (text) => String(text ?? '').replace(/#(?=\d)/g, '#⁠');
const isUsable = (result, out) => result?.status === 0 && fs.existsSync(out) && fs.statSync(out).size <= MAX_GIF_BYTES;

// Inline previews: a GIF renders in the PR page, a video only downloads.
// Preferred: a slideshow of the case's screenshots (one per step and check, each carrying its
// caption), so the preview shows every action and every ✅/❌ whatever the case lasted — event-
// driven cases spend most of their video waiting, and a sped-up clip would miss the result.
// Both builders delete `out` first and report success only for a GIF made in this call, so a
// re-recorded case whose ffmpeg run fails never ships the GIF of an earlier run.
function makeSlideshowGif(shots, out) {
  fs.rmSync(out, { force: true });
  const list = `${out}.frames.txt`;
  const lines = shots.flatMap((s, i) => [`file '${s.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`, `duration ${i === shots.length - 1 ? 4 : 2}`]);
  lines.push(`file '${shots.at(-1).replace(/\\/g, '/').replace(/'/g, "'\\''")}'`); // concat demuxer ignores the last duration otherwise
  fs.writeFileSync(list, lines.join('\n'));
  let made = false;
  for (const width of SLIDESHOW_WIDTHS) {
    const graph = `fps=2,scale=${width}:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128[p];[b][p]paletteuse=dither=bayer:bayer_scale=5`;
    const result = spawnSync(FFMPEG, ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-vf', graph, '-loop', '0', out], HIDDEN);
    if (isUsable(result, out)) {
      made = true;
      break;
    }
  }
  fs.rmSync(list, { force: true });
  if (!made) fs.rmSync(out, { force: true });
  return made;
}

// Fallback without screenshots: the video sped up, at most 45 s of output, retried smaller
// while above MAX_GIF_BYTES.
function makeGif(src, out) {
  fs.rmSync(out, { force: true });
  for (const [width, fps, speed] of VIDEO_GIF_ATTEMPTS) {
    const palette = `${out}.palette.png`;
    const filters = `setpts=PTS/${speed},fps=${fps},scale=${width}:-1:flags=lanczos`;
    const a = spawnSync(FFMPEG, ['-y', '-v', 'error', '-i', src, '-t', String(45 * speed), '-vf', `${filters},palettegen=stats_mode=diff`, palette], HIDDEN);
    const b = a.status === 0 && spawnSync(FFMPEG, ['-y', '-v', 'error', '-i', src, '-i', palette, '-t', String(45 * speed),
      '-lavfi', `${filters}[x];[x][1:v]paletteuse=dither=bayer:bayer_scale=5`, out], HIDDEN);
    fs.rmSync(palette, { force: true });
    if (b && isUsable(b, out)) return true;
  }
  fs.rmSync(out, { force: true });
  return false;
}

/** H.264 MP4 of a recording, which every PR platform and browser plays. */
function makeMp4(src, out) {
  fs.rmSync(out, { force: true });
  const result = spawnSync(FFMPEG, ['-y', '-v', 'error', '-i', src, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-tune', 'stillimage',
    '-pix_fmt', 'yuv420p', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-movflags', '+faststart', '-an', out], HIDDEN);
  return result.status === 0 && fs.existsSync(out);
}

const attachments = [];
for (const r of results) {
  r.media = {};
  r.keyShots = [];
  const shots = r.entries.map((e) => e.screenshot).filter((s) => s && fs.existsSync(s));
  if (r.video && fs.existsSync(r.video)) {
    const webm = path.join(media, `${r.caseId}.webm`);
    fs.copyFileSync(r.video, webm);
    r.media.video = webm;
    // PR platforms take MP4 attachments (Azure DevOps refuses .webm): attach an MP4 when ffmpeg can make one.
    const mp4 = path.join(media, `${r.caseId}.mp4`);
    if (hasFfmpeg && makeMp4(webm, mp4)) attachments.push({ placeholder: `video:${r.caseId}`, file: mp4 });
  }
  if (hasFfmpeg && (shots.length > 0 || r.media.video)) {
    const gif = path.join(media, `${r.caseId}.gif`);
    if (shots.length > 0 ? makeSlideshowGif(shots, gif) : makeGif(r.media.video, gif)) {
      r.media.gif = gif;
      attachments.unshift({ placeholder: `gif:${r.caseId}`, file: gif });
    }
  }
  // Screenshots worth attaching: every failed check, and the last screen check of the case.
  const checks = r.entries.filter((e) => e.kind === 'check');
  const keyShots = new Set(checks.filter((c) => !c.passed && c.screenshot).map((c) => c.screenshot));
  const lastScreen = [...checks].reverse().find((c) => c.where === 'screen' && c.screenshot);
  if (lastScreen) keyShots.add(lastScreen.screenshot);
  r.keyShots = [...keyShots].filter((s) => fs.existsSync(s));
  for (const s of r.keyShots) attachments.push({ placeholder: `shot:${path.basename(s)}`, file: s });
}

const count = (status) => results.filter((r) => r.status === status).length;
const counts = { passed: count('passed'), failed: count('failed'), blocked: count('blocked'), notRun: count('not-run'), total: results.length };
const icon = counts.failed > 0 ? '❌' : counts.passed === counts.total ? '✅' : '⚠️';
const tally = [
  counts.passed && `✅ ${counts.passed}`,
  counts.failed && `❌ ${counts.failed}`,
  counts.blocked && `⚠️ ${counts.blocked} blocked`,
  counts.notRun && `📝 ${counts.notRun} not run`,
].filter(Boolean).join(' · ');
const esc = (s) => noWorkItemLinks(s).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const command = ['/test-pr', run.where].filter(Boolean).map((f) => String(f).replace(/^--/, '')).join(' ');
const today = new Date().toISOString().slice(0, 10);
const headline = `${icon} **${counts.passed}/${counts.total} cases passed** (${tally}) · \`${command}\``
  + `${run.level ? ` · level ${run.level}` : ''}${run.environment ? ` · ${run.environment}` : ''}`
  + `${run.commit ? ` · commit \`${String(run.commit).slice(0, 8)}\`` : ''} · ${today}`;

// ---------- evidence.md (PR) ----------
const md = [];
md.push('## Test evidence', '');
md.push(headline);
const facts = [
  run.type && `Type: ${run.type}`,
  run.build?.status && `PR build: ${run.build.url ? `[${run.build.status}](${run.build.url})` : run.build.status}`,
  run.levelReason && `Why this level: ${esc(run.levelReason)}`,
].filter(Boolean);
if (facts.length) md.push('', facts.join(' · '));
if (run.chain) md.push('', `Chain: ${run.chain}`);
// Findings: what the run learnt beyond pass/fail (a gap in the chain, a pre-existing bug, a risk).
const findings = Array.isArray(run.findings) ? run.findings : [];
if (findings.length) {
  md.push('', '**Findings**', '');
  for (const f of findings) md.push(`- ${f.severity === 'warning' ? '⚠️' : 'ℹ️'} ${esc(f.text)}`);
}
md.push('');
for (const r of results) if (r.media.gif) md.push(`![${esc(r.title)}]({{gif:${r.caseId}}})`, '');
md.push('| Case | Description | Result | Checked |', '|------|-------------|--------|---------|');
for (const r of results) {
  const checks = r.entries.filter((e) => e.kind === 'check');
  const summary = checks.length
    ? checks.map((c) => `${c.passed ? '✅' : '❌'} ${esc(c.title)}${c.passed ? '' : ` — ${esc(c.detail).slice(0, 160)}`}`).join('<br>')
    : [
        ...(r.expected ?? []).map((e) => `▫️ ${esc(e.what)}${e.where ? ` (${esc(e.where)})` : ''}`),
        r.trace && `📍 implemented in \`${esc(r.trace)}\``,
        r.reason && `<i>${esc(r.reason)}</i>`,
      ].filter(Boolean).join('<br>');
  const video = r.media.video ? ` · [video]({{video:${r.caseId}}})` : '';
  md.push(`| ${esc(r.caseId)} | ${esc(r.title.replace(/^#?\w+\s*/, ''))}${video} | ${STATUS_ICON[r.status] ?? '❔'} ${STATUS_TEXT[r.status] ?? esc(r.status)} | ${summary || '—'} |`);
}
const shots = results.flatMap((r) => r.keyShots.map((s) => `[${path.basename(s)}]({{shot:${path.basename(s)}}})`));
if (shots.length) md.push('', `Screenshots: ${shots.join(' · ')}`);
const withNotes = results.filter((r) => Object.keys(r.notes ?? {}).length);
if (withNotes.length) {
  md.push('', 'Test data: ' + withNotes.map((r) => `Case ${r.caseId}: ${Object.entries(r.notes).map(([k, v]) => `${k} \`${esc(typeof v === 'string' ? v : JSON.stringify(v))}\``).join(', ')}`).join(' · '));
}
// Test data: what the run created (created.jsonl, written by fixtures.ts) and whether it is gone.
const ledgerFile = path.join(dir, 'created.jsonl');
const created = new Map();
if (fs.existsSync(ledgerFile)) {
  for (const line of fs.readFileSync(ledgerFile, 'utf8').split('\n').filter(Boolean)) {
    const e = JSON.parse(line);
    const key = `${e.marker}|${e.kind}|${e.id}`;
    if (e.deleted) { if (created.has(key)) created.get(key).deleted = e.deleted; } else created.set(key, e);
  }
}
const leftovers = [...created.values()].filter((r) => !r.deleted);
if (created.size) {
  md.push('', `Data created by this run: ${created.size}, deleted: ${created.size - leftovers.length}`
    + (leftovers.length ? ` · ⚠️ **left in DEV**: ${leftovers.map((r) => `${esc(r.kind)} \`${esc(r.id)}\``).join(', ')} (marker \`${esc(leftovers[0].marker)}\`)` : ' · nothing left'));
}
const contractFile = path.join(dir, 'openapi-diff.md');
if (fs.existsSync(contractFile)) md.push('', fs.readFileSync(contractFile, 'utf8').trim());
if (Array.isArray(run.notes) && run.notes.length) md.push('', `Notes: ${run.notes.map(esc).join(' · ')}`);
md.push('', '<sub>Recorded with <code>/test-pr</code> (atlas-ai-plugins).</sub>');
fs.writeFileSync(path.join(dir, 'evidence.md'), md.join('\n') + '\n');

// ---------- evidence.html (local) ----------
const h = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const rel = (p) => path.relative(dir, p).split(path.sep).join('/');
const rows = results.map((r) => `
  <section class="case ${h(r.status)}">
    <h2>${STATUS_ICON[r.status] ?? '❔'} ${h(r.title)}</h2>
    ${r.reason ? `<p class="reason">${h(STATUS_TEXT[r.status] ?? r.status)}: ${h(r.reason)}</p>` : ''}
    ${r.media.video ? `<video src="${h(rel(r.media.video))}" controls muted></video>` : ''}
    <table><thead><tr><th></th><th>What</th><th>Where</th><th>Detail</th></tr></thead><tbody>
    ${r.entries.map((e) => `<tr data-evidence-row class="${e.kind === 'check' ? (e.passed ? 'ok' : 'ko') : 'step'}">
      <td>${e.kind === 'step' ? '▶' : e.passed ? '✅' : '❌'}</td><td>${h(e.title)}</td><td>${e.kind === 'check' ? h(e.where) : 'action'}</td>
      <td>${e.detail ? `<pre>${h(e.detail)}</pre>` : ''}${e.screenshot ? `<a href="${h(rel(e.screenshot))}"><img src="${h(rel(e.screenshot))}" alt=""></a>` : ''}</td></tr>`).join('')}
    ${r.entries.length ? '' : (r.expected ?? []).map((e) => `<tr data-evidence-row class="step"><td>▫️</td><td>${h(e.what)}</td><td>${h(e.where)}</td><td></td></tr>`).join('')}
    </tbody></table>
    ${r.error ? `<pre class="error">${h(r.error)}</pre>` : ''}
  </section>`).join('');
fs.writeFileSync(path.join(dir, 'evidence.html'), `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Test evidence</title><style>
:root{--bg:#fff;--fg:#111827;--muted:#6b7280;--line:#e5e7eb;--ok:#047857;--ko:#b91c1c;--hl:#fef3c7}
@media (prefers-color-scheme:dark){:root{--bg:#111827;--fg:#f9fafb;--muted:#9ca3af;--line:#374151;--ok:#34d399;--ko:#f87171;--hl:#78350f}}
body{margin:0;padding:24px 16px;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,sans-serif}
main{max-width:1100px;margin:auto}h1{margin:0 0 4px}.meta,.reason{color:var(--muted)}.meta{margin-bottom:24px}
table{width:100%;border-collapse:collapse;margin:12px 0}td,th{border-bottom:1px solid var(--line);padding:6px 8px;text-align:left;vertical-align:top}
tr.ok td:first-child{color:var(--ok)}tr.ko td{color:var(--ko)}tr.focus{background:var(--hl);transition:background .2s}
img{max-width:320px;display:block;margin-top:6px;border:1px solid var(--line)}video{width:100%;max-width:1100px}
pre{white-space:pre-wrap;margin:0;font-size:13px}.error{color:var(--ko)}section{margin-bottom:40px}
</style></head><body><main>
<h1>${icon} ${h(run.pr?.title ?? 'Test evidence')}</h1>
<div class="meta">${run.pr?.url ? `<a href="${h(run.pr.url)}">PR ${h(run.pr.id)}</a> · ` : ''}${h(command)} · ${h(run.level ?? '')} · ${h(run.environment ?? '')} · ${h(tally)} · ${today}${run.chain ? `<br>Chain: ${h(run.chain)}` : ''}${run.levelReason ? `<br>Why this level: ${h(run.levelReason)}` : ''}</div>
${rows}
</main></body></html>`);

fs.writeFileSync(path.join(dir, 'attachments.json'), JSON.stringify(attachments, null, 2));
fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({ icon, counts, headline, command, needsAttention: counts.failed > 0 || counts.blocked > 0 || leftovers.length > 0 || findings.some((f) => f.severity === 'warning'), leftovers: leftovers.length,
  // One line per case, for the summary publish-evidence.mjs puts in the PR description.
  cases: results.map((r) => ({ id: String(r.caseId), title: r.title.replace(/^#?\w+\s*/, ''), status: r.status, icon: STATUS_ICON[r.status] ?? '❔', gif: !!r.media.gif })) }, null, 2));
// Characters, not bytes: the Azure DevOps description limit counts characters, and emoji take
// several bytes each.
const mdLength = md.join('\n').length;
console.log(`${tally} of ${counts.total} · evidence.md (${mdLength} chars before URLs) · evidence.html · ${attachments.length} attachments${hasFfmpeg ? '' : ' · ffmpeg missing: no GIF preview'}`);
