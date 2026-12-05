// Senders for event-driven components (Storage queue, Event Grid, Service Bus), the Durable
// Functions HTTP API and a live panel for the video. Every URL, queue and connection comes from the
// caller (run.json, filled from bin/func-profile.mjs): nothing here assumes a port or an emulator.
// The Azure SDKs are loaded only by the sender that needs them.
import { randomUUID } from 'node:crypto';
import { expect, type Page } from '@playwright/test';

const required = (value: string | undefined, what: string) => {
  if (!value) throw new Error(`${what} missing: take it from the repo with bin/func-profile.mjs and put it in run.json`);
  return value;
};

/** Puts `body` on a Storage queue as the publisher would (Base64, the Functions default). */
export async function sendQueueMessage(queueName: string, body: unknown, connectionString: string) {
  const { QueueClient } = await import('@azure/storage-queue');
  const queue = new QueueClient(required(connectionString, 'queue connection'), required(queueName, 'queue name'));
  await queue.createIfNotExists();
  await queue.sendMessage(Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)).toString('base64'));
}

/** POSTs Event Grid events to one function's webhook, so only that function receives them (DEV: its eventgrid_extension key). */
export async function postEventGridToFunction(functionName: string, events: unknown[], appUrl: string, systemKey?: string) {
  const key = systemKey ? `&code=${encodeURIComponent(systemKey)}` : '';
  const url = `${required(appUrl, 'function app URL').replace(/\/$/, '')}/runtime/webhooks/EventGrid?functionName=${encodeURIComponent(functionName)}${key}`;
  const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'aeg-event-type': 'Notification' }, body: JSON.stringify(events) });
  if (!response.ok) throw new Error(`Event Grid webhook answered ${response.status}: ${await response.text()}`);
}

/** Sends to a Service Bus queue or topic (needs @azure/service-bus). A DEV namespace is a shared change (rule 2). */
export async function sendServiceBusMessage(
  connectionString: string,
  queueOrTopic: string,
  body: unknown,
  options: { subject?: string; applicationProperties?: Record<string, string | number | boolean>; messageId?: string } = {},
) {
  const { ServiceBusClient } = await import('@azure/service-bus');
  const client = new ServiceBusClient(connectionString);
  try {
    await client.createSender(queueOrTopic).sendMessages({ body, contentType: 'application/json', ...options });
  } finally {
    await client.close();
  }
}

/** An Event Grid envelope around `data`, the payload exactly as the publisher serializes it. */
export function eventGridEvent(eventType: string, data: unknown, topic = '/test-pr') {
  const id = randomUUID();
  return { id, event: { id, subject: eventType, eventType, dataVersion: '1.0.0', metadataVersion: '1', eventTime: new Date().toISOString(), topic, data } };
}

/** The Durable Functions HTTP API of an app (DEV: pass its durabletask_extension key as `code`). Reads only. */
export class DurableFunctions {
  private readonly baseUrl: string;

  constructor(appUrl: string, private readonly options: { code?: string; taskHub?: string; connection?: string } = {}) {
    this.baseUrl = `${required(appUrl, 'function app URL').replace(/\/$/, '')}/runtime/webhooks/durabletask`;
  }

  private url(path: string, query: Record<string, string | undefined> = {}) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries({ ...query, taskHub: this.options.taskHub, connection: this.options.connection, code: this.options.code })) {
      if (v !== undefined) q.set(k, v);
    }
    const qs = q.toString();
    return `${this.baseUrl}${path}${qs ? `?${qs}` : ''}`;
  }

  /** Whether the API answers at all: a "no orchestration" result means nothing otherwise. */
  async reachable(): Promise<boolean> {
    return fetch(this.url('/instances', { top: '1' })).then((r) => r.ok, () => false);
  }

  async instance(instanceId: string): Promise<any | null> {
    const r = await fetch(this.url(`/instances/${encodeURIComponent(instanceId)}`, { showInput: 'true' }));
    return r.ok ? r.json() : null;
  }

  /** Instances created since `from`, newest first, optionally by id prefix or status. */
  async instancesSince(from: Date, filter: { instanceIdPrefix?: string; runtimeStatus?: string[] } = {}): Promise<any[]> {
    const r = await fetch(this.url('/instances', {
      createdTimeFrom: from.toISOString(), instanceIdPrefix: filter.instanceIdPrefix,
      runtimeStatus: filter.runtimeStatus?.join(','), showInput: 'true', top: '100',
    }));
    if (!r.ok) throw new Error(`Durable HTTP API answered ${r.status}: ${await r.text()}`);
    const list: any[] = await r.json();
    return list.sort((a, b) => String(b.createdTime).localeCompare(String(a.createdTime)));
  }

  async entity(name: string, key: string): Promise<any | null> {
    const r = await fetch(this.url(`/entities/${encodeURIComponent(name)}/${encodeURIComponent(key)}`));
    if (!r.ok) return null;
    const body: any = await r.json();
    return body?.state ?? body;
  }

  /** Waits for a terminal state and returns the instance (check customStatus too). */
  async settle(instanceId: string, timeoutMs = 8 * 60_000): Promise<any> {
    let last: any = null;
    await expect.poll(async () => (last = await this.instance(instanceId))?.runtimeStatus,
      { timeout: timeoutMs, intervals: [3_000] }).toMatch(/^(Completed|Failed|Terminated|Canceled)$/);
    return last;
  }
}

/** Renders what was sent and what came back, in large type; the record project films it. */
export async function livePanel(page: Page, title: string, subtitle: string, sections: { h: string; body: unknown; ok?: boolean }[]) {
  const esc = (s: string) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]!));
  await page.setContent(`<!doctype html><meta charset="utf-8"><title>${esc(title)}</title><style>
  body{margin:0;padding:24px 28px 80px;font:17px/1.45 system-ui,sans-serif;background:#0f172a;color:#e2e8f0}
  h1{font-size:24px;margin:0 0 4px}.sub{color:#94a3b8;margin-bottom:18px}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(420px,1fr));gap:14px}
  section{background:#1e293b;border-radius:10px;padding:12px 14px;border-left:4px solid #475569}
  section.ok{border-left-color:#22c55e}section.ko{border-left-color:#ef4444}
  h2{font-size:14px;margin:0 0 8px;color:#cbd5e1;text-transform:uppercase;letter-spacing:.04em}
  pre{margin:0;white-space:pre-wrap;word-break:break-word;font:15px/1.5 ui-monospace,Consolas,monospace}</style>
  <h1>${esc(title)}</h1><div class="sub">${esc(subtitle)}</div>
  <div class="grid">${sections.map((s) => `<section class="${s.ok === undefined ? '' : s.ok ? 'ok' : 'ko'}"><h2>${esc(s.h)}</h2><pre>${esc(typeof s.body === 'string' ? s.body : JSON.stringify(s.body, null, 2))}</pre></section>`).join('')}</div>`);
}
