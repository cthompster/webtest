# CLAUDE.md

Test automation suite in TypeScript: Playwright UI tests for the live TodoMVC demo at
`https://demo.playwright.dev/todomvc`, Playwright API tests and a K6 load test for a mock order
management service in `mock-oms/`, and a script that summarizes results and asks Claude to triage
failures. The mock OMS is the only application code here. See `README.md` for the human-facing
overview.

## Commands

- Run everything: `PLAYWRIGHT_HTML_OPEN=never npx playwright test`
  (without `PLAYWRIGHT_HTML_OPEN=never`, a failure opens a report server that blocks the shell).
- Narrow it down: `--project=chromium|firefox|webkit|api`, a file path, or `-g "<test name>"`.
- Type-check: `npm run typecheck`. Run it after changing any `.ts` file.
- Load test: start `node mock-oms/server.mjs` in the background, then `k6 run perf/orders-load.js`.
  Stop the server afterwards. Playwright starts the server itself for the API tests.
- Summarize the last run: `node scripts/summarize-results.mts reports/results.json`.
- Readable output: add `--reporter=line` or `--reporter=dot`. Note this replaces the HTML
  reporter, so `playwright-report/` is not updated.
- Check for flakiness: `npx playwright test --repeat-each=5 --retries=0`.
- `npx playwright show-report` and `--debug` / `--ui` are interactive and long-running: run them in
  the background, and stop them when done.

## Layout

- `playwright.config.ts`: three browser projects (`tests/e2e`, live site) and an `api` project
  (`tests/api`, `http://localhost:3100`), the `webServer` that starts the mock OMS (skipped when
  `--project` names only browsers), reporters
  (HTML and `reports/results.json` always; GitHub on CI), and CI-only `retries: 2` and `forbidOnly`.
- `tests/e2e/fixtures.ts`: the `test` that UI specs import. An auto fixture opens `/todomvc` and
  adds the `todos` option (set with `test.use({ todos })`) before every test.
- `tests/e2e/helpers.ts`: shared helpers. Use these rather than re-implementing them.
  - `addTodo` / `addTodos`: type into "What needs to be done?" and press Enter.
  - `storedTodos`: read the `react-todos` key from `localStorage`.
  - `todoItem(page, title)`: the `todo-item` row containing that text.
- `tests/e2e/<feature>.spec.ts`: one file per feature. Small file-local helpers (`toggle`,
  `filterLink`, `startEditing`, `clearCompletedButton`) live at the top of the file that uses them.
- `tests/api/fixtures.ts`: the `oms` fixture (a typed `OrderApi` client), `expectJson`, and
  `clientOrderId()`. `tests/api/orders.spec.ts`: the API tests.
- `mock-oms/server.mjs`: in-memory OMS, no dependencies. Endpoints: `GET /health`,
  `POST /orders`, `GET /orders[?status&symbol]`, `GET /orders/:id`, `POST /orders/:id/fills`,
  `POST /orders/:id/cancel`. Orders go NEW → PARTIALLY_FILLED → FILLED, or → CANCELED.
- `perf/orders-load.js`: K6 order flow and thresholds.
- `scripts/summarize-results.mts`: run directly by Node (type stripping). Uses `claude-opus-5-5`
  with server-side refusal fallbacks; it must never exit non-zero.
- `.github/workflows/playwright.yml`: a `test` matrix (chromium, firefox, webkit, api), `typecheck`
  and `load` jobs, and a `summary` job that merges the JSON results and runs the summarize script with the
  `ANTHROPIC_API_KEY` secret.
- `.claude/skills/playwright-cli/`: the playwright-cli skill, for exploring the site or debugging a
  test interactively.

## Conventions

- UI specs import `test`/`expect` from `./fixtures`, never from `@playwright/test`. Seed todos with
  `test.use({ todos: TODOS })` in the `describe`, not a `beforeEach`. Tests are independent: each
  gets a fresh browser context with empty storage.
- API tests share one server process across workers. Never assume the order list is empty; use
  `clientOrderId()` for unique IDs and assert that a list *contains* your orders.
- Locate by test ID, role or label (`getByTestId`, `getByRole`, `getByLabel`). CSS classes are only
  used to assert state (`completed`, `selected`).
- Filter links are found with `exact: true`. Role names match substrings by default, so this is a
  precaution: no other link on the page currently contains "All", "Active" or "Completed".
- Tests that change todos check the result on the page **and** in `localStorage`. The filter tests
  only check the page, since filtering doesn't change saved data.
- UI tests must pass in all three browsers.

## Gotchas (each one has bitten this suite before)

- **Storage lags the UI.** The app renders before it writes `localStorage`. Always assert storage
  with `expect.poll(...)`, and wait for storage to match before `page.reload()`. A single read or
  an immediate reload caused an intermittent failure.
- **`check()` / `uncheck()` hang when the row leaves the view.** On the Active or Completed filter,
  toggling a todo removes it, and `check()` waits forever to see it checked. Use `click()` there and
  assert the result separately (see the comment in `tests/e2e/filters.spec.ts`).
- **`--debug` and `expect.poll`.** Debug mode removes the test timeout but not the 5 s `expect`
  timeout, and the Inspector pauses inside the poll's `page.evaluate`, so stepping through an
  `expect.poll` line times out. This is expected; the user chose not to change the config for it.
- **A string `data` is JSON-encoded.** `request.post(url, { data: '{bad' })` sends `"{bad"`, a
  valid JSON string, so a malformed-body test silently tests something else. Send raw bytes with
  `data: Buffer.from(...)` (see `OrderApi.create`).
- **Live site.** Network blips show up as failures that pass on retry. Locally there are no
  retries, so investigate before assuming the app is broken.

## Workflow

- Commit to `main` and push; the push triggers CI. Check it with `gh run list` / `gh run watch`.
- Keep `README.md` (the "What's covered" tables and test counts) in step when adding or removing tests.
