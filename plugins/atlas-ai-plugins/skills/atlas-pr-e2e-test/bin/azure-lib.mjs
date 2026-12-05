// Shared Azure helpers for the /test-pr scripts. Everything goes through the REST APIs with a token
// from the developer's `az login`: no keys, no secrets, and none of the quoting problems of calling
// `az` with queries and URLs on Windows (`&`, `|`, brackets) or of CLI commands with known bugs.
import { spawnSync } from 'node:child_process';

const ARM = 'https://management.azure.com';
const tokens = new Map();

/** Runs `az` with constant arguments only (no user text), hidden, and returns its stdout. */
function az(args) {
  const r = spawnSync(['az', ...args].join(' '), { shell: true, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.status !== 0) throw new Error(`az ${args[0]} ${args[1] ?? ''} failed: ${(r.stderr || r.stdout).trim().split('\n').slice(-2).join(' ')}`);
  return r.stdout.trim();
}

/** A bearer token for `resource` (cached), optionally for another tenant. */
export function token(resource = ARM, tenant) {
  const key = `${resource}|${tenant ?? ''}`;
  if (!tokens.has(key)) {
    tokens.set(key, az(['account', 'get-access-token', '--resource', resource, ...(tenant ? ['--tenant', tenant] : []), '--query', 'accessToken', '-o', 'tsv']));
  }
  return tokens.get(key);
}

export const subscriptionId = () => az(['account', 'show', '--query', 'id', '-o', 'tsv']);

/** GET/POST on Azure Resource Manager. Returns { status, body }; never throws on 4xx. */
export async function arm(method, pathOrUrl, body) {
  const url = pathOrUrl.startsWith('http') ? pathOrUrl : `${ARM}${pathOrUrl}`;
  const r = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${token()}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json;
  try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text.slice(0, 300) }; }
  return { status: r.status, body: json };
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * Finds a resource by its name (and type, when given) in every subscription the login can read,
 * through Azure Resource Graph: one call, no paging (the plain resource list pages through empty
 * results), and resources outside the default subscription are found too.
 */
export async function findResource(name, type) {
  if (!NAME.test(name)) throw new Error(`not a resource name: ${name}`);
  if (type && !/^[A-Za-z.]+\/[A-Za-z]+$/.test(type)) throw new Error(`not a resource type: ${type}`);
  const query = `Resources | where name =~ '${name}'${type ? ` and type =~ '${type}'` : ''} | project id, name, type, subscriptionId | take 1`;
  const r = await arm('POST', '/providers/Microsoft.ResourceGraph/resources?api-version=2021-03-01', { query });
  return r.body.data?.[0] ?? null;
}

/** The caller's effective permissions on a resource (groups included), as reported by Azure itself. */
export async function permissions(resourceId) {
  const r = await arm('GET', `${resourceId}/providers/Microsoft.Authorization/permissions?api-version=2022-04-01`);
  return r.body.value ?? [];
}

const matches = (pattern, action) => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`, 'i').test(action);

/** Whether the permission set allows `action` (control plane) or, with `data`, the data action. */
export function allows(perms, action, data = false) {
  return perms.some((p) => {
    const yes = (data ? p.dataActions : p.actions) ?? [];
    const no = (data ? p.notDataActions : p.notActions) ?? [];
    return yes.some((a) => matches(a, action)) && !no.some((a) => matches(a, action));
  });
}

/** Runs a KQL query on an Application Insights resource (by app id) and returns { columns, rows }. */
export async function appInsightsQuery(appId, query) {
  const r = await fetch(`https://api.applicationinsights.io/v1/apps/${encodeURIComponent(appId)}/query`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token('https://api.applicationinsights.io')}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query }),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) {
    const inner = body?.error?.innererror;
    throw new Error(`App Insights ${r.status}: ${body?.error?.message ?? ''}${inner ? ` — ${inner.message ?? ''} ${inner.innererror?.message ?? ''}` : ''}`.trim());
  }
  const table = body.tables?.[0] ?? { columns: [], rows: [] };
  return { columns: table.columns.map((c) => c.name), rows: table.rows };
}

/** The app id of an Application Insights resource, from its resource name. */
export async function appInsightsAppId(name) {
  const resource = await findResource(name, 'microsoft.insights/components');
  if (!resource) return null;
  const r = await arm('GET', `${resource.id}?api-version=2020-02-02`);
  return r.body.properties?.AppId ?? null;
}

// ---------- Azure DevOps ----------
// The Azure DevOps resource (application) id that Entra ID issues tokens for.
const AZURE_DEVOPS_RESOURCE_ID = '499b84ac-1321-427f-aa17-267ca6975798';

/** The Entra tenant an Azure DevOps organization lives in, from the header it sends without auth. */
export async function adoTenant(org) {
  const r = await fetch(`https://dev.azure.com/${encodeURIComponent(org)}/_apis/connectionData`, { redirect: 'manual' });
  const tenant = r.headers.get('x-vss-resourcetenant')?.split(',')[0]?.trim();
  return /^[0-9a-f-]{36}$/i.test(tenant ?? '') && tenant !== '00000000-0000-0000-0000-000000000000' ? tenant : undefined;
}

/** The Authorization header for Azure DevOps: AZURE_DEVOPS_TOKEN, AZURE_DEVOPS_EXT_PAT, or `az login` for the org's tenant. */
export async function adoAuth(org) {
  if (process.env.AZURE_DEVOPS_TOKEN) return `Bearer ${process.env.AZURE_DEVOPS_TOKEN}`;
  if (process.env.AZURE_DEVOPS_EXT_PAT) return `Basic ${Buffer.from(`:${process.env.AZURE_DEVOPS_EXT_PAT}`).toString('base64')}`;
  return `Bearer ${token(AZURE_DEVOPS_RESOURCE_ID, await adoTenant(org))}`;
}

/** Parses https://dev.azure.com/<org>/<project>/_git/<repo>/pullrequest/<id> (also <org>.visualstudio.com). */
export function parsePrUrl(url) {
  const m = decodeURIComponent(url).match(/https:\/\/(?:dev\.azure\.com\/([^/]+)|([^.]+)\.visualstudio\.com)\/([^/]+)\/_git\/([^/]+)\/pullrequest\/(\d+)/i);
  if (!m) throw new Error(`not an Azure DevOps pull request URL: ${url}`);
  return { org: m[1] ?? m[2], project: m[3], repo: m[4], id: Number(m[5]) };
}
