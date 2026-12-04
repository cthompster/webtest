# webtest

A test automation suite in TypeScript that covers three kinds of testing, plus an AI step in CI:

- **UI tests:** 47 [Playwright](https://playwright.dev) tests for the
  [TodoMVC demo](https://demo.playwright.dev/todomvc), run in Chromium, Firefox and WebKit.
- **API tests:** 40 Playwright API tests for a small mock order management service (OMS) that
  ships with the repo: order entry, validation, partial and full fills, and cancels.
- **Load tests:** a [K6](https://k6.io) script that drives the same order flow at 20 virtual
  users, with pass/fail thresholds on latency and error rate.
- **AI triage:** after every CI run, a script summarizes failed and flaky tests and asks Claude to
  group them by likely root cause, with a next step for each.

[![Tests](https://github.com/cthompster/webtest/actions/workflows/playwright.yml/badge.svg)](https://github.com/cthompster/webtest/actions/workflows/playwright.yml)

> The UI tests run against a **live, third-party site**. They need internet access, and a change or
> outage on the demo site can fail them even when nothing here has changed. The API and load tests
> run against the local mock OMS and need no network.

## What's covered

### UI tests (`tests/e2e/`)

| File | Covers |
|---|---|
| `add-todo.spec.ts` | Adding todos, trimming whitespace, ignoring blank input |
| `complete-todo.spec.ts` | Completing and un-completing todos, "Mark all as complete" |
| `edit-todo.spec.ts` | Double-click to edit; Enter, Escape and blur; editing to empty deletes |
| `delete-todo.spec.ts` | The delete button, deleting todos, the empty state |
| `filters.spec.ts` | All / Active / Completed links, `#/` routes, back and forward |
| `counter-and-clear.spec.ts` | The "N items left" counter, "Clear completed" |

Tests that change todos check both the page and the todos saved in `localStorage`, and several
reload the page to check that changes persist.

### API tests (`tests/api/`)

`orders.spec.ts` covers the mock OMS:

| Area | Covers |
|---|---|
| Create order | Limit and market orders; 10 validation cases (symbol, side, quantity, type, limit price); malformed JSON and non-object bodies; duplicate `clientOrderId` rejected instead of double-booked |
| Look up | Read by ID, 404 for unknown IDs, 405 for wrong methods, filtering by status and symbol |
| Fills | NEW → PARTIALLY_FILLED → FILLED, volume-weighted average price (computed from exact fills), overfills, fills on filled orders, limit-price protection for buys and sells |
| Cancel | Cancelling new and partly filled orders, and rejecting cancels of filled or already-cancelled orders |

### Load test (`perf/orders-load.js`)

Each virtual user creates a limit order, fills it in two parts, reads it back, then creates and
cancels a market order. It ramps to 20 users over 10 s, holds for 20 s, and ramps down. The run
fails if:

| Threshold | Limit |
|---|---|
| Failed requests | under 1% |
| All requests | p95 under 200 ms, p99 under 500 ms |
| Create order | p95 under 150 ms |
| Create-to-filled time (3 requests) | p95 under 600 ms |
| Functional checks | over 99% pass |

### AI triage (`scripts/summarize-results.mts`)

Reads Playwright's JSON report and writes a table of passed, failed and flaky (passed on retry)
tests per project. If anything failed or was flaky, it sends the test names and error messages to
Claude (`claude-opus-5-5`, via the Anthropic SDK) and adds its triage: failures grouped by likely
cause (product bug, test bug, timing, or environment), the evidence, and a next step. On CI this
goes to the run's summary page. It never fails the build.

## Getting started

You need Node.js (an LTS version). For load tests you also need [K6](https://grafana.com/docs/k6/latest/set-up/install-k6/).

```bash
npm ci                      # install dependencies
npx playwright install      # download Chromium, Firefox and WebKit
npm test                    # run all UI and API tests
```

## Running tests

| Goal | Command |
|---|---|
| Everything (UI + API) | `npm test` |
| UI tests only, all browsers | `npm run test:e2e` |
| API tests only | `npm run test:api` |
| One browser | `npx playwright test --project=firefox` |
| One file | `npx playwright test tests/e2e/filters.spec.ts` |
| Tests whose name matches | `npx playwright test -g "deletes a single todo"` |
| Watch in a visible browser | `npx playwright test --headed` |
| Interactive UI mode | `npx playwright test --ui` |
| Step through in the Inspector | `npx playwright test -g "<name>" --project=chromium --debug` |
| Open the last HTML report | `npx playwright show-report` |
| Load test | `npm run oms` in one terminal, `npm run load` in another |
| Summarize the last run | `npm run summarize` |
| Type-check | `npm run typecheck` |

Playwright starts the mock OMS on port 3100 by itself (and reuses one that's already running), so
the API tests need no setup. The load test does not, so start it with `npm run oms` first.

Reports are written to `playwright-report/` (HTML) and `reports/results.json` (JSON), and failure
details (screenshots, traces) to `test-results/`. All are git-ignored.

For the AI triage locally, sign in with `ant auth login` or set `ANTHROPIC_API_KEY`. Without
either, `npm run summarize` still prints the results table.

**Debugging tip:** in `--debug` mode, `expect.poll` keeps its 5-second limit while the Inspector is
paused. When you reach a line that uses `expect.poll`, click **Resume** (F8) rather than stepping
through it, or it times out.

## Project layout

```
.github/workflows/playwright.yml   CI: UI tests per browser, API tests, load test, AI summary
playwright.config.ts               projects (3 browsers + api), retries, reporters, mock OMS server
mock-oms/server.mjs                the mock order management service (no dependencies)
perf/orders-load.js                K6 load test and thresholds
scripts/summarize-results.mts      results table + Claude triage
tests/
  e2e/
    fixtures.ts                    opens the app and seeds todos before each test
    helpers.ts                     shared actions: addTodo, addTodos, storedTodos, todoItem
    *.spec.ts                      one file per feature
  api/
    fixtures.ts                    typed OMS client (`oms` fixture) and response helpers
    orders.spec.ts                 order API tests
```

## Writing a new test

**UI:** put it in the spec file for that feature, or add `tests/e2e/<feature>.spec.ts`.

1. Import `test` and `expect` from `./fixtures`, not `@playwright/test`. The fixture opens
   `/todomvc` before every test. To start with todos, add `test.use({ todos: [...] })` to the
   `describe` block.
2. Find elements by test ID, role or label (`getByTestId('todo-item')`,
   `getByRole('button', { name: 'Delete' })`), not by CSS selectors.
3. Check saved data with `expect.poll(() => storedTodos(page))`, never a single read, and wait for
   the save before calling `page.reload()`. The app updates the page before it writes to storage.
4. Run it in all three browsers before you push.

**API:** import from `./fixtures` and use the `oms` fixture. `oms.createOk(...)` and
`oms.fillOk(...)` assert success for setup steps; the raw methods (`oms.create`, `oms.fill`,
`oms.cancel`) return the response so you can test errors with `expectJson(response, status)`.
Tests share one server, so never assume the order list is empty, and use `clientOrderId()` for
unique IDs.

## Continuous integration

GitHub Actions runs on every push to `main`, on pull requests, daily at 06:00 UTC, and on demand.

- **test:** one job each for chromium, firefox, webkit and api. Failed tests are retried up to
  twice, and each job uploads its HTML report and JSON results (plus traces when something fails)
  for 14 days.
- **typecheck:** runs `tsc` on its own, so a type error never stops the tests from reporting.
- **load (k6):** starts the mock OMS and runs the load test; a missed threshold fails the job.
- **summary (AI triage):** after the test jobs, merges their results and writes the summary to the
  run page, with a warning for any project whose job produced no results. Add an `ANTHROPIC_API_KEY` repository secret (Settings → Secrets and variables →
  Actions) to turn on the Claude triage; without it the job still writes the results table. Use
  a key created inside a workspace; for a key that isn't scoped to one, also add the workspace ID
  (`wrkspc_...`) as an `ANTHROPIC_WORKSPACE_ID` repository variable on the Variables tab.
