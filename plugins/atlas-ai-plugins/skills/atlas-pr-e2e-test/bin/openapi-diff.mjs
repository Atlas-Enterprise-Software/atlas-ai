#!/usr/bin/env node
// Compares two OpenAPI 3 documents — the base (what DEV or main serves) and the PR's — and lists
// what changed for a caller, breaking changes first. The result goes in the PR evidence, and each
// breaking change is worth a case of its own.
//
//   node openapi-diff.mjs <base: file | URL> <pr: file | URL> [--out .test-pr/openapi-diff.md]
//
// Breaking: an operation removed; a parameter removed, added as required or made required; a new
// required request-body property; a response property removed; a type changed; a success status
// code removed. Everything else is listed as a change. Exit code: 0, also when there are changes.
import fs from 'node:fs';

const MAX_DEPTH = 4; // how deep $refs and nested properties are followed
const METHODS = ['get', 'put', 'post', 'delete', 'patch', 'options', 'head'];

const args = process.argv.slice(2);
const outAt = args.indexOf('--out');
const out = outAt >= 0 ? args[outAt + 1] : undefined;
const [baseArg, headArg] = args.filter((a, i) => !a.startsWith('--') && (outAt < 0 || i !== outAt + 1));
if (!baseArg || !headArg) {
  console.error('usage: openapi-diff.mjs <base file|URL> <pr file|URL> [--out file.md]');
  process.exit(2);
}

// Local runs serve development certificates; only then is certificate checking relaxed.
if ([baseArg, headArg].some((a) => /^https:\/\/(localhost|127\.0\.0\.1)(:|\/)/.test(a))) process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

async function load(source) {
  const text = /^https?:\/\//.test(source)
    ? await fetch(source).then((r) => {
        if (!r.ok) throw new Error(`${source}: ${r.status}`);
        return r.text();
      })
    : fs.readFileSync(source, 'utf8');
  const doc = JSON.parse(text);
  if (!String(doc.openapi ?? '').startsWith('3')) throw new Error(`${source}: only OpenAPI 3 documents are compared`);
  return doc;
}

