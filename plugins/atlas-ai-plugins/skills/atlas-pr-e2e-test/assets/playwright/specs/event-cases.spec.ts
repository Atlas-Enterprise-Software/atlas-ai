// Data-driven event cases: every case of cases.json with an `event` is delivered to the component,
// waited on until handled (its log locally, App Insights in DEV) and checked. The run.json "events"
// block comes from bin/func-profile.mjs; format in references/recording.md, "Event-driven components".
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { test, expect, uniqueMarker } from '../fixtures';
import { DurableFunctions, eventGridEvent, livePanel, postEventGridToFunction, sendQueueMessage } from './event-driven';

interface EventsConfig {
  function?: string;
  send: { queue?: string; connection?: string; eventGridFunction?: string; app?: string };
  log?: string;
  handled?: string;
  appInsights?: string;
  durable?: string;
  instanceId?: string;
}
interface Case {
  id: string; title: string;
  event?: { type: string; subject?: string; data: unknown };
  expect?: { orchestration?: string; log?: string; withinMs?: number };
}

const dir = process.env.TEST_PR_DIR!;
const read = (f: string, fallback: any) => (fs.existsSync(path.join(dir, f)) ? JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) : fallback);
const config: EventsConfig | undefined = read('run.json', {}).events;
const cases: Case[] = config ? (read('cases.json', { cases: [] }).cases as Case[]).filter((c) => c.event) : [];
const logFile = config?.log ? path.join(dir, config.log) : undefined;
const logSize = () => (logFile && fs.existsSync(logFile) ? fs.statSync(logFile).size : 0);
const logSince = (offset: number) => {
  if (!logFile || !fs.existsSync(logFile)) return '';
  const buffer = fs.readFileSync(logFile);
  return buffer.subarray(Math.min(offset, buffer.length)).toString('utf8');
};
const relevant = (text: string, extra?: string) => text.split(/\r?\n/)
  .filter((l) => /Executing|Executed|warn|fail|error|exception|ignor|filter/i.test(l) || (extra && new RegExp(extra, 'i').test(l)))
  .map((l) => l.replace(/^\[[^\]]+\]\s*/, '').slice(0, 220)).slice(-14).join('\n') || '(no lines)';

/** The function's requests in App Insights since `from` (DEV: the deployed app writes no local log). */
async function appInsightsRequests(from: Date): Promise<string> {
  const { appInsightsAppId, appInsightsQuery } = await import('./azure-lib.mjs');
  const appId = await appInsightsAppId(config!.appInsights!);
  if (!appId) throw new Error(`App Insights component ${config!.appInsights} not found`);
  const since = new Date(from.getTime() - 5_000).toISOString();
  const table = await appInsightsQuery(appId, `requests | where timestamp > datetime(${since}) and name == '${config!.function}' | project timestamp, success, resultCode | order by timestamp asc | take 5`);
  const rows: unknown[][] = table?.rows ?? [];
  return rows.length ? rows.map((r) => (table.columns as string[]).map((c, i) => `${c}: ${r[i]}`).join(' · ')).join('\n') : '';
}

test.beforeAll(() => {
  if (!cases.length) return;
  if (!config!.send?.queue && !config!.send?.eventGridFunction) throw new Error('run.json events.send needs a queue or an eventGridFunction (bin/func-profile.mjs)');
  if (!config!.handled && !config!.appInsights) throw new Error('run.json events needs "handled" (local log) or "appInsights" + "function" (DEV)');
});

