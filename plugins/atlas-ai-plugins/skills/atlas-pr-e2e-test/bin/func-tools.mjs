#!/usr/bin/env node
// The Azure Functions Core Tools the machine already has: TEST_PR_FUNC, else `func` on the PATH.
// Nothing is installed. When it is too old for the app's .NET version, say so before anything starts,
// with the command that updates it, instead of finding out from a failed host start.
//
//   import { findFunc } from './func-tools.mjs';
//   const func = findFunc({ dotnet: 10 });   // { path, version } or { error, version? }
//
//   node func-tools.mjs [--dotnet <major>]   → prints that JSON
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Lowest Core Tools seen running an isolated app of that .NET major (4.7.0 and 4.8.0 fail on .NET 10:
// "Could not load file or assembly 'Microsoft.Extensions.Options, Version=10.0.0.0'").
const MIN_FOR_DOTNET = { 10: '4.16.1' };
const UPDATE = {
  win32: 'winget upgrade Microsoft.Azure.FunctionsCoreTools',
  darwin: 'brew upgrade azure-functions-core-tools@4',
  linux: 'sudo apt-get install --only-upgrade azure-functions-core-tools-4',
}[process.platform] ?? 'https://learn.microsoft.com/azure/azure-functions/functions-run-local';

const cmp = (a, b) => {
  const pa = a.split('.').map(Number); const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
};
const versionOf = (cmd) => {
  // `func` on the PATH may be a .cmd launcher, which needs a shell; the command is ours.
  const r = spawnSync(`"${cmd}" --version`, { shell: true, encoding: 'utf8', windowsHide: true, timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] });
  return r.status === 0 ? (r.stdout.match(/\d+\.\d+\.\d+/)?.[0] ?? null) : null;
};

/** The machine's Core Tools for an app of that .NET major, or why it cannot run it. Never installs. */
export function findFunc({ dotnet } = {}) {
  const cmd = process.env.TEST_PR_FUNC || 'func';
  const version = versionOf(cmd);
  if (!version) return { error: `Azure Functions Core Tools not found (func). Install them: ${UPDATE.replace(/install --only-upgrade|upgrade/, 'install')}` };
  const min = MIN_FOR_DOTNET[dotnet];
  if (min && cmp(version, min) < 0) {
    return { path: cmd, version, error: `Core Tools ${version} cannot run a .NET ${dotnet} app (needs ${min} or later). Update them: ${UPDATE}` };
  }
  return { path: cmd, version };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf('--dotnet');
  const result = findFunc({ dotnet: i > 0 ? Number(process.argv[i + 1]) : undefined });
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.error ? 1 : 0);
}