/** Resolves local $refs and returns { type, properties: {name: schema}, required: Set, items }. */
function resolve(doc, schema, depth = 0, seen = new Set()) {
  if (!schema || depth > MAX_DEPTH) return {};
  if (schema.$ref) {
    if (seen.has(schema.$ref)) return { type: 'object', ref: schema.$ref };
    const target = schema.$ref.replace(/^#\//, '').split('/').reduce((o, k) => o?.[k.replace(/~1/g, '/').replace(/~0/g, '~')], doc);
    return resolve(doc, target, depth + 1, new Set([...seen, schema.$ref]));
  }
  const parts = schema.allOf ?? (schema.oneOf || schema.anyOf ? [] : null);
  if (parts) {
    const merged = { type: 'object', properties: {}, required: new Set() };
    for (const p of parts) {
      const r = resolve(doc, p, depth + 1, seen);
      Object.assign(merged.properties, r.properties ?? {});
      for (const q of r.required ?? []) merged.required.add(q);
    }
    return merged;
  }
  return {
    type: schema.type ?? (schema.properties ? 'object' : undefined),
    format: schema.format,
    nullable: schema.nullable,
    properties: Object.fromEntries(Object.entries(schema.properties ?? {}).map(([k, v]) => [k, { raw: v }])),
    required: new Set(schema.required ?? []),
    items: schema.items ? { raw: schema.items } : undefined,
    seen,
    depth,
  };
}

const typeOf = (s) => [s.type, s.format].filter(Boolean).join(':') || undefined;

/** Compares two schemas; `request` decides which side of a change breaks callers. */
function compareSchema(baseDoc, headDoc, b, h, where, request, findings, depth = 0, visited = new Set()) {
  // A schema already being compared higher up (a recursive model) is not walked again.
  const ref = b?.$ref ?? h?.$ref;
  if (ref) {
    if (visited.has(ref)) return;
    visited = new Set([...visited, ref]);
  }
  const bs = resolve(baseDoc, b);
  const hs = resolve(headDoc, h);
  if (typeOf(bs) && typeOf(hs) && typeOf(bs) !== typeOf(hs)) {
    findings.push({ breaking: true, text: `${where}: type ${typeOf(bs)} → ${typeOf(hs)}` });
    return;
  }
  if (depth >= MAX_DEPTH) return;
  if (bs.items || hs.items) compareSchema(baseDoc, headDoc, bs.items?.raw, hs.items?.raw, `${where}[]`, request, findings, depth + 1, visited);
  const names = new Set([...Object.keys(bs.properties ?? {}), ...Object.keys(hs.properties ?? {})]);
  for (const name of names) {
    const inBase = bs.properties?.[name];
    const inHead = hs.properties?.[name];
    const at = `${where}.${name}`;
    if (inBase && !inHead) findings.push({ breaking: !request, text: `${at} removed` });
    else if (!inBase && inHead) findings.push({ breaking: request && hs.required.has(name), text: `${at} added${hs.required.has(name) ? ' (required)' : ''}` });
    else {
      if (request && hs.required.has(name) && !bs.required.has(name)) findings.push({ breaking: true, text: `${at} is now required` });
      compareSchema(baseDoc, headDoc, inBase.raw, inHead.raw, at, request, findings, depth + 1, visited);
    }
  }
}

const jsonSchema = (op) => {
  const content = op?.content ?? {};
  return (content['application/json'] ?? Object.values(content)[0])?.schema;
};
const params = (pathItem, op) => {
  const all = [...(pathItem.parameters ?? []), ...(op.parameters ?? [])];
  return new Map(all.map((p) => [`${p.in}:${p.name}`, p]));
};

const [baseDoc, headDoc] = await Promise.all([load(baseArg), load(headArg)]);
const findings = [];
const ops = (doc) => Object.entries(doc.paths ?? {}).flatMap(([p, item]) =>
  METHODS.filter((m) => item[m]).map((m) => ({ key: `${m.toUpperCase()} ${p}`, item, op: item[m] })));
const baseOps = new Map(ops(baseDoc).map((o) => [o.key, o]));
const headOps = new Map(ops(headDoc).map((o) => [o.key, o]));

for (const [key] of baseOps) if (!headOps.has(key)) findings.push({ breaking: true, text: `\`${key}\` removed` });
for (const [key] of headOps) if (!baseOps.has(key)) findings.push({ breaking: false, text: `\`${key}\` added` });

for (const [key, h] of headOps) {
  const b = baseOps.get(key);
  if (!b) continue;
  const op = `\`${key}\``;
  const bp = params(b.item, b.op);
  const hp = params(h.item, h.op);
  for (const [k, p] of bp) if (!hp.has(k)) findings.push({ breaking: true, text: `${op}: ${p.in} parameter \`${p.name}\` removed` });
  for (const [k, p] of hp) {
    const old = bp.get(k);
    if (!old) findings.push({ breaking: !!p.required, text: `${op}: ${p.in} parameter \`${p.name}\` added${p.required ? ' (required)' : ''}` });
    else {
      if (p.required && !old.required) findings.push({ breaking: true, text: `${op}: ${p.in} parameter \`${p.name}\` is now required` });
      compareSchema(baseDoc, headDoc, old.schema, p.schema, `${op}: parameter \`${p.name}\``, true, findings);
    }
  }
  const bBody = jsonSchema(b.op.requestBody);
  const hBody = jsonSchema(h.op.requestBody);
  if (!bBody && hBody && h.op.requestBody?.required) findings.push({ breaking: true, text: `${op}: request body is now required` });
  if (bBody && hBody) compareSchema(baseDoc, headDoc, bBody, hBody, `${op}: body`, true, findings);

  const bCodes = Object.keys(b.op.responses ?? {});
  const hCodes = Object.keys(h.op.responses ?? {});
  for (const c of bCodes) if (!hCodes.includes(c)) findings.push({ breaking: c.startsWith('2'), text: `${op}: response ${c} removed` });
  for (const c of hCodes) if (!bCodes.includes(c)) findings.push({ breaking: false, text: `${op}: response ${c} added` });
  for (const c of hCodes.filter((x) => x.startsWith('2') && bCodes.includes(x))) {
    const bs = jsonSchema(b.op.responses[c]);
    const hs = jsonSchema(h.op.responses[c]);
    if (bs && hs) compareSchema(baseDoc, headDoc, bs, hs, `${op}: ${c} response`, false, findings);
  }
}

const breaking = findings.filter((f) => f.breaking);
const other = findings.filter((f) => !f.breaking);
const lines = [];
if (findings.length === 0) {
  lines.push('**Contract (OpenAPI):** no changes for callers.');
} else {
  lines.push(`**Contract (OpenAPI):** ${breaking.length ? `⚠️ ${breaking.length} breaking · ` : ''}${other.length} other change${other.length === 1 ? '' : 's'}`, '');
  for (const f of breaking) lines.push(`- ⚠️ ${f.text}`);
  for (const f of other) lines.push(`- ${f.text}`);
}
const md = lines.join('\n') + '\n';
if (out) fs.writeFileSync(out, md);
process.stdout.write(md);
