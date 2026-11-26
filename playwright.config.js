// Browser tests for keyboard/video workflows. Uses system Google Chrome (H.264 support) by default;
// set PW_CHANNEL= (empty) to use Playwright's bundled Chromium instead.
import { defineConfig } from '@playwright/test';

const PORT = Number(process.env.E2E_PORT || 3299);
const channel = process.env.PW_CHANNEL === undefined ? 'chrome' : process.env.PW_CHANNEL || undefined;

export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 120000,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    channel,
    viewport: { width: 1600, height: 1000 },
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'node tests/e2e/server.js',
    url: `http://127.0.0.1:${PORT}/health`,
    reuseExistingServer: false,
    timeout: 60000,
    env: { E2E_PORT: String(PORT) },
  },
});
