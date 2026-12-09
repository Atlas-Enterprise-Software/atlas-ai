#!/usr/bin/env node
// What an event-driven run needs about an Azure Functions app, read from the repo (and from Azure
// for `--dev`), never assumed: its functions and triggers, queue/topic names, connections, port,
// whether it is Durable, and the "events" block for run.json.
//
// For a local run it also gives what starts the app as it is: the machine's Core Tools, checked against
// its .NET version (func-tools.mjs: never installs, says how to update), the settings that send Durable lifecycle
// notifications to a local sink instead of a dead address or the DEV topic, and the local.mjs commands.
//
//   node func-profile.mjs <repo dir> [--dev <function app name>] [--out .test-pr/func.json]
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { arm, findResource } from './azure-lib.mjs';
import { findFunc } from './func-tools.mjs';

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : undefined; };
const repo = path.resolve(args[0] && !args[0].startsWith('--') ? args[0] : '.');
const SKIP = /[\\/](bin|obj|node_modules|\.git|\.test-pr[^\\/]*)([\\/]|$)/;

const bin = path.dirname(fileURLToPath(import.meta.url));
// The run's folder: $TEST_PR_DIR, else the .test-pr the checkout lives in, else the repo's. Every start command
// exports it, so local.mjs (logs, registry), Azurite and the event spec all agree on it.
const testPr = process.env.TEST_PR_DIR ? path.resolve(process.env.TEST_PR_DIR)
  : repo.match(/^(.*[\\/]\.test-pr)(?:[\\/]|$)/)?.[1] ?? path.join(repo, '.test-pr');
