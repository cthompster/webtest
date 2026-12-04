import { defineConfig, devices } from '@playwright/test';

const OMS_URL = 'http://localhost:3100';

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
  webServer: {
    command: 'node mock-oms/server.mjs',
    url: `${OMS_URL}/health`,
    reuseExistingServer: !process.env.CI,
    stdout: 'ignore',
  },
});
