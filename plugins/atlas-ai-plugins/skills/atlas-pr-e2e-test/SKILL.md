---
name: atlas-pr-e2e-test
description: "Test a pull request for real and leave the evidence on it: work out the test cases from the PR and its work item, run the PR's code locally or in DEV, drive each case with Playwright (through the component's own API docs page, its queue or webhook, or the whole chain of services up to the UI), check every expected result, and post the cases, their results, a GIF per case and the videos to the PR. Always ends with a result, even when the environment blocks it. Use this skill whenever the user wants to test, try, verify, demo or record a PR — phrases like 'prueba la PR', 'pruébalo en la UI', 'graba un vídeo de la PR', 'test this PR end to end', 'haz el caso en DEV', 'confirma que funciona y deja el vídeo en la PR', or the /test-pr command. Detects on its own what the PR changed (UI, BFF, API, event-driven function), the chain of services from that component up to the UI, the DEV URLs and how to run each piece."
version: 1.0.0
---

# atlas-pr-e2e-test

## Purpose

Prove that a pull request does what it says, the way a reviewer would check it by hand, and leave that proof on the PR — with one command and no further input in the usual case:

1. Work out **what the PR changed** and **which cases prove it**, from the diff, the PR description and its work item.
2. Work out **how that component is reached** — on its own, and through the chain of services up to a UI — without being told.
3. Run the PR's code **locally** or **in DEV**.
4. Drive each case with **Playwright**, record it, and check every expected result: on screen, in the HTTP answers, and downstream.
5. Post the cases, their results and the recordings to the PR.

