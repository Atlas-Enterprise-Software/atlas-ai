#!/usr/bin/env node
// Answers, in one pass and before any case is written, what this developer can do with the Azure
// resources a run would touch, and who else would receive what it publishes. The run then picks
// `dev`, `local`, static or a question in its first minute, instead of finding out half-way.
//
//   node azure-access.mjs [--storage <account>]… [--eventgrid <topic> | <domain>/<topic>]…
//                         [--appinsights <component>]… [--functionapp <app>]… [--out access.json]
//
// Names come from the repository (provisioning files, settings) or the cached profile. Every check
// is a read: effective permissions as Azure reports them (groups included), event subscriptions,
// and one tiny App Insights query. Nothing is sent, created or changed.
import fs from 'node:fs';
import { allows, appInsightsQuery, arm, findResource, permissions } from './azure-lib.mjs';

const args = process.argv.slice(2);
const all = (flag) => args.flatMap((a, i) => (a === `--${flag}` && args[i + 1] ? [args[i + 1]] : []));
const out = all('out')[0];
const report = { storage: [], eventGrid: [], appInsights: [], functionApps: [], decisions: [] };
const decide = (text) => report.decisions.push(text);

const QUEUE_READ = 'Microsoft.Storage/storageAccounts/queueServices/queues/messages/read';
const QUEUE_SEND = 'Microsoft.Storage/storageAccounts/queueServices/queues/messages/add/action';
const LIST_KEYS = 'Microsoft.Storage/storageAccounts/listkeys/action';
const EG_SEND = 'Microsoft.EventGrid/events/send/action';
const SETTINGS_READ = 'Microsoft.Web/sites/config/list/action';

for (const name of all('storage')) {
  const resource = await findResource(name, 'Microsoft.Storage/storageAccounts');
  if (!resource) { report.storage.push({ name, found: false }); continue; }
  const perms = await permissions(resource.id);
  const entry = {
    name,
    found: true,
    canReadMessages: allows(perms, QUEUE_READ, true),
    canSendMessages: allows(perms, QUEUE_SEND, true),
    canListKeys: allows(perms, LIST_KEYS),
  };
  report.storage.push(entry);
  if (!entry.canSendMessages) {
    decide(`${name}: no permission to send queue messages with your login (needs the "Storage Queue Data Message Sender" role). `
      + 'A queue-triggered function there cannot be driven in `dev`: run it `local` on an emulator queue, or ask for the role.');
  }
}

for (const spec of all('eventgrid')) {
  const [first, topic] = spec.split('/');
  const domain = topic ? await findResource(first, 'Microsoft.EventGrid/domains') : null;
  const standalone = topic ? null : await findResource(first, 'Microsoft.EventGrid/topics');
  const resource = domain ?? standalone;
  if (!resource) { report.eventGrid.push({ topic: spec, found: false }); continue; }
  const topicId = domain ? `${domain.id}/topics/${topic}` : standalone.id;
  const perms = await permissions(resource.id);
  const subs = await arm('GET', `${topicId}/providers/Microsoft.EventGrid/eventSubscriptions?api-version=2022-06-15`);
  const subscribers = (subs.body.value ?? []).map((s) => ({
    name: s.name,
    destination: s.properties?.destination?.endpointType,
    target: (s.properties?.destination?.properties?.queueName
      ?? s.properties?.destination?.properties?.resourceId?.split('/').slice(-3).join('/') ?? '').toString(),
    eventTypes: s.properties?.filter?.includedEventTypes ?? 'all',
  }));
  report.eventGrid.push({ topic: spec, found: true, exists: subs.status !== 404, canPublish: allows(perms, EG_SEND, true), subscribers });
  if (subs.status === 404) decide(`${spec}: the topic does not exist in this environment.`);
  else if (subscribers.length === 0) decide(`${spec}: no subscribers — what is published there reaches nobody (no shared change).`);
  else decide(`${spec}: ${subscribers.length} subscriber(s) (${subscribers.map((s) => s.name).join(', ')}) — anything published there, `
    + 'by the test or by the component under test, reaches all of them: a shared DEV change (rule 2) that needs its own yes. '
    + 'To drive a component, use its own queue or webhook rather than a topic it subscribes to.');
}

for (const name of all('appinsights')) {
  const resource = await findResource(name, 'microsoft.insights/components');
  if (!resource) { report.appInsights.push({ name, found: false }); continue; }
  const details = await arm('GET', `${resource.id}?api-version=2020-02-02`);
  const appId = details.body.properties?.AppId;
  let canQuery = false;
  let error;
  try { await appInsightsQuery(appId, 'requests | take 1 | project timestamp'); canQuery = true; } catch (e) { error = e.message; }
  report.appInsights.push({ name, found: true, appId, canQuery, ...(error ? { error } : {}) });
  if (!canQuery) decide(`${name}: App Insights cannot be queried with your login — downstream checks there are not possible.`);
}

for (const name of all('functionapp')) {
  const resource = await findResource(name, 'Microsoft.Web/sites');
  if (!resource) { report.functionApps.push({ name, found: false }); continue; }
  const perms = await permissions(resource.id);
  report.functionApps.push({ name, found: true, canReadSettings: allows(perms, SETTINGS_READ) });
}

const json = JSON.stringify(report, null, 2);
if (out) fs.writeFileSync(out, json);
console.log(json);
