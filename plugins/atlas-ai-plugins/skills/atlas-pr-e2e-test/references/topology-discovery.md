# Topology discovery

Goal: from the PR's repository, find without being told (a) what kind of component it is, (b) how it is triggered, (c) the chain of services from it **up** to a UI, and (d) what it calls **down**, so the result can be observed. Every hop is backed by evidence (a file and line, or a code search hit). Nothing is assumed from names alone.

Tools: the platform's code search (`search_code` on Azure DevOps, scoped to the PR's project), file reads on `main` of other repos, and the PR's pulled checkout (the user's clone, or `.test-pr/src` when a worktree was needed).

## 1. Classify the PR's component

Read the solution's project files and entry points. One repo can hold several; classify the projects the PR touched.

| Signal | Type |
|--------|------|
| `Microsoft.NET.Sdk.Razor` / `*.razor` / `wwwroot/` / `package.json` with a front-end framework, an `index.html` host | **UI** |
| Web project named `*.BFF*`, or whose endpoints mostly call other Atlas `*.Client` packages | **BFF** |
| `Microsoft.NET.Sdk.Web` with `Map*` endpoints / controllers, `Program.cs` with `WebApplication` | **API** |
| `Microsoft.Azure.Functions.Worker*` / `host.json` | **Function** — read each trigger: `[QueueTrigger]`, `[ServiceBusTrigger]`, `[EventGridTrigger]`, `[HttpTrigger]`, `[TimerTrigger]`, and whether it uses Durable (`[OrchestrationTrigger]`, entities) |
| A `*.Client` project only | **Client package** — test through its consumers |

For a Function, record the trigger's resource name. It is often a literal (`"<entity>-to-<system>"`) or a `%Setting%` resolved from `local.settings.json` / App Configuration.

## 2. Walk up to the UI

Only when an end-to-end test was asked for: otherwise skip this section and go to section 3. Repeat for each component until a UI is reached or nothing more is found. Stop at 6 hops.

### How is this component called?

| The component is triggered by | Find the caller with |
|-------------------------------|----------------------|
| HTTP endpoints (API/BFF) | The repo publishes a client package (`<Repo>.Client`, `GeneratePackageOnBuild`, or `generateClient: true` in `pipeline-ci.yml`). Search the project for that package name in `Directory.Packages.props` / `*.csproj` → consumers. Confirm the consumer calls the **endpoint the PR touched**: search the client method name (`I<Resource>Client.<Operation>`) in the consumer repos. No client package → search the route string (`"<resource>/<action>"`) and the base-URL setting name (`<Section>:BaseUrl`, `<Prefix>:…:Url`) in other repos' `appsettings*.json` / `Pulumi.*.yaml`. |
| Queue / Service Bus / Event Grid | Read the subscription in this repo's `provisioning/Pulumi.<stack>-dev.yaml` (topic, event types, destination queue). Then search the **event type names** the PR handles (`<Entity><Something>Event`) across the project: the repo that **defines and publishes** it (a `*Event` class plus a publisher call) is the caller. Ignore repos that only consume it too (another subscriber is a sibling, not a caller). |
| Timer | No caller: the entry point is the schedule. `isolated` only, through the admin endpoint (`POST /admin/functions/<name>`). |

Then: **which endpoint of the caller produces that call or event?** Search inside the caller for the publisher or client call, and walk back to the endpoint that triggers it (e.g. `<Resource>Endpoints` → `<Resource>Service.<Operation>` → publishes `<EventName>`). That endpoint is what the next hop up has to call.

### UI hop

When the caller is a BFF, search the UI repos for the BFF's client package / client method, and from there the component and page that call it (`<Component>.razor.cs` or `.tsx` → the page that hosts it → its `@page` route or router entry). Record:
- the route to open,
- the controls on the path (buttons, menu items, dialogs) as found in the Razor/TSX, preferring `data-testid`, `aria-label` and visible labels,
- the conditions under which the control is shown (an "allowed actions" model, a state), because the test data must meet them.

## 3. Walk down for observability

From the PR's component, list what it calls (clients, other services, queues). For each, decide how the test **observes** the effect. Read an effect through the service that owns it (its `GET`, or the screen that shows it), never by connecting to that service's storage:

| Downstream | Observe with |
|------------|--------------|
| Another Atlas API | `GET` of the resource through that API in DEV (its client or Scalar/Swagger) |
| Write-back into an upstream (e.g. an id or number the downstream assigns, stored back on the source record) | The UI itself, after a refresh: the most convincing check, since it closes the loop on screen |
| Durable orchestration | Durable status endpoint / entity state (local), App Insights (DEV) |
| App Insights | `traces`/`requests`/`exceptions` filtered by the event or operation id the test produced |

