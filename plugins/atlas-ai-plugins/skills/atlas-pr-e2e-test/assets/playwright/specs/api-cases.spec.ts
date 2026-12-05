// Data-driven API cases: every case of cases.json with a `call` (or `contract`) is sent through the
// API's Swagger UI, checked on the real answer and, for reads, compared with the base. Writes run
// once; creates and deletes go through the run's ledger. Format: references/recording.md, "APIs and BFFs".
import fs from 'node:fs';
import path from 'node:path';
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { test, expect, uniqueMarker, trackCreated, trackDeleted, assertCreatedByThisRun } from '../fixtures';
import { SwaggerUi, SwaggerValueNotOffered } from './swagger';
import { livePanel } from './event-driven';

interface Call { method: string; path: string; params?: Record<string, string>; query?: Record<string, string>; body?: unknown }
interface Expect { status?: number; sameAsBase?: boolean; fields?: Record<string, string> }
/** A record the call creates: where its id is in the answer, and the call that deletes it ({id} is filled in). */
interface Creates { kind: string; idFrom: string; cleanup?: Call }
interface Deletes { kind: string; idFrom: string }
interface Case { id: string; title: string; call?: Call; expect?: Expect; contract?: boolean; parallel?: boolean; creates?: Creates; deletes?: Deletes }
interface ApiConfig { url: string; base?: string; docs?: string; headers?: Record<string, string>; mask?: string[]; ignore?: string[] }

const dir = process.env.TEST_PR_DIR!;
const read = (f: string, fallback: any) => (fs.existsSync(path.join(dir, f)) ? JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) : fallback);
// Runs without an "api" block in run.json (a UI, a function) have no cases here.
const api: ApiConfig = read('run.json', {}).api ?? { url: '' };
const cases: Case[] = api.url ? (read('cases.json', { cases: [] }).cases as Case[]).filter((c) => c.call || c.contract) : [];
const MASKED = '«masked»';
const IGNORED = new Set(['traceId', ...(api.ignore ?? [])]);

/** Replaces the value of every masked field, at any depth. */
const maskJson = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(maskJson);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, api.mask?.includes(k) ? MASKED : maskJson(v)]));
  }
  return value;
};
/** Drops the fields that differ per request (trace ids…) before two answers are compared. */
const stable = (value: unknown) => JSON.parse(JSON.stringify(value ?? null, (k, v) => (IGNORED.has(k) ? undefined : v)));
/** Values at a dotted path where `[]` walks every item of an array: "lines[].sku". */
const valuesAt = (value: any, dotted: string): unknown[] => dotted.split('.').reduce<unknown[]>((acc, seg) => {
  const key = seg.replace(/\[\]$/, '');
  const next = acc.map((v: any) => (key ? v?.[key] : v)).filter((v) => v !== undefined);
  return seg.endsWith('[]') ? next.flatMap((v) => (Array.isArray(v) ? v : [])) : next;
}, [value]);

async function send(request: APIRequestContext, base: string, call: Call) {
  const route = call.path.replace(/\{(\w+)\}/g, (_, k) => encodeURIComponent(call.params?.[k] ?? ''));
  const query = call.query && Object.keys(call.query).length ? `?${new URLSearchParams(call.query)}` : '';
  const response = await request.fetch(`${base}${route}${query}`, {
    method: call.method, headers: api.headers, data: call.body ?? undefined, ignoreHTTPSErrors: true,
  });
  const text = await response.text();
  let json: unknown;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: response.status(), json };
}

async function maskOnTheWire(page: Page) {
  if (!api.mask?.length) return;
  await page.route(`${api.url}/**`, async (route) => {
    // The docs UI and the OpenAPI document stay untouched: a masked schema property breaks Swagger UI.
    if (/swagger|openapi|scalar/i.test(new URL(route.request().url()).pathname)) return route.continue();
    const response = await route.fetch();
    if (!/json/i.test(response.headers()['content-type'] ?? '')) return route.fulfill({ response });
    const text = await response.text();
    let body = text;
    try { body = JSON.stringify(maskJson(JSON.parse(text))); } catch { /* not JSON: leave it */ }
    await route.fulfill({ response, body });
  });
}

const READ_VERB = /\/(search|query|find|list|get|validate|preview|calculate|count|check|export)[\w-]*$/i;
const WRITE_VERB = /create|update|delete|remove|cancel|book|set|add|insert|save|send|publish|confirm|complete|close|open|block|enable|disable|import|reschedule/i;

/** A call that cannot change data: GET/HEAD, a POST named as a read, or a request expected to be rejected. */
function readOnly(c: Case): boolean {
  if (c.contract) return true;
  if (c.creates || c.deletes) return false;
  const method = c.call!.method.toUpperCase();
  const last = c.call!.path.split('?')[0].replace(/\/$/, '');
  if (method === 'GET' || method === 'HEAD') return true;
  if (method === 'POST' && READ_VERB.test(last) && !WRITE_VERB.test(last.split('/').pop() ?? '')) return true;
  const status = c.expect?.status;
  return status !== undefined && status >= 400 && status < 500; // rejected before anything is written
}
/** Whether the case can run at the same time as others without either seeing the other's data. */
const parallelSafe = (c: Case) => c.parallel ?? readOnly(c);

/** Replaces {{marker}} in every string of the call with this case's unique marker. */
const withMarker = <T>(value: T, marker: string): T => JSON.parse(JSON.stringify(value ?? null).replace(/\{\{marker\}\}/g, marker));