for (const c of cases) {
  test(`#${c.id} ${c.title}`, { tag: '@serial' }, async ({ page, evidence }) => {
    const eventId = randomUUID();
    const fill = (value: unknown) => JSON.parse(JSON.stringify(value)
      .replace(/\{\{eventId\}\}/g, eventId).replace(/\{\{now\}\}/g, new Date().toISOString()).replace(/\{\{marker\}\}/g, uniqueMarker()));
    const { event } = eventGridEvent(c.event!.type, fill(c.event!.data));
    Object.assign(event, { id: eventId, subject: c.event!.subject ?? c.event!.type });
    const want = c.expect ?? {};
    const within = want.withinMs ?? (config!.appInsights ? 5 * 60_000 : 30_000);
    const where = config!.send.queue ? `queue ${config!.send.queue}` : `function ${config!.send.eventGridFunction}`;

    const offset = logSize();
    const sentAt = new Date();
    await evidence.step(`Deliver ${c.event!.type} to ${where}`, async () => {
      if (config!.send.queue) await sendQueueMessage(config!.send.queue, event, config!.send.connection!);
      else await postEventGridToFunction(config!.send.eventGridFunction!, [event], config!.send.app!);
      await livePanel(page, `${c.event!.type} → ${where}`, `Event ${eventId}`, [{ h: 'Event sent', body: event }]);
    });

    // Handled: the line that closes one event in the local log, or the function's request in App Insights.
    let handledBy = '';
    await expect.poll(async () => {
      handledBy = config!.appInsights ? await appInsightsRequests(sentAt) : logSince(offset);
      return config!.appInsights ? !!handledBy : new RegExp(config!.handled!).test(handledBy);
    }, { timeout: within, intervals: [1_000, 2_000, 5_000, 15_000], message: `not handled within ${within / 1000} s` }).toBe(true);

    const durable = config!.durable ? new DurableFunctions(config!.durable) : undefined;
    const instanceId = config!.instanceId?.replace(/\{\{eventId\}\}/g, eventId);
    // Without an instanceId template, the orchestrations created since the send (the local hub is the run's own).
    const created = durable && !instanceId ? await durable.instancesSince(sentAt) : [];
    const instance = durable && instanceId ? await durable.instance(instanceId) : created[0];
    const sections: { h: string; body: unknown; ok?: boolean }[] = [
      { h: 'Event sent', body: event },
      config!.appInsights
        ? { h: `App Insights requests (${config!.appInsights})`, body: handledBy }
        : { h: `Log while handling it (${path.basename(logFile ?? 'log')})`, body: relevant(handledBy, want.log) },
    ];
    if (durable) sections.push({ h: `Orchestration ${instanceId ?? 'created since the send'}`, body: instance ? { instanceId: instance.instanceId, name: instance.name, runtimeStatus: instance.runtimeStatus, createdTime: instance.createdTime } : 'none' });
    await evidence.step('What the component did', async () => {
      await livePanel(page, `${c.event!.type} → ${where}`, `Event ${eventId}`, sections);
    });

    if (want.orchestration && durable) {
      const expected = want.orchestration;
      await evidence.check(expected === 'none' ? 'No orchestration started' : `Orchestration ${expected}`, 'downstream', async () => {
        if (expected === 'none') {
          expect(await durable.reachable(), 'the Durable HTTP API does not answer: "none" would prove nothing').toBe(true);
          expect(instance, `orchestration ${instance?.instanceId} was created`).toBeFalsy();
        } else if (expected === 'started') expect(instance, `no orchestration ${instanceId ?? 'since the send'}`).toBeTruthy();
        else expect((await durable.settle(instance?.instanceId ?? instanceId!, within))?.runtimeStatus).toBe(expected);
        return { instanceId: instance?.instanceId ?? instanceId, runtimeStatus: instance?.runtimeStatus ?? 'none' };
      }, { mark: { target: page.locator('section').last(), label: instance ? `orchestration: ${instance.runtimeStatus}` : 'orchestration: none' } });
    }
    if (want.log && !config!.appInsights) {
      await evidence.check(`Log shows /${want.log}/`, 'downstream', async () => {
        expect(handledBy).toMatch(new RegExp(want.log!, 'i'));
        return { matched: true };
      }, { mark: { target: page.locator('section').nth(1), label: 'log line found' } });
    }
  });
}
