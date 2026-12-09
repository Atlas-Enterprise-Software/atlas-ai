# Environments: `local` and `dev`

Every run starts by writing `.test-pr/restore.md` (empty is fine) and adding `.test-pr/` to `.git/info/exclude` of the repo it lives in, so evidence never ends up in a commit.

## The PR's code

**Always pull before testing**, in the user's own clone of the PR's repository (clone it next to their other repos if missing). Never test what happens to be checked out.

| PR state | Pull | Then verify |
|----------|------|-------------|
| **Active** | `git fetch origin && git switch <source branch> && git pull --ff-only` | `HEAD` is the PR's last source commit (`lastMergeSourceCommit`) |
| **Completed** (source branch usually deleted) | `git fetch origin && git switch <target branch> && git pull --ff-only` | `git merge-base --is-ancestor <merge commit> HEAD` — the target contains the PR. Say how many commits it is ahead of the merge: they are tested too. The merge commit is the one whose message is `Merged PR <id>` (`git log -1 --grep "Merged PR <id>"`): a `lastMergeCommit` read while the PR was still active is only a preview merge and never reaches the target |
| **Abandoned** | Its source branch, if it still exists (say that nothing was merged); otherwise a *plan* run (SKILL.md, *Levels*) |

- Before switching, the clone must be clean (`git status --porcelain` empty). If it is not, do not stash or discard the user's work: fetch, then add a **detached** worktree of the exact commit to test, `git worktree add --detach .test-pr/src <PR's last source commit | target branch's remote head>`, and say so. Detached on a commit, it tests what was fetched (never a stale local branch) and works even when that branch is checked out in the clone.
- `--ff-only` never rewrites anything. If it fails (local commits on that branch), use the same detached worktree and say so.
- **Clones that fetch only `main`** (`remote.origin.fetch` = `+refs/heads/main:…`) do not know the PR's branch, so `git switch <branch>` fails. Fetch it explicitly, `git fetch origin refs/heads/<b>:refs/remotes/origin/<b>`, create it with `git switch -c <b> origin/<b>` (no tracking: the refspec forbids it), and pull with `git pull --ff-only origin <b>`. Check that `HEAD` is the PR's commit afterwards. If a step fails, stop before any further git command: a `pull` that runs after a failed `switch` acts on the user's other branch.
- Hops from other repos run from a fresh `main` under `~/.atlas/test-pr/repos/<repo>` (`git fetch && git switch --detach origin/main`), never from the user's checkout of those repos.
- Build once (`dotnet build -c Debug`). Run the repo's unit tests only if the user asks — that is the PR pipeline's job, and its result is already in the evidence (the PR's build status).

## Matrix

| PR component | `local` (the default: isolated) | `local`, end to end (only when asked) | `dev` (isolated / end to end when asked) |
|--------------|------------------|-------------|----------------------------|
| **UI** (no scope) | — | `local`: run the UI locally, every API from DEV | `dev`: the UI deployed in DEV |
| **BFF / API** | Run it locally against DEV dependencies; drive it through its Scalar/Swagger page | Run it **and every hop above it** (BFF, UI) locally, each pointing at the next local hop; hops below from DEV | Deployed in DEV; drive through Scalar/Swagger (isolated) or the DEV UI (e2e) |
| **Function — HTTP trigger** | As an API (`func start`) | As an API | As an API |
| **Function — queue / Service Bus / Event Grid, stateless** | `func start` locally and deliver the event the way its trigger receives it (see *Sending events*): Storage queue on Azurite, Service Bus emulator, or a POST to the local Event Grid webhook | Not without diverting DEV events: needs the DEV trigger disabled (`AzureWebJobs.<Function>.Disabled = true`, rule 2) and the local function bound to the DEV queue. Go `local` instead, or `dev` if the user asked for an end-to-end test | Deployed in DEV; isolated = put the event on the DEV queue; e2e = act in the UI |
| **Function — queue/… with Durable state** (entities, `GetOrWaitForLocalEntityResult`-style waits) | `func start` on **Azurite**, and **replay the whole history** the case depends on (every earlier event of the same record, then the event the PR handles) into the local queue, since prior state lives only in the local task hub | **Not possible** locally: prior state lives in the DEV task hub. Go `local`, or `dev` if the user asked for an end-to-end test | As above |

The profile's default comes first (SKILL.md, *Profiles*); this table says whether it can run. A combination that cannot run sends the run down a level (SKILL.md, *Levels*). Only when the user asked for it explicitly, offer the alternatives instead.

## Running hops locally

### API / BFF

```bash
node "$SKILL/bin/local.mjs" start pr --cwd <repo> --ready "Now listening on" -- \
  dotnet run --project <WebApi.csproj> --launch-profile <https profile> --no-build --urls https://localhost:<free port>
```
- Ports: free ones chosen by the OS (`api-run` does it), one per hop; a Functions app keeps the port its `launchSettings.json` sets (`func-profile`).
- Point the hop at the next **local** hop by overriding the base-URL setting found during discovery, as an environment variable (`<Section>__BaseUrl=https://localhost:<port of the next hop>`) — not by editing `appsettings*.json`.
- Settings that come from App Configuration / Key Vault: run with the developer's Azure credentials (`az login` session) and the **DEV** label. If a setting resolves to PRO, stop (safety rule 1).
- Ready when `/health` or `/alive` answers 200, or the docs page loads.

### The base, side by side

To compare the PR with what it changes — the natural check for a refactor, and the way round a DEV deployment whose data endpoints need a key the developer cannot read — run the PR's **target commit** next to it, against the same DEV configuration:

```bash
git worktree add --detach .test-pr/base <target commit>          # the PR's lastMergeTargetCommit
dotnet build .test-pr/base/src/<WebApi>.csproj -c Debug          # in parallel with the PR's build
node "$SKILL/bin/local.mjs" start base --cwd .test-pr/base --ready "Now listening on" -- \
  dotnet run --project src/<WebApi> --launch-profile <https profile> --no-build --urls https://localhost:<another free port>
```

Decide this from `openapi-probe.mjs --deployed <DEV url>`: `needsKey: true` → base side by side, at once. Do not try to read the deployed app's key from its configuration or secrets.

Both read the same data, so every case can assert "same status and body as the base" (minus per-request fields such as trace ids). Remove the worktree at clean-up.

### Blazor UI

```bash
dotnet run --project src/<WebApp>.csproj --launch-profile https > .test-pr/logs/webapp.log 2>&1   # background
```
1. **Configuration source.** Atlas web apps read `AppConfig:ConnectionString` from the developer's **user secrets** (`<UserSecretsId>` in the `.csproj`, file under `%APPDATA%/Microsoft/UserSecrets/<id>/secrets.json`). Check where it points by printing **only the endpoint** (`Endpoint=…`): it must be the DEV store. If it is missing or not DEV, stop and ask, and never write secrets yourself.
2. **Ready** when the log says `Now listening on`. Then `GET /` should answer `302` to the identity provider with `redirect_uri=https://localhost:<port>/signin-oidc`: that URI is registered, and sign-in will work. If sign-in later fails with `AADSTS50011` (reply URL mismatch), stop and tell the user which URI is missing. Do not edit the app registration.
3. **Proof it is the local build**: the app usually shows its environment (a `LOCAL`/`DEV` badge in the header). Keep it visible in the first screenshot.
4. **Same spec, other URL.** Specs read the UI from `TEST_PR_UI_URL`. Run the local pass with `TEST_PR_UI_URL=https://localhost:<port>` and its own `TEST_PR_DIR` (e.g. `.test-pr/local`), so its evidence never mixes with a `dev` pass.
5. Override a BFF base URL only when that BFF also runs locally (an end-to-end test of a BFF/API PR): through environment variables, never by editing `appsettings*.json`.

### Local process logs

A case that passes in the browser can still have failed on the server. After a `local` run, scan each local process log for runtime errors: `^fail:`, `^crit:`, `Unhandled exception`, and stack traces after the `Now listening` line. Build warnings before it don't count. Report what you find as part of "no errors", with the log excerpt.

### Secrets on screen

Never print a secret's value: not from user secrets, App Configuration, `local.settings.json` or a connection string. When listing settings, mask every value whose key contains `token`, `secret`, `password`, `pwd`, `key` or `connectionstring`, and print only the endpoint or host of a connection string.

### Azure Functions (queue/Event Grid triggers)

- **Start it with `func-profile`.** `bin/func-profile.mjs <repo>` gives `start.commands`: Azurite, the notification sink and the app, with the environment they need. Launch them in parallel, as given. It works on a checkout in `.test-pr/` too (a worktree). Azurite gets a fresh store under `<.test-pr>/azurite/<timestamp>` each time the profile is taken, so no task hub, queue message or orchestration of an earlier run reaches the next recording.
- **Core Tools version.** A .NET 10 isolated app fails at startup on an old host (`Could not load file or assembly 'Microsoft.Extensions.Options, Version=10.0.0.0'`). `func-profile` uses the machine's `func` and checks it against the app's .NET version (`bin/func-tools.mjs`); it installs nothing. Too old → `start.funcError` names the update command (`winget upgrade Microsoft.Azure.FunctionsCoreTools` on Windows): tell the user in the plan, in the first minute, never from a failed start. Never update it through npm (`azure-functions-core-tools`): its first-run download is unreliable.
- **Settings precedence.** Do not edit the repo's `local.settings.json` (it is often tracked). Pass settings as environment variables of the `func` process. But check the app's `Program.cs`: when App Configuration is added **after** environment variables, every key that exists in App Configuration wins over the environment. Environment variables can only *add* keys App Configuration lacks — they cannot redirect a base URL App Configuration defines. Say so in the plan when it limits the test, such as a write-back to an upstream service that cannot be stubbed.
- App Configuration: use a **read-only** connection string (`az appconfig credential list … --query "[?name=='Primary Read Only']"`).
- Durable `notifications.eventGrid` in `host.json` (`%TopicEndpoint%`, `NotificationsEventGridKey`) is required for the host to start. Send it to the local sink `func-profile` starts (`bin/event-sink.mjs`, answers 200 at once), with `publishRetryCount` 0. **Never a dead address** (`127.0.0.1:9`): each lifecycle publish then waits for the HTTP timeout, and every orchestration is held about 100 s (a 7-orchestration run took 25 minutes instead of 3). **Never the DEV topic**: lifecycle events of a local run must not reach DEV subscribers.
- Telemetry: check which Application Insights the repo's `APPLICATIONINSIGHTS_CONNECTION_STRING` points to (`az monitor app-insights component show --query "[?instrumentationKey=='…']"`). A *local-environment* resource is fine; a DEV/PRO resource is not — override it.
- The durable task hub lives in Azurite, so local orchestrations never mix with DEV's. That is also why every prior state the case depends on has to be replayed locally.
- Create the queues the triggers need on Azurite, and send messages with `@azure/storage-queue` (`new QueueClient('UseDevelopmentStorage=true', '<queue>')`, Base64 body unless `host.json` says otherwise). Do not shell out to `az storage message put` from Node on Windows: the `;` in connection strings breaks `shell: true`, and `.cmd` files cannot be spawned without it.
- **Message shape.** The queue receives the event exactly as the publisher serializes it. Enums are usually **numbers** there, even when an orchestration input stored in DEV shows them as strings, because that input was re-serialized by the middleware. Copy payloads from the repo's README or the publisher's contract, not from orchestration inputs.
- Observe orchestrations and entities with `DurableFunctions` (`helpers/event-driven.ts`). It uses the Durable extension's built-in HTTP API, so it works for any Durable app, whatever its storage backend or worker model. When the orchestration id is generated at start, find it with `instancesSince(<time of the send>)` instead of guessing it. Some apps end a failed run `Completed` and report the failure in their custom status: read what the orchestrator sets (`SetCustomStatus`) and check `customStatus`, not only `runtimeStatus`.

### Sending events

**Access first.** `bin/azure-access.mjs --storage <account> --eventgrid <domain>/<topic> --appinsights <component>` says whether your login can send to the trigger and who subscribes to every topic involved. Without a send permission on the component's own queue:
- never fall back to publishing on a topic it subscribes to when that topic has other subscribers — they would all receive the test events;
- run it `local` on an emulator queue, **after** checking that its configuration source (App Configuration, Key Vault) cannot point the local function at the DEV queue — a local function listening to the DEV queue takes real messages from the deployed one. If that cannot be ruled out, go static and say what role would unblock `dev` (`Storage Queue Data Message Sender` on the account).

**Find your own invocations.** Put the run's marker in a field of the message that the function writes to its telemetry (a subscription, correlation or source id it tags its activity with), then query by it with `bin/appinsights-query.mjs <component> <query.kql>` — never by time window alone, which mixes in real traffic. Telemetry arrives 1–3 minutes late: poll, don't sleep.

**Chain check.** Before testing a consumer, query the producer's telemetry for the event type or resource the PR handles over the last days. If none ever arrives in DEV (the producer is not subscribed to it yet, a filter drops it), the PR works in isolation but nothing will reach it: record that as a finding.

Deliver each event exactly the way the function's trigger receives it, with the payload taken from the repo's request files (`func-profile.mjs` lists them per function), its README, or the publisher's event class, in that order, with a new key and the run's marker (`assets/playwright/helpers/event-driven.ts`):

| Trigger | `local` | `dev isolated` |
|---------|-----------|--------------------|
| `[QueueTrigger]` (Storage queue, usually fed by an Event Grid subscription) | `sendQueueMessage(queue, eventGridEvent(…).event)` on Azurite | The same helper with the DEV storage account's connection, on the queue the subscription targets. Only this component reads that queue, so no other subscriber is reached |
| `[EventGridTrigger]` | `postEventGridToFunction(functionName, [event], <app URL from func-profile>)` (POST `/runtime/webhooks/EventGrid?functionName=…`, header `aeg-event-type: Notification`) | This function's own webhook, so only it receives the event: `postEventGridToFunction(functionName, [event], <DEV app URL from func-profile --dev>, <eventgrid_extension system key>)` (`az functionapp keys list … --query systemKeys.eventgrid_extension`, never printed). Publishing to the DEV **topic** instead reaches every other subscriber of that event type: a shared DEV change (rule 2) that needs its own yes |
| `[ServiceBusTrigger]` | `sendServiceBusMessage(…)` to the **Service Bus emulator** (Docker `mcr.microsoft.com/azure-messaging/servicebus-emulator`, with a `config.json` declaring the queue/topic), and the function's connection setting pointed at it. Without Docker, ask: a temporary queue in the DEV namespace is a shared DEV change | `sendServiceBusMessage(…)` to the DEV **queue** this function reads. A DEV **topic** reaches every subscription on it: rule 2, its own yes |
| `[TimerTrigger]` | `POST /admin/functions/<name>` with body `{}` | The same against the DEV function app, with its master key (`az functionapp keys list`) |

- **One event per step, new ids every time.** Each send gets a new event `id`/`EventId`; each new business record gets a new `Data.Id`. A replayed id is deduplicated by idempotent consumers and proves nothing.
- **Prior state comes first.** When the event the PR handles depends on earlier ones (the record it refers to must already exist downstream), send those first, inside the same case, and wait for each to settle.
- **Wait, don't sleep.** Poll the orchestration or entity until a terminal state: `new DurableFunctions()` locally, `new DurableFunctions('<DEV app URL>', { code: <durabletask_extension system key> })` in DEV (`az functionapp keys list … --query systemKeys.durabletask_extension`, never printed). Check `customStatus`, not only `runtimeStatus`.
- **In DEV the deployed consumer processes it.** `dev isolated` sends to the queue/topic the DEV function reads. That function must already run the PR's commit (see *`dev`*), and every send creates DEV data: list it in the plan (safety rule 4) and mark it `TEST-PR-<prId>`.
- **Record it.** With no UI on the path, call `livePanel()` after each send and each check, showing what was sent, the orchestration state, the entity and the downstream read, so the video and GIF explain the case.

### Test data from DEV history

The surest test data is data the component already processed successfully in DEV. For a durable middleware, read (never write) its DEV instances through the Durable HTTP API: `new DurableFunctions('<DEV app URL>', { code }).instancesSince(<date>, { runtimeStatus: ['Completed'] })`, which works with every storage backend. On the Azure Storage backend the `<Hub>Instances` table holds the same (`az storage entity query --auth-mode login --account-name <durable account> -t <Hub>Instances --filter "RuntimeStatus eq 'Completed' and CreatedTime ge datetime'…'"`). The `Input` gives reference ids that resolve (customers, sites, products, users…), and the `Output` shows the downstream keys they resolved to. Reuse those reference ids with new record and event ids, so nothing existing is modified. For an API or BFF, the same comes from a recent successful request in DEV App Insights, or a `GET` of existing data.

## `dev`

### Is the PR's code there?

First, without any Azure permission: the **CD pipeline runs** of the repository (`pipelines_build` list) — a successful run whose source version is the PR's merge commit, or a later commit of the target branch that contains it, means DEV has it. Otherwise read the deployed version: a `/version` or `/health` endpoint carrying the commit, the image tag of the Container App (`az containerapp show … --query properties.template.containers[0].image`), the Function App's last deployment, or the latest CD run's resources. Compare with the PR's commit.

- **Same commit (or a later `main` that contains it)** → go.
- **Not there** → when `dev` was the profile's default, go `local` without asking. When the user asked for `dev`, ask: deploy the branch (safety rule 2) or run `local`. For a deploy, show which pipelines will run, which DEV resource gets replaced, what is deployed now (pipeline run id + commit) — that goes to `restore.md` — and that the whole team gets the branch's code until it is restored. Declined → `local`.

### Deploying the branch

Atlas repos usually have `pipeline-ci.yml` that triggers on `main` only and `pipeline-cd.yml` that consumes the CI's artifact from `main`:
1. Queue the CI on the PR's source branch (manual runs ignore the branch trigger). Wait for success.
2. Queue the CD with its pipeline resource pinned to **that CI run** (the `resources.pipelines.<alias>.version` of the run request), deploying the DEV stage only. If the CD template cannot target only DEV, or approval gates block it, stop and tell the user rather than working around a gate.
3. Verify the deployed version as above.

### Restore

After the test (pass or fail), queue the CD again with the run recorded in `restore.md` (the last `main` CI run), wait, verify, and say it is restored. If the PR is about to be merged anyway, ask whether to skip the restore — the merge will redeploy `main`.

## Test data

- Prefer creating data **through the chain itself**: create, in the UI or through the API, the record the PR's operation acts on, then run the operation. It also proves the preconditions.
- When a precondition cannot be created through the system (master data synced from another system, for instance), read existing DEV data through the service that owns it (`GET` only) to find a suitable record, and use it without modifying it (safety rule 4).
- Mark what you create with the run's marker (`TEST-PR-<prId>-<run>`) wherever a free-text field allows it, record it in the ledger, and delete only that at the end (safety rule 4). Everything is created in DEV: never in another environment (safety rule 1).
