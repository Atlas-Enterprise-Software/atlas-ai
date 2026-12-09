#!/usr/bin/env node
// Starts and stops the processes of a /test-pr run (an API, a BFF, the base commit, a Function host,
// Azurite…) so that each one is ready before a case drives it and is stopped with its whole tree.
//
//   node local.mjs start <name> --cwd <dir> (--ready <log regex> | --url <url>) [--timeout <s>] -- <command…>
//   node local.mjs stop [<name>]        stops one process tree, or every one this run started
//   node local.mjs status
//
// Logs go to <.test-pr>/logs/<name>.log and each process to <.test-pr>/processes/<name>.json, where
// <.test-pr> is $TEST_PR_DIR or ./.test-pr. `start` returns once the log matches --ready or --url
// answers (any HTTP status), and fails fast with the end of the log when the process exits first.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const READY_POLL_MS = 500;
const DEFAULT_TIMEOUT_S = 240;
const isWindows = process.platform === 'win32';
const testPr = path.resolve(process.env.TEST_PR_DIR ?? '.test-pr');
// One file per process, so processes started in parallel never overwrite each other's entry.
const registry = path.join(testPr, 'processes');
const entryFile = (name) => path.join(registry, `${name}.json`);
const load = () => (fs.existsSync(registry)
  ? Object.fromEntries(fs.readdirSync(registry).filter((f) => f.endsWith('.json'))
    .map((f) => [f.slice(0, -5), JSON.parse(fs.readFileSync(path.join(registry, f), 'utf8'))]))
  : {});
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const tail = (file, lines = 25) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/).slice(-lines).join('\n') : '');

function stopTree(pid) {
  if (!alive(pid)) return;
  if (isWindows) spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true });
  else { try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ } } }
}

const [action, ...rest] = process.argv.slice(2);

if (action === 'stop') {
  const all = load();
  const names = rest[0] ? [rest[0]] : Object.keys(all);
  for (const name of names) {
    if (!all[name]) continue;
    stopTree(all[name].pid);
    console.log(`stopped ${name} (pid ${all[name].pid})`);
    fs.rmSync(entryFile(name), { force: true });
  }
  process.exit(0);
}

if (action === 'status') {
  for (const [name, p] of Object.entries(load())) console.log(`${name}\t${alive(p.pid) ? 'running' : 'exited'}\tpid ${p.pid}\t${p.log}`);
  process.exit(0);
}

if (action !== 'start' || !rest[0]) {
  console.error('usage: local.mjs start <name> --cwd <dir> (--ready <regex> | --url <url>) [--timeout <s>] -- <command…> | stop [<name>] | status');
  process.exit(2);
}

const name = rest[0];
const dash = rest.indexOf('--');
const opts = rest.slice(1, dash < 0 ? undefined : dash);
const command = dash < 0 ? [] : rest.slice(dash + 1);
const opt = (k) => { const i = opts.indexOf(`--${k}`); return i >= 0 ? opts[i + 1] : undefined; };
const cwd = path.resolve(opt('cwd') ?? '.');
const ready = opt('ready') ? new RegExp(opt('ready'), 'm') : undefined;
const url = opt('url');
const timeoutMs = Number(opt('timeout') ?? DEFAULT_TIMEOUT_S) * 1000;
if (command.length === 0 || (!ready && !url)) {
  console.error('start needs a command after -- and --ready or --url');
  process.exit(2);
}

const previous = load()[name];
if (previous && alive(previous.pid)) stopTree(previous.pid); // a leftover of an earlier run holds the port
fs.mkdirSync(path.join(testPr, 'logs'), { recursive: true });
fs.mkdirSync(registry, { recursive: true });
const log = path.join(testPr, 'logs', `${name}.log`);
fs.writeFileSync(log, '');
// The shell writes the log itself, and resolves .cmd launchers (func, npx, azurite). The caller's shell
// has already removed its quotes: an argument with a space (C:\Program Files\…) is quoted again here.
const commandLine = command.map((a) => (/\s/.test(a) && !/^".*"$/.test(a) ? `"${a}"` : a)).join(' ');
const line = `${commandLine} > "${log}" 2>&1`;
const pid = isWindows ? startOnWindows(line, cwd) : startOnUnix(line, cwd);
fs.writeFileSync(entryFile(name), JSON.stringify({ pid, cwd, command: commandLine, log, startedAt: new Date().toISOString() }, null, 2));

/**
 * Windows: a hidden window of its own, through Start-Process. A child spawned detached by Node has
 * no console, and .NET apps then write nothing to their redirected output; one spawned attached
 * dies with the tool that launched it.
 */
function startOnWindows(commandLine, dir) {
  const script = [
    `$line = @'\n${commandLine}\n'@`,
    // /s and an outer pair of quotes: cmd strips exactly that pair, so a quoted executable (C:\Program Files\…) survives.
    `$p = Start-Process -FilePath cmd.exe -ArgumentList '/d', '/s', '/c', ('"' + $line + '"') -WorkingDirectory '${dir.replace(/'/g, "''")}' -WindowStyle Hidden -PassThru`,
    '$p.Id',
  ].join('\n');
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8', windowsHide: true });
  const started = Number(result.stdout.trim().split(/\s+/).pop());
  if (!started) {
    console.error(`could not start ${name}: ${result.stderr.slice(0, 400)}`);
    process.exit(1);
  }
  return started;
}

/** Elsewhere: detached in its own process group, so `stop` can end the whole tree. */
function startOnUnix(commandLine, dir) {
  const child = spawn(commandLine, { cwd: dir, shell: true, detached: true, stdio: 'ignore' });
  child.unref();
  return child.pid;
}

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'; // local development certificates
const started = Date.now();
while (Date.now() - started < timeoutMs) {
  if (ready && ready.test(fs.readFileSync(log, 'utf8'))) break;
  if (url && (await fetch(url, { redirect: 'manual' }).then(() => true, () => false))) break;
  if (!alive(pid)) {
    console.error(`${name} exited before it was ready. End of ${log}:\n${tail(log)}`);
    process.exit(1);
  }
  await new Promise((r) => setTimeout(r, READY_POLL_MS));
}
if (Date.now() - started >= timeoutMs) {
  console.error(`${name} not ready after ${timeoutMs / 1000}s. End of ${log}:\n${tail(log)}`);
  process.exit(1);
}
console.log(`${name} ready in ${Math.round((Date.now() - started) / 1000)}s (pid ${pid}, log ${log})`);
process.exit(0);
