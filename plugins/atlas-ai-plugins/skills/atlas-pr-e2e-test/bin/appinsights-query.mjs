#!/usr/bin/env node
// Runs a KQL query on Application Insights through its REST API with your `az login`:
//
//   node appinsights-query.mjs <app id | component name> <query.kql>      (or --query "<kql>")
//                              [--json]
//
// The query comes from a file so it never goes through a shell: `|`, quotes, brackets and regexes
// stay as written (passing them to `az monitor app-insights query` breaks on Windows). Prints a
// table, or the rows as JSON with --json. Errors include the KQL message, e.g. a reserved word
// used as a column name (`kind`, `last`, `type`…: rename it).
import fs from 'node:fs';
import { appInsightsAppId, appInsightsQuery } from './azure-lib.mjs';

const args = process.argv.slice(2);
const at = args.indexOf('--query');
const target = args[0];
const source = at >= 0 ? null : args[1];
if (!target || (at < 0 && !source)) {
  console.error('usage: appinsights-query.mjs <app id | component name> <query.kql> | --query "<kql>" [--json]');
  process.exit(2);
}
const query = at >= 0 ? args[at + 1] : fs.readFileSync(source, 'utf8');
const appId = /^[0-9a-f-]{36}$/i.test(target) ? target : await appInsightsAppId(target);
if (!appId) {
  console.error(`no Application Insights resource named ${target} in the current subscription`);
  process.exit(1);
}
try {
  const { columns, rows } = await appInsightsQuery(appId, query);
  if (args.includes('--json')) {
    console.log(JSON.stringify(rows.map((r) => Object.fromEntries(columns.map((c, i) => [c, r[i]]))), null, 2));
  } else {
    console.log(columns.join('\t'));
    for (const r of rows) console.log(r.map((v) => (typeof v === 'object' ? JSON.stringify(v) : String(v ?? ''))).join('\t'));
  }
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