## 4. Resolve environment addresses

For each hop, read from its repo (`main`):
- **DEV** base URL: `provisioning/Pulumi.*-dev.yaml`, App Configuration keys referenced in `appsettings.json`, `requests.http`, README. Confirm it answers (`/health`, `/alive`, `/scalar`, `/swagger`).
- **A UI's URL is the one users sign in at**, usually a custom domain (`<app>-dev.<company>.com`), not the platform host (`*.azurewebsites.net`, `*.azurecontainerapps.io`). Sign-in redirects are registered for the custom domain only. Take it from the app's custom hostnames (`az webapp show --query hostNames`), the Entra app registration's redirect URIs, or the repo's README/launch settings, and confirm it with the user in the plan.
- **Local** run: `Properties/launchSettings.json` (URL, profile), `local.settings.json` template, required settings.
- **Docs UI**: `MapScalarApiReference` → `/scalar/v1`; `UseSwaggerUI` → `/swagger`.
- **Auth**: how the UI signs in (Entra ID / MSAL), how APIs authenticate callers (bearer audience, API key header). For direct API calls get a token with `az account get-access-token --resource <audience>`.

## 5. Output

Write `.test-pr/topology.md`: the chain diagram (as in SKILL.md, Step 2), then one table row per hop:

| Hop | Repo | Type | Entry point | Found in | DEV URL | Local run |
|-----|------|------|-------------|----------|---------|-----------|

…plus the observation points. Mark unproven hops with `?`. They block an end-to-end test only (see SKILL.md, step 2).

## 6. Cached profile

Discovery is the slowest part of a run and its answers rarely change. Save them per repository in `~/.atlas/test-pr/profiles/<repo>.json` at the end of every run, and start from it on the next one:

```json
{ "repo": "<repo>", "updated": "<date>", "mainCommit": "<sha the facts were read on>",
  "projects": [{ "path": "src/<Project>", "type": "API", "docs": "/swagger/index.html",
                 "local": { "command": "dotnet run --project … --launch-profile https", "port": "<from launchSettings, or free>", "ready": "/health",
                            "settings": ["<Section>__BaseUrl"] },
                 "dev": { "url": "https://<app>-dev.<domain>", "versionFrom": "/health" },
                 "auth": { "audience": "api://<id>", "apiKeyHeader": null } }],
  "chain": [{ "hop": "BFF", "repo": "<Bff repo>", "entry": "POST <route>", "foundIn": "<file>:<line>" }],
  "payloads": ["README.md#test"], "notes": ["<what the last run learnt, e.g. needs Core Tools ≥ 4.x>"] }
```

- Setting **names** only, never values.
- Trust an entry after a quick check: its DEV URL still answers, and the PR does not touch the files it was read from (`Program.cs`, `launchSettings.json`, `provisioning/`, `host.json`). Rediscover only the entries that fail the check.
- Write what this run had to find out the hard way into `notes`, so the next run does not.

## Shapes you will meet

The same walk covers every kind of PR. Only where it starts and how far it goes change:

| PR in a… | Start | Walk up to | Walk down to observe |
|----------|-------|------------|----------------------|
| **UI** | The changed component and its route | — (it is the top) | The BFF calls the screen makes (HTTP answers), what the screen shows after the action |
| **BFF** | The changed endpoint | The UI component that calls it through the BFF client | The APIs it calls (`GET` the result), the UI |
| **API** | The changed endpoint | BFF client method → UI component | Its own read endpoints (`GET` what the call changed), the events it publishes (the subscribers' queues, App Insights) |
| **Middleware / Function** | The trigger and the event types it handles | Publisher of the event → the endpoint that publishes it → BFF → UI | The APIs/systems it writes to, the write-back into the source, the durable state |

Example of a middleware walk, with placeholder names:
1. `host.json` + `Microsoft.Azure.Functions.Worker` + `[QueueTrigger("<queue>")]` + durable entities → **Function, queue, stateful**.
2. `provisioning/Pulumi.<stack>-dev.yaml`: subscription on topic `<Topic>`, filtered to the event types the PR handles → queue `<queue>`.
3. Search `<EventName>` → defined and published in `<Api repo>` by `<Resource>Endpoints.<Operation>`, and also consumed by `<Other repo>`. That one is a sibling subscriber, not a caller: ignore it.
4. Search the client method for `<Operation>` → `<Bff repo>` endpoint → **BFF**.
5. Search the BFF client call → `<Ui repo>` component and route → **UI**.
6. Down: the downstream API the function calls (observe with a `GET`), and the write-back into `<Api repo>` (observe on the UI after a refresh).