**Always a result.** When something blocks a level of testing, the run goes down a level instead of stopping (see [Levels](#levels)), and the PR still gets the test cases with a status for each.

**Stack.** Built for .NET services on Azure with PRs on Azure DevOps, like the other Atlas skills: ASP.NET APIs and BFFs, Blazor or SPA front ends, Azure Functions (including Durable Functions). Nothing in it is tied to one company or domain. On another platform, publishing goes through that platform's `atlas-pr-platform` adapter. **What it installs**, once per machine and without admin rights: Playwright and Chromium (`~/.atlas/test-pr/playwright` and Playwright's browser cache) and, when the machine has none, ffmpeg (`~/.atlas/test-pr/tools/ffmpeg`). In each repo only `.test-pr/`, excluded from git.

## Inputs

| Input | Values | When missing |
|-------|--------|--------------|
| PR | URL | The PR this conversation already worked on, else the current branch's open PR (`atlas-pr-platform` `FIND_OPEN_PR`). None → test the current branch against its target, no publishing |
| Where | `dev` · `local` (also `--dev` · `--local`) | The profile's default (below) |
| Extra instructions | free text in the prompt: more or specific cases, an end-to-end test across several components | The PR's component on its own (*isolated*), with the cases from the diff and the work item |
| `--no-publish` | flag | Publish at the end |

Defaults are applied, not asked. Ask only when the default cannot run and the alternatives need a decision (e.g. `dev` on a commit DEV does not run: deploy the branch, or run `local`).

## Profiles

Classify the projects the PR touched ([topology-discovery.md](references/topology-discovery.md), section 1), then follow the profile. A repo holding several types gets one profile per project touched.

| | **API / BFF** | **Middleware (Function)** | **UI** |
|---|---|---|---|
| Default | `local` | `local` (Azurite / emulators) | `dev` if DEV runs the PR's commit, else `local` |
| Driven through | Its Swagger UI (`helpers/swagger.ts`) from `api-cases` data; Scalar-only → `request` + `livePanel()` | Its trigger, exactly as it receives events, from `event-cases` data (`helpers/event-driven.ts`) + `livePanel()` | The screen, signed in |
| Cases to derive | Per endpoint the diff changes: the happy path, plus the 400 / 404 / 401 / 409 or idempotent repeat **that the code handles** | Per event type the diff handles: processed, same event id repeated (no second effect), an event type it filters out (ignored), prior state missing — **those the code handles** | Per screen or component the diff changes: the change is visible (marked), the action works, no console errors or HTTP ≥ 400 |
| Checked by | HTTP status and body; the effect through a `GET` of the API or the next service. A PR that should not change behaviour (a refactor) is checked **against its base**: the same calls on the target commit, giving the same answers | Its own telemetry (`bin/appinsights-query.mjs`), found by a **marker in a field the function logs** (a subscription, correlation or source id it adds to its trace); orchestration / entity state (`customStatus` too); the effect through a `GET` of the service it writes to | What the screen shows, the HTTP answers the screen got |
| Extra | **Contract diff**: `bin/openapi-diff.mjs` between the base and the PR's OpenAPI document — breaking changes become a case | **Chain check**: does the event or resource the PR handles reach this component in DEV at all? Query the producer's telemetry for it over the last days; none → a finding, even when every case passes. Process logs scanned for errors | Process logs scanned for errors when `local` |
| End to end, only when asked | The UI flow that ends in the changed endpoint | The UI flow that publishes the event | Through the real BFF and APIs, which it already uses |

A **client package** is tested through its consumer.

**First, decide how much there is to test.** `pr-context.mjs` classifies the changed files in `testability`, and the run follows it without asking:

| Verdict | When the PR only changes | What the run does |
|---|---|---|
| `nothing-to-test` | tests, infrastructure as code (Pulumi, Bicep, Terraform), pipelines, docs | Nothing is set up. `run.json` gets `"nothingToTest": "<testability.reason>"` (and `"files"`, `"build"`, `"commit"`), `build-evidence.mjs` writes **"Nothing to test"** with the PR build and the files, and it is published. About 30 seconds. |
| `smoke` | dependency versions and build files (a NuGet or npm bump, `Directory.Packages.props`, a `.csproj`, an SDK version), with or without the above | Start the component and make **one simple call**: API/BFF — `api-run.mjs smoke --context … --project …` does it all in one command (prepare, the contract case and one list `GET` that must answer 200 as in the base, record, publish, clean up: 40 s measured); UI — the home page loads signed in with no errors; middleware — the host starts and lists its functions with no errors. Nothing more. |
| `full` | anything else | The cases come from the diff and the work item, as below. |

A reviewer can still widen a `smoke` run when the bump is a major version of something the code calls directly: say why in the plan.

**Everything the run writes for the PR is in English**: cases, results, notes, findings and the "Nothing to test" message, whatever the language of the conversation or of the UI under test (UI texts quoted from the screen stay as they are).

## Levels

Every run tests the PR's component **on its own** (isolated): an API or BFF through its Swagger UI, a middleware through its trigger, a UI through its screen. More cases, or an **end-to-end** test across several components, only when the prompt asks for them; the skill then adds them to the plan. The run goes down one level when one is blocked, saying why in the evidence:

1. **end to end** — only when asked: from the UI through every hop.
2. **isolated** — the component on its own. The default.
3. **static** — the branch builds (locally, or the PR's build status), and each case is traced to the code that implements it: `"trace": "<file>:<line>"` on the case in `cases.json`, shown in the evidence next to its status. Cases stay 📝 *not run* or ⚠️ *blocked*, with why.
4. **plan** — only the cases and why nothing ran.

Blocked means a missing precondition, not a failing case: no sign-in, a hop that cannot run locally, a DEV deploy the user declined, a tool that cannot be installed, an approval gate. Give each level about **15 minutes** of setup attempts before going down. A case that runs and gets the wrong result is ❌ — a finding, never a reason to change level.

## Time budget

A run should take **under 8 minutes** of wall-clock time when the repository's profile is cached, about 10 the first time. Every tool call the agent makes costs seconds: let the scripts chain the mechanical steps.

**Fast path for an API or BFF on Azure DevOps** (measured: 5 s + 22 s + about 1 min of machine time for 14 cases, plus writing the cases):

```bash
node "$SKILL/bin/pr-context.mjs" <PR url> --clone <the user's clone> --out <clone>/.test-pr/pr.json   # PR, files, work items, builds, checkout
node "$SKILL/bin/api-run.mjs" prepare --context <clone>/.test-pr/pr.json --project <Web API project> [--deployed <DEV url>]
#   → PR and base built and running, probe + samples + contract diff, run.json pre-filled
#   write .test-pr/cases.json (call + expect; the samples give real ids), adjust run.json (ignore new fields, findings)
node "$SKILL/bin/api-run.mjs" finish --context <clone>/.test-pr/pr.json      # record both passes, evidence, publish, clean up
```

**Middleware (event-driven function)**: `pr-context.mjs`, then `setup.mjs` and `func-profile.mjs` (it checks the machine's Core Tools against the app's .NET and says how to update them when they are too old), then its `start.commands` in parallel (Azurite, a local sink for the Durable notifications, the app), then `cases.json` with `event` + `expect` and an `events` block in `run.json`: the data-driven `specs/event-cases.spec.ts` delivers each event, waits for the log line that says it was handled and checks the orchestration that followed (or that none started). No spec to write. Measured: 3 min 39 s end to end for 4 cases.

**UI**: `pr-context.mjs`, `setup.mjs` and `local.mjs start` in parallel, one `explore` pass, then `ui-cases` steps. Find the records the cases need **through the API behind the screen** (one call, or the probe's samples), never by clicking through filters: when none exists, the cases that need one are ⚠️ blocked at once (measured: 8 of the 13 minutes of a UI run went into looking for records that DEV did not have).

Measured on 2026-12-04 (one PR of each kind, `local`): API 8 min 34 s (4 min of it a Swagger wait since fixed: about 4 min 30 s now), UI 13 min (8 of them the record hunt above), middleware 3 min 39 s.

Aim at:

| Phase | Target | How |
|---|---|---|
| Read the PR, write the cases, plan | 1 min | `bin/pr-context.mjs` (one call: PR with its whole description, changed files, work items with their whole description, acceptance criteria and repro steps, PR build, CD runs of the merge commit, and the checkout); then read only the diffs that carry behaviour |
| Access | 20 s | `bin/azure-access.mjs` on the resources the run would touch (from the provisioning files or the profile): send permission on the trigger, subscribers of every topic involved, App Insights readable. **Every run, never from cache**: subscribers and roles change |
| Setup and start | 2 min | `bin/setup.mjs` and every `bin/local.mjs start` launched **in parallel** with the reads above, not after them |
| Probe | 30 s | `bin/openapi-probe.mjs` before any case is written (required headers, docs UI, whether DEV needs a key) |
| Record | 2–3 min | The data-driven spec for APIs; `--max-failures=1` on the first pass |
| Evidence and publish | 1 min | `build-evidence.mjs` then `publish-evidence.mjs` |
| Clean up | 30 s | `bin/local.mjs stop` |

Rules that keep it there:

- **Check access before anything else.** The answers of `azure-access.mjs` decide the level in the first minute: no send permission on the trigger → `local` or static, never a topic the component subscribes to; a topic with subscribers → a yes before anything is published there, by the test or by the component.
- **Run the component, never the unit tests.** The PR pipeline runs them and its result is already in the evidence (the PR build). The run starts the component and drives it the way it is used: an API through its Swagger UI, a middleware with real events on its trigger, a UI on its screen. A case the run cannot drive is ⚠️ blocked or 📝 not run with why, never "covered by unit tests".
- **Test data first, from the API.** Before recording, get the records each case needs from the API that serves them: the `samples` of `openapi-probe`, or one search call (run the API locally when DEV needs a key). A precondition that no record meets is a ⚠️ blocked case with that reason, decided in the first minutes; creating such a record on DEV is a shared change when it reaches other systems (rule 2).
- **Check the preconditions of a case in code, then on one record.** When a UI action only shows with a permission or a state (an "allowed actions" model, a role, an open record), read that condition in the component first and check it on one record. If the user lacks it, the cases that need it are ⚠️ blocked at once with that reason — never scan many records hoping for one.
- **Decide writes in the plan, never mid-recording.** For a middleware, read what each case's orchestration does after the filter (its activities, the HTTP clients they call, the tables or topics they write) before recording. A case that writes to a DEV service or publishes to a topic with subscribers goes into the plan's one question (rule 2), or is ⚠️ blocked from the start. A recording never stops to ask.
- **Decide, don't search.** One quick probe per question, then the rule: DEV answers 401/403 to a data call → compare against the base commit run locally ([environments.md](references/environments.md), *The base, side by side*). Never hunt for a deployed app's keys or secrets.
- **Decide masking before recording.** If the answers carry personal data (names, contact details), set `api.mask` in `run.json` up front, so the first recording is the final one.
- **Fail fast.** Record with `--max-failures=1`: when the first case fails because of the test (a missing header, a selector), every other case would fail the same way after its full timeout.
- **Parallel when nothing can collide.** Reads, rejected requests and cases that only touch data they create themselves run several at once (`@parallel`, `TEST_PR_WORKERS=4`); updates of shared records, competing creates and event-driven cases run one by one. When in doubt, serial ([recording.md](references/recording.md), *Record*).
- **Nothing on the user's screen.** Browsers headless, processes in hidden windows; the only window a run opens is the `login` project's, when a UI needs a session the profile does not have.
- **One recording.** Explore only when a UI control cannot be found from its source; APIs need no exploring.
- **Readable videos.** Marks stay on screen `TEST_PR_HOLD_MS` (default 2000 ms; `0` turns it off) so a reviewer can read what was clicked or checked, only in recorded videos (`explore` does not wait); Swagger UI and the live panels use large fonts, and the answer is scrolled into view after Execute. Keep it: a video nobody can read is no evidence.
- **Reuse.** The cached profile gives the run command, port, docs path, required headers, the test data that worked and its notes. Trust it after the quick check in [topology-discovery.md](references/topology-discovery.md), section 6.

## Safety rules

These are hard rules. A step that would break one is skipped and reported, and the run carries on at a lower level.

1. **DEV data only.** The code under test runs `local` or in `dev`, but every system it reads from or writes to is DEV (or a local emulator): never PRE, UAT, staging, test, demo or PRO. Before any call, resolve every base URL, connection string, storage account, topic and App Configuration label the run will touch, and stop that path if any is not DEV (`-pro`, `prod`, `-pre`, `uat`, `staging`, non-DEV labels or subscriptions). That includes where a write lands: a DEV service can still route a write to another environment's tenant or store through its own configuration. When that cannot be ruled out, do not write through it.
2. **Shared DEV changes are confirmed one by one.** Deploying a branch to DEV, disabling a DEV trigger, changing a DEV setting, or publishing to a DEV topic that other teams subscribe to replaces or reaches what the whole team uses. Each one is announced with what it changes and how it is restored, and needs an explicit yes. Approval of one does not cover the next.
3. **Restore what you changed**, even when the test fails or is interrupted: redeploy the last `main` build, re-enable the trigger, put the setting back. Record what to restore *before* changing it, in `.test-pr/restore.md`, so a crashed run can still be undone.
4. **Only what this run created is changed or deleted.** Create the records a case needs through the system itself, with this run's marker (`runMarker()` / `uniqueMarker()`: `TEST-PR-<prId>-<run>`) in a free-text field, and write each one to the run's ledger (`trackCreated()`, `.test-pr/created.jsonl`) the moment its id is known. Clean-up deletes the ledger's records and nothing else: `assertCreatedByThisRun()` before every delete, never a delete by a broad filter, never a record of an earlier run or of anyone else, never an existing record "borrowed" for a case. What could not be deleted is listed as left in DEV in the evidence.
5. **Publishing is part of the command.** What is posted is only what the run produced (cases, results, recordings), and `bin/publish-evidence.mjs` refuses text that looks like a secret. `--no-publish` keeps everything local.
6. **Secrets stay local.** Browser profiles, tokens and setting overrides live under `~/.atlas/test-pr/`, never in the repo, never on screen, never in the evidence.

## Workflow

### 1. Read the PR and write the cases

On Azure DevOps, `bin/pr-context.mjs <PR url> --clone <dir>` gives all of this in one call and checks the code out by the rules of step 4. Elsewhere, through `atlas-pr-platform` (`RESOLVE_REPO`) and the platform's read tools:

- PR: title, **the whole description**, source/target branch, status, last source commit, last merge commit, **latest build status** (it goes in the evidence).
- Changed files (metadata first; read diffs only of the files that carry behaviour).
- Linked work items (PBI, bug…): **the whole description** (goal, behaviour, notes, out of scope), the **acceptance criteria** and, for a bug, the **repro steps**.

Read the PR description and every work item description **in full** before writing a case, not only the acceptance criteria: the behaviour, edge cases, defaults and what is explicitly out of scope are usually there, and each becomes a case or a reason not to test something.
- The repo's request files (`.http` / `.rest`) and `README.md` / `AGENTS.md` on the source branch: ready-made requests and events. Prefer them over inventing one (see *Where the example events and requests are*, below).

**Where the example events and requests are**, in this order (never invent a payload while the repo has one):

1. The repo's request files: `.http` / `.rest` (often `eventgrid-requests.http`, `requests.http`), one block per call. `bin/func-profile.mjs` lists them per function (`examples`: file, line, title).
2. The repo's `README.md` / `AGENTS.md`: a *Test* / *How to try it* section with payloads.
3. The publisher's event class (in its repository), serialized as the publisher does: its property casing and enum format.

Copy the shape, never the identity: give each event a new key and the run's marker, so the component works on the run's own record. An example that points at an existing record (a shared test customer, order or user) is not sent as it is.

Write the cases **now**, before any environment work, so they exist whatever happens later: `.test-pr/cases.json`.

```json
{ "cases": [
  { "id": "1", "title": "<what it proves>", "source": "AC 2 | <file changed> | profile",
    "steps": ["<action>", "…"],
    "expected": [{ "what": "<checkable result>", "where": "screen | http | downstream" }],
    "data": "<test data and how it is created>",
    "trace": "<file>:<line> that implements it (shown when the case cannot run)" }
] }
```

What the run learns beyond pass/fail goes to `run.json` → `"findings": [{ "severity": "warning" | "info", "text": "…" }]`: a gap in the chain, a pre-existing bug, a subscriber that appeared. The evidence shows them first, and the PR thread stays Active.

- One happy path per behaviour the PR adds, plus the edge cases its profile lists **that the code actually handles**. Not a regression suite.
- Each expected result names where it is checked.
- `build-evidence.mjs` renders this list, so a case that never runs still reaches the PR, with a `status` (`blocked` / `not-run`) and a `reason` added to it.

A **completed** PR is still testable, from its merge commit; its evidence goes in a comment.

### 2. Discover the topology

Follow [references/topology-discovery.md](references/topology-discovery.md), starting from the cached profile `~/.atlas/test-pr/profiles/<repo>.json` when there is one (section 6 there). Walk **up** to the UI only when an end-to-end test was asked for; otherwise only walk **down**, to know what to observe. Output, written to `.test-pr/topology.md`:

```
UI        <Ui repo>            (Blazor/SPA)    <Component> on route /<area>/<page>
  → BFF   <Bff repo>           (Minimal API)   POST <resource>/{id}/<action>
  → API   <Api repo>           (Minimal API)   publishes <EventName> → Event Grid topic <Topic>
  → FUNC  <Middleware repo>  ◀ PR              queue <queue-name>
  → API   <Downstream repo>    (Minimal API)   POST <resource>/<action>
Observe:  GET on <Downstream> for the record, GET on <Api> for the written-back value, App Insights by event id
```

Every hop carries the evidence it was found from (file and line, or search hit). A hop that could not be proven is marked `?`. It blocks an end-to-end test only, and is asked about only when one was asked for; otherwise the run stays isolated.

### 3. Plan

Resolve where it runs (the argument, else the profile's default) against [references/environments.md](references/environments.md), which lists per component type what `local` and `dev` need. Then show the plan in one block and carry on, without waiting:

```
PR !<id> — <title>        Type: <API | BFF | Middleware | UI>   Build: <status>
Where: local (default for an API)      Level: isolated
Chain: <one line>
Cases: #1 <title> → <expected> · #2 …
Touches in DEV: nothing | <data it creates, marked TEST-PR-<id>> | <changes needing a yes>
```

Stop for an answer only for a shared DEV change (rule 2), or a decision the defaults cannot take.

### 4. Prepare the environment

Per [references/environments.md](references/environments.md):

1. **Pull first, always.** Active PR: its source branch. Completed PR: its target branch, verifying it contains the merge commit.
2. `node "$SKILL/bin/setup.mjs" <repo>`: `.test-pr/` excluded from git, the Playwright project scaffolded (dependencies installed once per machine), tools checked.
3. Build, then start each local hop with `bin/local.mjs start <name> --cwd <dir> --ready "<log line>" -- <command>` on a fixed port with its downstream URLs overridden — the PR and, for an API, the base commit side by side — or check (or deploy, with a yes) the PR's commit in DEV. `start` returns when the process is ready and logs to `.test-pr/logs/<name>.log`.
4. API / BFF: `bin/openapi-probe.mjs <PR url> --deployed <DEV url> --out .test-pr/api.json` (required headers, docs UI, whether DEV needs a key), then `bin/openapi-diff.mjs <base> <PR>`. Save the base OpenAPI document **before** anything is deployed.

A step that cannot succeed within the level's time box → go down a level ([Levels](#levels)) and record why in `run.json`.

### 5. Drive, record, check

Per [references/recording.md](references/recording.md). **API / BFF**: no spec to write — give each case a `call` and an `expect` in `cases.json` and the `api` block in `run.json`; `specs/api-cases.spec.ts` drives them through Swagger UI and compares them with the base. **UI**: explore every screen the cases need in one pass (`specs/explore.spec.ts`), then give each case `ui` steps in `cases.json` and the `ui` block in `run.json`; `specs/ui-cases.spec.ts` drives them. **Event-driven**, and UI flows the steps cannot express: one spec per case with `evidence.step()` / `evidence.check()`. Record a clean run, and decide for each failed check whether it is the test (fix and re-record that case) or the PR (that is the finding). Then scan the local process logs for runtime errors.

### 6. Build and publish

```bash
node "$SKILL/bin/build-evidence.mjs" .test-pr
node "$SKILL/bin/publish-evidence.mjs" .test-pr --org <org> --project <project> --repo <repo> --pr <id>   # Azure DevOps
```

`build-evidence.mjs` merges `cases.json` with the recorded results (a case without a recording keeps its `blocked` / `not-run` status and reason) and writes `evidence.md`, `evidence.html`, a GIF per recorded case and `attachments.json`.

`publish-evidence.mjs` uploads the attachments and posts the evidence by one rule:

- **Active PR**, and the current description plus the evidence fit the description limit (Azure DevOps: 4000 characters) → the evidence goes in the description, between `<!-- test-pr:start -->` / `<!-- test-pr:end -->` (it replaces an earlier `## Test evidence` section).
- Otherwise → the evidence goes in a **PR comment**, and the description gets a summary a reviewer sees first: the headline, one row per case with its result, the first recording (GIF), and the link to the comment, shortened until it fits.
- **Completed / abandoned PR** → comment only.
- A re-run **updates** its earlier comment and section instead of adding new ones. The comment's thread is always left **Active**: Azure DevOps collapses resolved threads, and evidence nobody sees is wasted. The author resolves it once read (`--resolved` posts it resolved).
- When another tool rewrites the description afterwards (a regenerated PR description), the summary is gone: a re-run, or `publish-evidence.mjs` alone, puts it back.

`--no-publish` → run it with `--dry-run`: it prints where each part would go and posts nothing. On another platform, do the same with `atlas-pr-platform` (`ATTACH_FILE`, `UPDATE_PR`, `CREATE_COMMENT`).

### 7. Clean up

Stop every local process **with its whole process tree** — `bin/local.mjs stop` does it for every process the run started: `dotnet run`, `func` and `npx` leave children (the app, Chromium, workers) that keep ports and the browser profile busy. Delete what the run's ledger lists, and only that (rule 4), remove any worktree, restore everything listed in `.test-pr/restore.md` (rule 3), and save what discovery learnt to the repo's cached profile. Leave the user's clone on the branch you pulled. Keep `.test-pr/` until the user deletes it.

## Result

End with, every time — including runs that went down to *static* or *plan*:

```
PR !<id> — <title>
Type: <API | BFF | Middleware | UI>   Where: dev | local   Level: <reached> (<why lower, if it is>)
Chain: <one line>
Cases: ✅ <n> · ❌ <n> · ⚠️ <n> · 📝 <n>      <❌ #k: expected …, got …>
Evidence: <PR description | PR comment URL | "not published: <why>">
Restored: <what was restored, or "nothing changed in DEV">
```

A failing case is a valid outcome — report it as a finding on the PR's behaviour, with the evidence, not as a failure of the test run.
