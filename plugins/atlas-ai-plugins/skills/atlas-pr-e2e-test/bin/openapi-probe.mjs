#!/usr/bin/env node
// Reads what a run needs to know about an HTTP API before writing a single case, from the API
// itself: where its OpenAPI document and docs UI are, the headers every operation requires (Swagger
// UI refuses to send a request without them), its security schemes and health route — and, for a
// deployed copy, whether its data endpoints can be called without a key.
//
//   node openapi-probe.mjs <api url> [--deployed <url>] [--samples] [--out .test-pr/api.json]
//
// --samples also calls every GET without path parameters (lists) and keeps the first item's ids,
// codes and names: real test data for the cases, without exploring by hand. Reads only.
//
// Prints JSON. `deployed.needsKey: true` means: compare against the base commit run locally
// instead of hunting for the deployed app's key (see environments.md, "The base, side by side").
import fs from 'node:fs';

const DOC_PATHS = ['/swagger/v1/swagger.json', '/openapi/v1.json', '/swagger/v1/openapi.json', '/openapi.json', '/swagger.json'];
const UI_PATHS = ['/swagger/index.html', '/scalar/v1', '/scalar', '/swagger'];
const HEALTH_PATHS = ['/health', '/healthz', '/alive', '/hc', '/health/ready'];
const METHODS = ['get', 'put', 'post', 'delete', 'patch'];
const TIMEOUT_MS = 20_000;
const SAMPLE_TIMEOUT_MS = 5_000;

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'; // local development certificates
const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : undefined; };
const api = args[0]?.replace(/\/$/, '');
if (!api || api.startsWith('--')) {
  console.error('usage: openapi-probe.mjs <api url> [--deployed <url>] [--out file.json]');
  process.exit(2);
}

const status = (url, init = {}) => fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS), ...init })
  .then((r) => r.status, () => 0);
async function firstAnswering(base, paths, ok = (s) => s >= 200 && s < 400) {
  for (const p of paths) if (ok(await status(base + p))) return p;
  return null;
}
async function loadDoc(base) {
  for (const p of DOC_PATHS) {
    const doc = await fetch(base + p, { signal: AbortSignal.timeout(TIMEOUT_MS) }).then((r) => (r.ok ? r.json() : null), () => null);
    if (doc?.paths) return { path: p, doc };
  }
  return null;
}

const found = await loadDoc(api);
if (!found) {
  console.error(`no OpenAPI document at ${api} (tried ${DOC_PATHS.join(', ')})`);
  process.exit(1);
}
const { doc } = found;
const operations = Object.entries(doc.paths).flatMap(([p, item]) =>
  METHODS.filter((m) => item[m]).map((m) => ({ method: m.toUpperCase(), path: p, op: item[m], shared: item.parameters ?? [] })));

// Headers marked required, and on how many operations: those on most of them go in every call.
const headerUse = {};
for (const { op, shared } of operations) {
  for (const prm of [...shared, ...(op.parameters ?? [])]) {
    if (prm.in === 'header' && prm.required) headerUse[prm.name] = (headerUse[prm.name] ?? 0) + 1;
  }
}
const requiredHeaders = Object.entries(headerUse).sort((a, b) => b[1] - a[1])
  .map(([name, count]) => ({ name, operations: count, onMost: count >= operations.length / 2 }));

const result = {
  api,
  openApi: found.path,
  docsUi: await firstAnswering(api, UI_PATHS),
  health: await firstAnswering(api, HEALTH_PATHS),
  operations: operations.length,
  requiredHeaders,
  security: Object.entries(doc.components?.securitySchemes ?? {}).map(([k, s]) => ({ scheme: k, type: s.type, name: s.name, in: s.in })),
};

const deployedUrl = opt('deployed')?.replace(/\/$/, '');
if (deployedUrl) {
  // A GET without path parameters is the cheapest data call that shows whether a key is needed.
  const probe = operations.find((o) => o.method === 'GET' && !o.path.includes('{') && !/health|alive|metadata|version/i.test(o.path));
  const headers = Object.fromEntries(requiredHeaders.map((h) => [h.name, 'test-pr']));
  const code = probe ? await status(deployedUrl + probe.path, { headers }) : 0;
  result.deployed = {
    url: deployedUrl,
    openApi: (await loadDoc(deployedUrl))?.path ?? null,
    probe: probe ? `${probe.method} ${probe.path} → ${code || 'no answer'}` : 'no GET without parameters to probe',
    needsKey: code === 401 || code === 403,
  };
}

if (args.includes('--samples')) {
  const headers = Object.fromEntries(requiredHeaders.map((h) => [h.name, 'test-pr']));
  const lists = operations.filter((o) => o.method === 'GET' && !o.path.includes('{') && !/health|alive|metadata|version|swagger|openapi/i.test(o.path));
  // Required query parameters (a filter, a page size) are filled from the document: default,
  // example, or the first enum value. A list whose required parameter has none of them is skipped.
  const deref = (s) => (s?.$ref ? s.$ref.split('/').slice(1).reduce((n, k) => n?.[k], doc) : s) ?? {};
  const valueFor = (prm) => {
    const s = deref(prm.schema);
    return prm.example ?? s.default ?? s.example ?? s.enum?.[0] ?? (s.type === 'boolean' ? false : s.type === 'integer' ? 1 : undefined);
  };
  result.samples = {};
  await Promise.all(lists.map(async (o) => {
    const required = [...o.shared, ...(o.op.parameters ?? [])].filter((p) => p.in === 'query' && p.required);
    const query = Object.fromEntries(required.map((p) => [p.name, valueFor(p)]));
    if (Object.values(query).some((v) => v === undefined)) return;
    const qs = required.length ? `?${new URLSearchParams(query)}` : '';
    // 5 s per list: a list of thousands of records is not worth waiting for, the others are enough.
    const r = await fetch(api + o.path + qs, { headers, signal: AbortSignal.timeout(SAMPLE_TIMEOUT_MS) }).catch(() => null);
    if (!r?.ok) return;
    const body = await r.json().catch(() => null); // the body is read within the same 5 s signal
    const items = Array.isArray(body) ? body : Array.isArray(body?.items) ? body.items : Array.isArray(body?.data) ? body.data : null;
    const first = items?.[0] ?? (items ? null : body);
    if (!first || typeof first !== 'object') return;
    // Scalars only (ids, codes, names, flags): what a case puts in a path, a query or a body.
    const scalars = Object.fromEntries(Object.entries(first).filter(([, v]) => v !== null && typeof v !== 'object').slice(0, 12));
    result.samples[o.path + qs] = { count: items?.length ?? 1, first: scalars };
  }));
}

const json = JSON.stringify(result, null, 2);
if (opt('out')) fs.writeFileSync(opt('out'), json);
console.log(json);