// A fresh Azurite store per profile: no task hub, queue message or orchestration left by an earlier run.
const azuriteDir = path.join(testPr, 'azurite', new Date().toISOString().replace(/\D/g, '').slice(0, 14));

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    // Relative to the repo: the checkout under test may itself live in .test-pr/ (a worktree).
    if (SKIP.test(path.sep + path.relative(repo, p))) continue;
    if (e.isDirectory()) walk(p, out); else out.push(p);
  }
  return out;
}
/** JSON as the Functions host and launchSettings accept it: comments and trailing commas allowed. */
function readJson(f) {
  if (!fs.existsSync(f)) return null;
  const text = fs.readFileSync(f, 'utf8').replace(/^﻿/, '');
  let out = '';
  for (let i = 0, inString = false; i < text.length; i++) {
    const c = text[i];
    if (inString) { out += c; if (c === '\\') out += text[++i] ?? ''; else if (c === '"') inString = false; continue; }
    if (c === '"') { inString = true; out += c; continue; }
    if (c === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; out += '\n'; continue; }
    if (c === '/' && text[i + 1] === '*') { i = text.indexOf('*/', i + 2); if (i < 0) break; i++; continue; }
    out += c;
  }
  try { return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1')); } catch (error) { warnings.push(`${path.relative(repo, f)} could not be read: ${error.message}`); return null; }
}
const warnings = [];
/** A port free now, for the notification sink. */
const freePort = () => new Promise((resolve) => {
  const server = net.createServer().listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
});
/** The .NET major the project builds for: its csproj, else the nearest Directory.Build.props up to the repo. */
function dotnetMajor(csproj) {
  const tfm = (text) => text.match(/<TargetFrameworks?>\s*net(\d+)\.\d/)?.[1];
  let found = tfm(fs.readFileSync(csproj, 'utf8'));
  for (let d = path.dirname(csproj); !found; d = path.dirname(d)) {
    const props = path.join(d, 'Directory.Build.props');
    if (fs.existsSync(props)) found = tfm(fs.readFileSync(props, 'utf8'));
    if (path.relative(repo, d) === '' || path.dirname(d) === d) break;
  }
  return found ? Number(found) : null;
}

const files = walk(repo);
const csFiles = files.filter((f) => f.endsWith('.cs'));
const source = Object.fromEntries(csFiles.map((f) => [f, fs.readFileSync(f, 'utf8')]));
// const string Name = "value";  — to resolve trigger arguments written as constants.
const constants = {};
for (const text of Object.values(source)) {
  for (const m of text.matchAll(/const\s+string\s+(\w+)\s*=\s*"([^"]*)"/g)) constants[m[1]] = m[2];
}

const projects = files.filter((f) => f.endsWith('.csproj')).filter((f) => /AzureFunctionsVersion|Microsoft\.Azure\.Functions\.Worker/.test(fs.readFileSync(f, 'utf8')));
if (!projects.length) {
  console.error(`no Azure Functions project (.csproj with AzureFunctionsVersion or Functions.Worker) under ${repo}`);
  process.exit(1);
}

const result = { repo, apps: [] };
for (const csproj of projects) {
  const dir = path.dirname(csproj);
  const csprojText = fs.readFileSync(csproj, 'utf8');
  const settings = readJson(path.join(dir, 'local.settings.json')) ?? {};
  const values = settings.Values ?? {};
  // A setting value is only shown when it is an emulator address; anything else may be a secret.
  const safe = (v) => (typeof v === 'string' && /UseDevelopmentStorage=true|127\.0\.0\.1|localhost/i.test(v) ? v : undefined);
  const resolve = (arg) => {
    const a = (arg ?? '').trim();
    const literal = a.match(/^@?"([^"]*)"$/);
    const value = literal ? literal[1] : constants[a.split('.').pop()] ?? a;
    const setting = value.match(/^%(.+)%$/);
    return setting ? values[setting[1]] ?? value : value;
  };

  const launch = readJson(path.join(dir, 'Properties', 'launchSettings.json'));
  const portArg = Object.values(launch?.profiles ?? {}).map((p) => String(p.commandLineArgs ?? '').match(/--port\s+(\d+)/)?.[1]).find(Boolean);
  const port = portArg ?? settings.Host?.LocalHttpPort ?? null;

  const functions = [];
  for (const [file, text] of Object.entries(source)) {
    if (!file.startsWith(dir)) continue;
    const re = /\[Function\((?:nameof\((\w+)\)|"([^"]+)"|([\w.]+))\)\][\s\S]{0,600}?\[(\w+Trigger)(?:\(([^\]]*)\))?\]/g;
    for (const m of text.matchAll(re)) {
      const name = m[1] ?? m[2] ?? constants[m[3].split('.').pop()] ?? m[3];
      const trigger = m[4];
      const parts = (m[5] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      const positional = parts.filter((p) => !/^\w+\s*=/.test(p));
      const named = Object.fromEntries(parts.filter((p) => /^\w+\s*=/.test(p)).map((p) => p.split(/\s*=\s*/)));
      const connectionSetting = named.Connection ? resolve(named.Connection) : undefined;
      functions.push({
        name, trigger, file: path.relative(repo, file).replace(/\\/g, '/'),
        ...(positional[0] && trigger !== 'HttpTrigger' && trigger !== 'TimerTrigger' ? { source: resolve(positional[0]) } : {}),
        ...(connectionSetting ? { connectionSetting, connection: safe(values[connectionSetting]) ?? `(local.settings.json: ${connectionSetting})` } : {}),
      });
    }
  }

  // Durable when the code uses it: the package may be referenced from a shared props file.
  const appSource = Object.entries(source).filter(([f]) => f.startsWith(dir)).map(([, t]) => t).join('\n');
  const durable = /DurableTask/.test(csprojText) || /\b(DurableTaskClient|DurableClient|OrchestrationTrigger|EntityTrigger)\b/.test(appSource);
  const app = {
    project: path.relative(repo, dir).replace(/\\/g, '/'),
    port, portFrom: portArg ? 'Properties/launchSettings.json' : settings.Host?.LocalHttpPort ? 'local.settings.json Host.LocalHttpPort' : null,
    durable, storage: safe(values.AzureWebJobsStorage) ?? (values.AzureWebJobsStorage ? '(local.settings.json: AzureWebJobsStorage)' : null),
    functions,
  };

  // A storage connection that is not the emulator would make a local run use a shared account.
  for (const key of ['AzureWebJobsStorage', ...new Set(functions.map((f) => f.connectionSetting).filter(Boolean))]) {
    const value = values[key];
    if (typeof value === 'string' && value && !safe(value) && /AccountName=|core\.windows\.net|__/.test(value + key)) {
      warnings.push(`${app.project}: ${key} in local.settings.json is not the emulator; locally, override it with UseDevelopmentStorage=true (environment variable) so the run never uses a shared storage account`);
    }
  }
  if (!fs.existsSync(path.join(dir, 'local.settings.json'))) {
    warnings.push(`${app.project}: no local.settings.json (usually git-ignored): storage and queues locally are Azurite (UseDevelopmentStorage=true); the other settings come from the app's configuration source`);
  }

  // Example events the repo already carries: request files (.http / .rest) with one block per call,
  // matched to a function by its webhook (functionName=<fn>) or its name in the block's title.
  const examples = [];
  for (const file of files.filter((f) => /\.(http|rest)$/i.test(f))) {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    lines.forEach((line, i) => {
      if (!line.startsWith('###')) return;
      const next = lines.findIndex((l, j) => j > i && l.startsWith('###'));
      const block = lines.slice(i, next < 0 ? undefined : next).join('\n');
      if (!/functionName=|"eventType"/.test(block)) return; // a query or a health call, not an event
      const fn = block.match(/functionName=(\w+)/)?.[1] ?? functions.find((f) => line.includes(f.name))?.name;
      if (fn) examples.push({ function: fn, file: path.relative(repo, file).replace(/\\/g, '/'), line: i + 1, title: line.replace(/^#+\s*/, '') });
    });
  }
  app.examples = examples;

  // The "events" block for run.json, one per trigger the spec can deliver to.
  const name = path.basename(dir); // the app's local.mjs name, and so its log
  const local = port ? `http://localhost:${port}` : '<pass --port to func start and use it here>';
  app.events = functions.filter((f) => ['QueueTrigger', 'EventGridTrigger'].includes(f.trigger)).map((f) => ({
    function: f.name,
    events: {
      function: f.name,
      send: f.trigger === 'QueueTrigger' ? { queue: f.source, connection: f.connection } : { eventGridFunction: f.name, app: local },
      log: `logs/${name}.log`, // relative to TEST_PR_DIR, as app.start names it
      handled: `Executed 'Functions\\.${f.name}'`,
      ...(durable ? { durable: local } : {}),
    },
  }));
  // How to start it locally, as it is: Core Tools for its .NET version, Azurite, and the Durable
  // lifecycle notifications (required by the host when host.json declares them) sent to a local sink.
  app.dotnet = dotnetMajor(csproj);
  const func = findFunc({ dotnet: app.dotnet });
  if (func.error) warnings.push(`${app.project}: ${func.error}`);
  const env = {};
  const durableTask = readJson(path.join(dir, 'host.json'))?.extensions?.durableTask;
  // Storage on Azurite: the host's, the task hub's and the queue triggers'. Names keep their dots;
  // a ':' becomes '__', which .NET configuration reads back as ':'.
  const storage = ['AzureWebJobsStorage', durableTask?.storageProvider?.connectionName, durableTask?.storageProvider?.connectionStringName,
    ...functions.filter((f) => f.trigger === 'QueueTrigger' || f.trigger === 'BlobTrigger').map((f) => f.connectionSetting)];
  for (const key of new Set(storage.filter(Boolean))) env[key.replace(/:/g, '__')] = 'UseDevelopmentStorage=true';
  const notify = durableTask?.notifications?.eventGrid;
  let sink;
  if (notify) {
    const sinkPort = await freePort();
    const sinkUrl = `http://127.0.0.1:${sinkPort}/api/events`;
    const prefix = 'AzureFunctionsJobHost__extensions__durableTask__notifications__eventGrid__';
    env[`${prefix}topicEndpoint`] = sinkUrl;
    env[`${prefix}publishRetryCount`] = '0';
    const topicSetting = String(notify.topicEndpoint ?? '').match(/^%(.+)%$/)?.[1];
    if (topicSetting) env[topicSetting] = sinkUrl;
    if (notify.keySettingName) env[notify.keySettingName] = 'local-sink';
    sink = `node "${path.join(bin, 'event-sink.mjs')}" ${sinkPort}`;
    app.notifications = { sink: sinkUrl, note: 'Durable lifecycle notifications go to a local sink answering 200 at once: never a dead address (each orchestration waits ~100 s) nor the DEV topic (its subscribers)' };
  }
  // `env` takes names a shell assignment cannot (dots), in bash and Git Bash alike. TEST_PR_DIR on every
  // command, so local.mjs writes the logs where the event spec reads them.
  const localMjs = `env "TEST_PR_DIR=${testPr}" node "${path.join(bin, 'local.mjs')}"`;
  const envLine = Object.keys(env).length ? `env ${Object.entries(env).map(([k, v]) => `"${k}=${v}"`).join(' ')}` : '';
  app.start = {
    func: func.path ?? null, funcVersion: func.version ?? null, ...(func.error ? { funcError: func.error } : {}),
    testPrDir: testPr, // export it when running the specs too
    env,
    // Launched in parallel; the app last, with the environment above (bash syntax).
    commands: [
      `${localMjs} start azurite --ready "Azurite Table service is successfully listening" -- npx --yes azurite --silent --location "${azuriteDir}" --skipApiVersionCheck`,
      ...(sink ? [`${localMjs} start notifications --url ${app.notifications.sink.replace('/api/events', '/')} -- ${sink}`] : []),
      `${envLine ? `${envLine} ` : ''}${localMjs} start ${name} --cwd "${dir}" --ready "Host lock lease acquired" --timeout 300 -- "${func.path ?? 'func'}" start${port ? ` --port ${port}` : ''}`,
    ],
  };
  result.apps.push(app);
}

// --dev: the deployed app, from Azure, for `dev` runs (handled = its App Insights requests).
const devName = opt('dev');
if (devName) {
  const site = await findResource(devName, 'microsoft.web/sites');
  const details = site ? (await arm('GET', `${site.id}?api-version=2023-12-01`)).body : null;
  const insights = await findResource(devName, 'microsoft.insights/components');
  result.dev = {
    name: devName,
    url: details?.properties?.defaultHostName ? `https://${details.properties.defaultHostName}` : null,
    appInsights: insights?.name ?? null,
    // In run.json for a dev run: "appInsights" (+ "function") instead of "log"/"handled", and the app URL for Event Grid and Durable.
    note: insights ? undefined : 'no App Insights component with the app\'s name: find it with azure-access.mjs --appinsights or the APPLICATIONINSIGHTS_CONNECTION_STRING setting',
  };
}

if (warnings.length) result.warnings = warnings;
const json = JSON.stringify(result, null, 2);
if (opt('out')) fs.writeFileSync(opt('out'), json);
console.log(json);
