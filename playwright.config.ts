import { defineConfig, devices } from '@playwright/test';

const port = Number(process.env.E2E_PORT ?? 3100);
// Locally the workspace has a pre-installed Chromium; CI installs Playwright's own browser.
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined;

export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  // In CI, failures are also posted as check annotations so they can be read without the full log.
  reporter: process.env.CI ? [['list'], ['github'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    trace: 'retain-on-failure',
    launchOptions: executablePath ? { executablePath } : {},
  },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 900 } } },
    { name: 'phone', use: { ...devices['Pixel 7'], viewport: { width: 375, height: 812 } } },
  ],
  webServer: {
    // `next dev` is used on purpose: demo mode (OC-27) is refused by production builds.
    command: `npx next dev --port ${port} --hostname 127.0.0.1`,
    url: `http://127.0.0.1:${port}`,
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
    // AA_DEMO_CLOCK pins the demo's "now" to 12:00 India time so results don't depend on the hour.
    env: {
      NEXT_TELEMETRY_DISABLED: '1',
      AA_DEMO_MODE: 'true',
      AA_DEMO_CLOCK: '12:00',
      // E-1 Dictionary with the synthetic fixture only (never real data in tests).
      AA_DICTIONARY_ENABLED: 'true',
      AA_DICTIONARY_DATA: 'tests/fixtures/dictionary',
    },
  },
});
