import { defineConfig, devices } from '@playwright/test';

const OMS_URL = 'http://localhost:3100';

// Projects named on the command line (`--project=x` or `--project x`). The mock OMS only needs to
// start when the api project will run: that is, when no --project is given, or api is one of them.
const argv = process.argv;
const selectedProjects = argv.flatMap((arg, i) =>
  arg.startsWith('--project=') ? [arg.slice('--project='.length)] : arg === '--project' ? [argv[i + 1]] : [],
);
const needsOms = selectedProjects.length === 0 || selectedProjects.includes('api');

export default defineConfig({
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  // On CI, annotate failures inline in the GitHub UI. Every run writes the HTML report, and a JSON
  // report that scripts/summarize-results.mts turns into a failure and flaky-test summary.
  reporter: [
    process.env.CI ? ['github'] : ['list'],
    ['html', { open: 'never' }],
    ['json', { outputFile: 'reports/results.json' }],
  ],
  use: {
    trace: 'on-first-retry',
  },
  projects: [
    // UI tests against the live TodoMVC demo, in three browsers.
    ...(['chromium', 'firefox', 'webkit'] as const).map(name => ({
      name,
      testDir: './tests/e2e',
      use: {
        ...devices[{ chromium: 'Desktop Chrome', firefox: 'Desktop Firefox', webkit: 'Desktop Safari' }[name]],
        baseURL: 'https://demo.playwright.dev',
      },
    })),
    // API tests against the mock order management service. No browser needed.
    {
      name: 'api',
      testDir: './tests/api',
      use: { baseURL: OMS_URL },
    },
  ],
  // Starts the mock OMS for the API tests (and reuses one you already have running locally).
  // UI-only runs skip it, so they don't depend on port 3100.
  webServer: needsOms
    ? {
        command: 'node mock-oms/server.mjs',
        url: `${OMS_URL}/health`,
        reuseExistingServer: !process.env.CI,
        stdout: 'ignore',
      }
    : undefined,
});
