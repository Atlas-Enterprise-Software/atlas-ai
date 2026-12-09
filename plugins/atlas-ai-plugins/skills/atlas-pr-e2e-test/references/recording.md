# Recording and checking with Playwright

The Playwright project is scaffolded per run, outside the repo's source tree, from `assets/playwright/`. No MCP server is required. If a Playwright MCP server is configured in the session, it is a convenient way to **explore** (step 2); the evidence still comes from the recorded `@playwright/test` run, which is repeatable and produces the video, trace and screenshots.

## 1. Scaffold

```bash
node "$SKILL/bin/setup.mjs" <repo dir>
export TEST_PR_DIR="<repo dir>/.test-pr"
```

It excludes `.test-pr/` from git, installs the dependencies **once per machine** in `~/.atlas/test-pr/playwright` (again only when the skill's `package.json` changes), scaffolds `.test-pr/e2e` linked to them (a junction on Windows), copies the helpers and the data-driven specs (`api-cases`, `ui-cases`, `event-cases`) into `specs/`, and lists the tools it found (`dotnet`, `az`, `func`, `docker`) and what is missing. **ffmpeg** (GIFs and MP4s) is installed when the machine has none: a static build from the `ffmpeg-static` npm package in `~/.atlas/test-pr/tools/ffmpeg`, once per machine, without admin rights (about 80 MB, a few seconds; `bin/ffmpeg.mjs`). `TEST_PR_FFMPEG` points at another one. Where Chromium downloads are blocked, set `TEST_PR_BROWSER_CHANNEL=msedge` and skip `playwright install`.

Also write `.test-pr/run.json` — `build-evidence.mjs` uses it for the header:

```json
{ "pr": { "id": 1234, "title": "…", "url": "…" }, "type": "API", "where": "local", "scope": "isolated",
  "level": "isolated", "levelReason": "<only when lower than asked>", "environment": "DEV",
  "commit": "<sha tested>", "build": { "status": "succeeded", "url": "<PR build URL>" },
  "chain": "<Ui> → <Bff> → <Api> → ▶ <Middleware> → <Downstream>", "notes": ["<e.g. a scope ignored for a UI>"] }
```

## 2. Sign in and explore

**Nothing opens on the user's screen** except a sign-in. Every project runs the browser headless (`TEST_PR_HEADED=1` shows it, only when the user asks to watch), `bin/local.mjs` starts processes in hidden windows, and the scripts hide every console they spawn.

- **Sign-in, the only window.** The browser profile in `~/.atlas/test-pr/browser-profile` is persistent. When a UI needs a session the profile does not have yet, `ensureSignedIn()` fails at once and says so; then run `TEST_PR_UI_URL=<ui url> npx playwright test --project=login`: it opens one browser window, the user signs in, and it closes by itself when the app is back. **Tell the user** the window is waiting for them. Never type credentials yourself. It also saves the session's cookies (session cookies included) to `~/.atlas/test-pr/auth/<host>.json`, and every headless browser starts with them: session cookies do not survive closing a profile, and headless browsers often cannot repeat the operating system's single sign-on. Every later run reuses the session headless; when it expires, `ensureSignedIn()` says so and the login runs again.
- **Explore in one pass**, not with a throwaway spec per question: `TEST_PR_EXPLORE="orders, orders/42" TEST_PR_EXPLORE_CLICK="Edit" npx playwright test specs/explore.spec.ts --project=explore` lists, for every screen (several at once with `TEST_PR_WORKERS`), where it ended up, its buttons, links, inputs, headings, tabs, dialogs and text — and, with `TEST_PR_EXPLORE_CLICK`, what that control opens. It waits until the screen stops changing and no loading indicator is left (`TEST_PR_EXPLORE_WAIT`, default 8 s, for slow screens). Write paths without the leading slash: Git Bash on Windows rewrites arguments that start with `/`.
- **Assert on what the user sees**, never on a CSS class alone: apps reuse class names (a "panel" class on cards and on side panels), and a collapsed element can still be "visible" with zero width. Target by role and name, label or text, and check presence with `onScreen(locator)` (visible, real size, inside the window) through `expect.poll`. When a CSS selector is unavoidable, anchor it on structure the component owns (`.overlay + .panel`), not on a shared class.
- Choose selectors in this order: `getByTestId` → `getByRole(…, { name })` → `getByLabel` → `getByText` (exact). Read the Razor/TSX of the screen to confirm the label and the condition that shows the control. Avoid CSS paths and indexes — they break between runs and make a flaky video.
- Blazor/Telerik specifics: wait for the component, not for the network (`await expect(grid.getByRole('row').nth(1)).toBeVisible()`), and close popups/notifications that cover the next control.

## 3. Cases

### APIs and BFFs: data, not code

`specs/api-cases.spec.ts` runs every case of `cases.json` that has a `call`, through the API's Swagger UI, and checks the real answer. Add to `run.json`:

```json
"api": { "url": "<PR app URL>", "base": "<base app URL>", "docs": "<docs path openapi-probe found>",
         "headers": { "<header openapi-probe listed as required>": "test-pr" }, "mask": ["<personal field>"], "ignore": ["traceId"] }
```

and to each case:

```json
{ "id": "2", "title": "…", "call": { "method": "POST", "path": "/orders/search", "params": {}, "query": {}, "body": { … } },
  "expect": { "status": 200, "sameAsBase": true, "fields": { "items[].code": "^ORD-" } } }
```

- `fields`: dotted paths, `[]` walks an array; every value must match the pattern and there must be at least one.
- `sameAsBase`: the same call on `api.base` must give the same status and body (minus `ignore`).
- `{ "contract": true }` makes the case read `openapi-diff.md` and fail on a breaking change.
- `docs` without `swagger` (Scalar, none): the case is shown in a live panel instead.
- A case with no `call` keeps its planned status (`blocked` / `not-run`) and reason.
- `"creates": { "kind": "…", "idFrom": "id", "cleanup": { "method": "DELETE", "path": "/orders/{id}" } }`: the id goes into the ledger at once and the cleanup deletes that record only. An upsert whose id is in the URL takes it from the call (`"idFrom": "call.params.orderId"`, recorded only when the call succeeds).
- A sequence over one record (create → read → update → delete → read) is several cases in order: the create declares `creates` without `cleanup`, the reads between writes get `"parallel": false`, and the delete declares `"deletes": { "kind": "…", "idFrom": "call.params.orderId" }`, which refuses an id that is not in this run's ledger and marks it deleted.

Write a spec by hand only for what the data cannot say (a create-then-read with an id taken from the first answer's body, a chain across several services). Copy the structure of `api-cases.spec.ts`.

### UIs: steps, not code

`specs/ui-cases.spec.ts` runs every case of `cases.json` that has `ui` steps. Add to `run.json` `"ui": { "url": "<UI url>", "signedIn": { "role": "navigation" }, "ignoreErrors": ["<url regex>"] }` (`signedIn` is optional: what is on screen once signed in; `ignoreErrors`, URLs whose errors are not the PR's, each with a reason in the evidence), and to each case:

```json
{ "id": "3", "title": "…", "parallel": true,
  "ui": { "start": "/orders/42", "steps": [
    { "click": { "role": "button", "name": "Edit" }, "label": "Open the editor" },
    { "fill": { "label": "Name" }, "value": "{{marker}}" },
    { "clickOutside": true },
    { "visible": { "text": "Discard changes?" }, "title": "The confirmation is shown" },
    { "hidden": { "role": "dialog" }, "title": "No dialog" },
    { "url": "/orders/42$" } ] } }
```

- Actions: `click`, `fill` (+ `value`; `{{marker}}` becomes the run's unique marker), `press`, `goto`, `clickOutside`, `wait`. Expectations: `visible`, `hidden` (with `onScreen()`), `url`. Each action is a captioned step with its control marked; each expectation a check with its element marked; every case ends with the no-errors check.
- A target is `{ role, name }`, `{ text }`, `{ label }`, `{ placeholder }`, `{ testId }` or `{ css }`, with `nth` to pick one of several. Find them with `explore.spec.ts`.
- `"parallel": true` only when the case cannot affect another one (it only reads); otherwise it runs in the serial pass.

### Event-driven components: events, not code

`specs/event-cases.spec.ts` runs every case of `cases.json` that has an `event`. **Nothing in it is assumed**: the `events` block of `run.json` comes from the repo, through `bin/func-profile.mjs <repo> [--dev <function app>]`:

- from the repo: every function and its trigger, the queue or topic it reads (constants and `%settings%` resolved), the connection from `local.settings.json` (shown only when it is an emulator), the port from `Properties/launchSettings.json` (`--port`) or `Host.LocalHttpPort`, whether the app is Durable;
- with `--dev`: the deployed app's URL and its App Insights component, from Azure Resource Graph.

It prints a ready `events` block per function, and `start.commands` for a local run: Azurite, the Durable notification sink and the app with Core Tools recent enough for its .NET version and its storage on Azurite. Launch them as given; the `log` of the `events` block already matches the app's `local.mjs start` name:

```json
"events": { "function": "<Function>", "send": { "queue": "<from func-profile>", "connection": "<from func-profile>" },
            "log": "logs/<name>.log", "handled": "Executed 'Functions\.<Function>'",
            "durable": "<app URL from func-profile>", "instanceId": "<how the code names an orchestration>" }
```

In `dev`, `"appInsights": "<component from func-profile --dev>"` replaces `log` and `handled`: the case waits for the function's request in App Insights (a few minutes of ingestion), not for a local log line. `instanceId` is read in the code (the `StartOrchestrationOptions` / `ScheduleNewOrchestrationInstanceAsync` call). Each case:

```json
{ "id": "2", "title": "…", "event": { "type": "OrderCreated", "data": { "EventId": "{{eventId}}", "Data": { … } } },
  "expect": { "orchestration": "none", "log": "Succeeded" } }
```

- The event is exactly what the publisher sends (its casing, its enum format): copy it from the repo's examples (`func-profile` → `examples`: the `.http` / `.rest` blocks per function), else the README, else the publisher's event class. Give it a new key and the marker: `{{eventId}}`, `{{now}}` and `{{marker}}` are filled in.
- `orchestration`: `none`, `started`, or a final runtime status. `none` is only claimed when the Durable API answers.
- When handling an event writes to DEV (it creates or updates a record downstream), work on **the run's own record**: an event with a new key, so the component creates the record itself (its id goes in the ledger), the cases on that record, and at the end the component's own delete event for it. Before the first write, `azure-access.mjs` on the topics that write publishes to: subscribers there means other DEV systems receive the record too, a shared change that needs a yes (rule 2). Never point an event at an existing record.
- The live panel shows the event, the log lines (or App Insights requests) and the orchestration, in large type: that is the video.

### Flows the steps and events cannot express: one spec per case

Copy `specs/case.spec.ts.template` to `specs/<nn>-<slug>.spec.ts`; the test title starts with `#<id>`, the case's `id` in `cases.json`, so its recording replaces the planned case in the evidence.

- `evidence.step(title, fn)` for every user action — the title is shown as a caption in the video, in the language the user and the UI use.
- `evidence.check(title, where, fn)` for every expected result, `where` = `screen` | `http` | `downstream`. Return a small value (`{ status: 200, id: '<created id>' }`) to show it in the evidence.
- HTTP checks: capture the response the UI produced with `page.waitForResponse()` started **before** the action, or call the API directly with `request` (with a token from `az account get-access-token --resource <audience>`).
- Downstream checks wait with `expect.poll(…, { timeout, intervals })` — event-driven chains settle in seconds to minutes. Never a fixed `waitForTimeout` as the check itself.
- Downstream effects are read through the service that owns them (its `GET`, or the screen that shows them), never by connecting to its storage.
- **Point at what matters** with `{ mark }`. On a check, mark the element the check is about, labelled with what changed, in the user's language (`'was «X» → now «Y»'`, `'new Export button'`, `'total recalculated: 150'`): `evidence.check(title, 'screen', fn, { mark: [{ target: locator, label }] })`. On a step, mark the control it uses (`{ mark: { target: button, label: 'Open the editor' } }`): the screenshot is taken before the click, with 👆. Marks are red boxes and arrows from a dark bubble over a slightly dimmed page. Several marks line up in the elements' order, so arrows never cross. Every frame of the GIF then says where to look. Mark in every UI case: a GIF without marks makes the reviewer hunt for the change.
- `evidence.note(key, value)` for every id/number the case created or observed.
- **No errors** is a check in every UI case: `const watch = watchAppErrors(page)` right after signing in, `watch.reset()` at the start of each case, and at its end `evidence.check('No console errors or HTTP ≥ 400', 'screen', async () => expect(watch.errors).toEqual([]))`. Sign-in probes of the common identity providers (Entra ID, Google, Okta, Auth0, Cognito) are excluded already; add another provider's hosts with `TEST_PR_SIGN_IN_HOSTS`; anything else you exclude needs a reason in the evidence.

## 4. Record

Two passes, so that cases that cannot affect each other run several at once and the rest one by one:

```bash
cd .test-pr/e2e
TEST_PR_WORKERS=4 npx playwright test --project=record --grep @parallel --max-failures=1 --pass-with-no-tests   # reads, validations, own data
npx playwright test --project=record --grep-invert @parallel --max-failures=1 --pass-with-no-tests              # the rest, in order, one at a time
```

**What may run in parallel** — tag the test `{ tag: '@parallel' }` (the data-driven API spec tags it by itself):
- cases that only **read**: `GET`, searches, a contract or OpenAPI check, a screen that only shows data;
- requests the system **rejects before writing** (a validation 400, a 404);
- cases that **create their own data** and touch nothing else: a new record with its own unique marker, not linked to a shared parent, slot, counter or queue.

**What stays serial** (no tag, or `@serial`): updates or deletes of a record another case also reads or writes, creates that compete for the same thing (a time slot, a unique code, a calendar day, a stock count), anything event-driven (the order of events matters), and any case that depends on another case's result. **When in doubt, serial**: a race produces a false finding, which costs more than the minute saved.

`--max-failures=1` stops at the first fault of the test itself (a missing header, a selector), instead of every case failing the same way after its full timeout. Fix it, then run the pass again.

- A failed check: open the trace (`npx playwright show-trace ../artifacts/**/trace.zip`) and the screenshot. **Test's fault** (selector, timing, wrong data) → fix and re-record the whole case. **PR's fault** → that is the finding: keep the recording, report it.
- Re-recording a case that creates data creates it again: use new data, or clean up through the UI if the system allows it.
- **Stopping a run** means stopping its whole process tree (`npx` → node worker → Chromium). Killing only the shell leaves the worker sending events and the browser holding the persistent profile, and the next run fails with `Opening in existing browser session`. Stop only processes whose path is under `ms-playwright` or whose command line is this run's `playwright test`, never the user's own browser.
- Re-record only the failed case (`--grep "#3"`). Each run writes to its own `artifacts/<timestamp>/`, so the videos of the cases that already passed survive, and `results/<case>.json` of the re-recorded case is replaced. Never delete `artifacts/` or `media/` by hand between runs: the evidence of the other cases lives there.
- Cases with nothing on screen (an event-driven function `isolated`, an API driven by direct calls): copy `assets/playwright/helpers/event-driven.ts` into `specs/` and use `livePanel()` after every step. It renders what was sent and what each system answered (orchestration status, entity state, the downstream `GET`), so the `record` run films a video that explains itself. `sendQueueMessage()`, `postEventGridToFunction()` and `sendServiceBusMessage()` deliver to each trigger type, and `DurableFunctions` reads the orchestrations and entities of any Durable Functions app, locally or in DEV.
- Each case should be independent: create its own prerequisite data inside the case (the record the operation under test acts on), so a case can be re-recorded alone.
- If neither fits, record the report walkthrough after building the evidence:
  ```bash
  node "$SKILL/bin/build-evidence.mjs" .test-pr && cd .test-pr/e2e && TEST_PR_DIR=.. npx playwright test --project=report
  ```
  then copy the walkthrough video into `results/` as the case's `video` (or reference it from `run.json`) and build the evidence again.
- An API or BFF `isolated` is driven **through its own Swagger UI** (`/swagger/index.html`), so the video shows the request, the curl and the response. Copy `assets/playwright/helpers/swagger.ts` into `specs/`:
  ```ts
  const swagger = new SwaggerUi(page, `${API}/swagger/index.html`);
  await swagger.open();
  const create = await swagger.prepare('POST', '/<resource>');            // expand + "Try it out"
  await swagger.fill(create.operation, { params: { 'X-…': '…' }, body });  // params by name, JSON body
  let result;
  await evidence.step('POST /<resource>', async () => { result = await swagger.execute(create.operation); },
    { mark: { target: create.executeButton, label: 'Create …' } });
  await evidence.check('Answers 200 with the id', 'http', async () => expect(result.status).toBe(200),
    { mark: [{ target: result.statusCell, label: `${result.status}` }, { target: result.bodyCell, label: 'created id' }] });
  ```
  Paths are the documented ones (`/orders/{id}`), with `{id}` filled through `params`. Headers the document marks as required (an application-name or tenant header, for instance) go in `params` too: Swagger UI refuses to send the request without them, and `execute()` then fails at once naming the missing field. A required API key goes in with `swagger.useApiKeyHeader(apiBase, header, value)`, never typed into the "Authorize" dialog where the video would show it. Read the header name from `components.securitySchemes` in the OpenAPI document. Scalar-only APIs: drive the same operations with `request` and show them in `livePanel()`.
- **Personal data in the answers** (names, emails or phone numbers, even in DEV): mask it at the network level before the page renders it, so no frame of the video shows it — `page.route('<api>/**', async (r) => { const res = await r.fetch(); await r.fulfill({ response: res, body: mask(await res.text()) }); })`. Assert on the real answer through `request`, not on the masked page. Say in `run.json` notes that it was masked.
- **Clean up what the run creates — and only that — whatever happens.** Give every record `uniqueMarker()` in its code or name, call `trackCreated(kind, id, caseId)` as soon as the create answers, and delete in a `finally` (or `afterAll`) with `assertCreatedByThisRun(kind, id)` before each delete and `trackDeleted(kind, id)` after it. A record whose id was never read (the case failed between the create and the answer) may be found by **this run's exact marker** and deleted after checking it carries that marker; nothing broader. The evidence lists what was created and anything left in DEV.
- Data-driven API cases do it by declaration: `"creates": { "kind": "order", "idFrom": "id", "cleanup": { "method": "DELETE", "path": "/orders/{id}" } }`, and `{{marker}}` in the call's body or parameters. A write runs exactly once (no repeat and no base call), so it never creates twice.

## 5. Build and publish the evidence

```bash
node "$SKILL/bin/build-evidence.mjs" .test-pr
node "$SKILL/bin/publish-evidence.mjs" .test-pr --org <org> --project <project> --repo <repo> --pr <id>   # add --dry-run for --no-publish
```

`build-evidence.mjs` takes every case of `cases.json`, the recorded ones with their results and the rest with their `blocked` / `not-run` status and reason, and produces `media/<case>.mp4` (H.264: Azure DevOps refuses `.webm` attachments), `media/<case>.gif` (a slideshow of the case's screenshots, ≤ 9 MB, renders inline in a PR), `evidence.md` (with `{{gif:…}}`/`{{video:…}}`/`{{shot:…}}` placeholders), `evidence.html`, `attachments.json` and `summary.json`. It adds `openapi-diff.md` when there is one.

`publish-evidence.mjs` uploads the attachments, fills their URLs in (`evidence.final.md`) and posts the evidence to the description or a comment, by the rule in SKILL.md (step 6). A file the platform refuses (type, size) is reported and its link dropped; the rest is still published. It refuses evidence that looks like it carries a secret, and writes `published.json` with where it went.

Other platforms: `ATTACH_FILE` each entry of `attachments.json`, write `{ "<placeholder>": "<url>" }` to `.test-pr/urls.json`, run `build-evidence.mjs .test-pr --urls .test-pr/urls.json` (→ `evidence.final.md`), and place it with `UPDATE_PR` / `CREATE_COMMENT` by the same rule.