for (const c of cases) {
  test(`#${c.id} ${c.title}`, { tag: parallelSafe(c) ? '@parallel' : '@serial' }, async ({ page, evidence, request }) => {
    if (c.contract) {
      const diff = fs.readFileSync(path.join(dir, 'openapi-diff.md'), 'utf8').trim();
      await evidence.step('Compare the OpenAPI documents of the base and of the PR', async () => {
        await livePanel(page, 'Contract: base vs PR', 'bin/openapi-diff.mjs', [{ h: 'openapi-diff', body: diff, ok: !/⚠️/.test(diff) }]);
      });
      await evidence.check('No breaking contract changes', 'http', async () => {
        expect(diff).not.toMatch(/⚠️/);
        return diff.split('\n')[0];
      }, { mark: { target: page.locator('section').first(), label: diff.split('\n')[0].replace(/\*\*/g, '') } });
      return;
    }

    const marker = uniqueMarker();
    const call = withMarker(c.call!, marker);
    /** An id from the answer ("id") or from the call itself ("call.params.orderId"). */
    const idOf = (from: string, answer: unknown) =>
      (from.startsWith('call.') ? valuesAt(call, from.slice(5)) : valuesAt(answer, from)).map(String)[0];
    const deletedId = c.deletes ? idOf(c.deletes.idFrom, null) : undefined;
    if (c.deletes) assertCreatedByThisRun(c.deletes.kind, deletedId ?? '(no id)');
    const want = c.expect ?? {};
    const reads = readOnly(c);
    const label = `${call.method} ${call.path}`;
    await maskOnTheWire(page);
    let statusTarget: Locator;
    let bodyTarget: Locator;
    // A read may be repeated (Swagger UI, the real answer, the base); a write runs exactly once.
    let pr: { status: number; json: unknown };
    // Swagger UI cannot send a value its document does not offer (an enum name it lists as a number,
    // an invalid value a case is about): such a case is sent directly and shown in a live panel.
    let viaSwagger = !!api.docs?.includes('swagger');
    let swagger: SwaggerUi | undefined;
    let op: Awaited<ReturnType<SwaggerUi['prepare']>> | undefined;
    if (viaSwagger) {
      swagger = new SwaggerUi(page, `${api.url}${api.docs}`);
      await evidence.step('Open the PR\'s Swagger UI', async () => { await swagger!.open(); });
      op = await swagger.prepare(call.method, call.path);
      try {
        await swagger.fill(op.operation, { params: { ...call.params, ...call.query, ...api.headers }, body: call.body ?? undefined });
      } catch (error) {
        if (!(error instanceof SwaggerValueNotOffered)) throw error;
        viaSwagger = false;
        evidence.note('sent directly', error.message);
      }
    }
    if (viaSwagger && swagger && op) {
      let shown: Awaited<ReturnType<SwaggerUi['execute']>>;
      await evidence.step(label, async () => { shown = await swagger!.execute(op!.operation); },
        { mark: { target: op.executeButton, label } });
      statusTarget = shown!.statusCell;
      bodyTarget = shown!.bodyCell;
      pr = reads ? await send(request, api.url, call) : { status: shown!.status, json: shown!.json };
    } else {
      pr = await send(request, api.url, call);
      const answer = pr;
      await evidence.step(label, async () => {
        await livePanel(page, label, `PR at ${api.url}`, [
          { h: 'Request', body: { ...call, headers: Object.keys(api.headers ?? {}) } },
          { h: `Response ${answer.status}`, body: maskJson(answer.json) },
        ]);
      });
      statusTarget = page.locator('section h2').nth(1);
      bodyTarget = page.locator('section').nth(1);
    }

    // What the case created goes in the run's ledger at once, so clean-up deletes it and only it.
    const createdId = c.creates && (!c.creates.idFrom.startsWith('call.') || pr.status < 300)
      ? idOf(c.creates.idFrom, pr.json) : undefined;
    if (c.deletes && deletedId && pr.status < 300) trackDeleted(c.deletes.kind, deletedId);
    if (c.creates && createdId) {
      trackCreated(c.creates.kind, createdId, c.id);
      evidence.note(`created ${c.creates.kind}`, `${createdId} (${marker})`);
    }
    try {
      if (want.status !== undefined) {
        await evidence.check(`PR answers ${want.status}`, 'http', async () => {
          expect(pr.status).toBe(want.status);
          return { status: pr.status };
        }, { mark: [{ target: statusTarget, label: `PR: ${pr.status}` }] });
      }
      for (const [field, pattern] of Object.entries(want.fields ?? {})) {
        const values = valuesAt(pr.json, field).map(String);
        await evidence.check(`${field} matches ${pattern}`, 'http', async () => {
          expect(values.length, `no value at ${field}`).toBeGreaterThan(0);
          expect(values.filter((v) => !new RegExp(pattern).test(v))).toEqual([]);
          return { values: values.length };
        }, { mark: [{ target: bodyTarget, label: `${field}: ${values.length} value${values.length === 1 ? '' : 's'} match` }] });
      }
      if (want.sameAsBase && api.base && reads) {
        const base = await send(request, api.base, call);
        await evidence.check('Same status and body as the base', 'http', async () => {
          expect(pr.status).toBe(base.status);
          expect(stable(pr.json)).toEqual(stable(base.json));
          return { base: base.status, pr: pr.status };
        }, { mark: [{ target: bodyTarget, label: `identical to the base (${base.status})` }] });
      }
    } finally {
      if (c.creates?.cleanup && createdId) {
        const cleanup = { ...c.creates.cleanup, params: { ...c.creates.cleanup.params, id: createdId } };
        assertCreatedByThisRun(c.creates.kind, createdId);
        const removed = await send(request, api.url, withMarker(cleanup, marker));
        await evidence.check(`Clean-up: ${c.creates.kind} ${createdId} deleted`, 'http', async () => {
          expect(removed.status).toBeLessThan(300);
          trackDeleted(c.creates!.kind, createdId);
          return { status: removed.status };
        });
      }
    }
  });
}
