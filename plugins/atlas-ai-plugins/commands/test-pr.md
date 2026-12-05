---
description: Test a PR for real (locally or in DEV), record it and post the evidence and the test cases to the PR
argument-hint: "[dev | local] [PR url] [--no-publish] [anything else, in your own words]"
---

Test this pull request and leave the evidence on it, by running the **atlas-pr-e2e-test** skill: $ARGUMENTS

One command is enough: `/test-pr dev` or `/test-pr local`, on the PR of this session, and the evidence ends up on the PR. Everything else has a default.

## Arguments

Any order. `dev` and `local` also work with `--` in front.

- **PR url** — optional. Without it: the PR this conversation already worked on, else the open PR of the current branch (`atlas-pr-platform` `FIND_OPEN_PR`). No PR at all → build the evidence for the current branch against its target, `--no-publish`, and say so.
- **`dev`** — test what runs in DEV. If DEV does not run the PR's commit, offer to deploy the branch there (needs a yes, restored afterwards) or to run it `local` instead.
- **`local`** — run the PR's code on this machine, against DEV for everything else.
- Left out → the default of the PR's component type (see the skill's *Profiles*). Never asked unless the default cannot run.
- **`--no-publish`** — build the evidence and stop before touching the PR.
- **Anything else, in your own words** — more or specific cases ("also test an expired token"), or an end-to-end test across several components ("test it from the UI through the BFF"). Without it, the run tests the PR's component on its own: an API through its Swagger UI, a middleware through its trigger, a UI through its screen.

## How it runs

0. Classifies the PR from its changed files: only tests, infrastructure, pipelines or docs → publishes **"Nothing to test"** and stops; only dependency versions (a NuGet or npm bump) → a **smoke** run: start it and one simple GET or page load; anything else → the full run below.
1. Shows the plan in one block: component type, chain, the cases with their expected results, where it runs and why, and anything it will change in DEV. It does **not** wait for a go unless something in the plan needs one (below).
2. Runs, records and checks every case.
3. Publishes: the test cases with their results, one GIF per case, the videos and the key screenshots. In the PR description when it fits, else in a PR comment with a short summary in the description. A new run replaces its earlier evidence instead of adding a second copy.

## Asks only for

- **Shared DEV changes**: deploying the branch to DEV, disabling a DEV trigger, changing a DEV setting, sending to a DEV topic other teams subscribe to. One yes each.
- A hop of the chain it could not prove, when an end-to-end test was asked for.

## Hard rules

- **English** in everything posted to the PR.
- **DEV data only**: the code runs `local` or in `dev`, but everything it reads or writes is DEV — never PRE, UAT, test or PRO, not even to read.
- **Only this run's data is deleted**: what the test created (recorded with the run's marker as it is created), never anything that existed before or that someone else created.
- **Always a result.** Whatever blocks it, the run ends with the test cases and a status for each (✅ passed · ❌ failed · ⚠️ blocked, with why · 📝 not run) on the PR, never with nothing.
- **Always pull first**, in my clone of the PR's repository: the source branch of an active PR, or the target branch of a completed one, checking that it contains the merge commit. Fast-forward only, never over uncommitted work.
- **Never commit or push** in the repo under test. The run's files live in `.test-pr/`, excluded from git.
- **Restore DEV** at the end, pass or fail, and say what was restored.
- **No secrets** in anything posted: the publisher refuses evidence that looks like one.

## Ending

Finish with the skill's *Result* block, and the PR URL (or the comment URL) as the last line when the evidence was published.
