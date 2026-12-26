import { defineConfig } from '@playwright/test';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const data =
  process.env.TEST_WORKER_INDEX === undefined
    ? mkdtempSync(join(tmpdir(), 'reader-ui-e2e-'))
    : process.env.WORKBENCH_E2E_DATA!;
process.env.WORKBENCH_E2E_DATA = data;

const chromium =
  process.env.WORKBENCH_CHROMIUM ||
  ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'].find((path) =>
    existsSync(path),
  );

export default defineConfig({
  testDir: './e2e',
  outputDir: '../../build/reader-ui-test-results',
  timeout: 120_000,
  globalTeardown: './e2e/teardown.mjs',
  expect: { timeout: 15_000 },
  workers: 1,
  use: {
    baseURL: 'http://127.0.0.1:4191',
    browserName: 'chromium',
    viewport: { width: 1440, height: 1000 },
    deviceScaleFactor: 2,
    launchOptions: chromium ? { executablePath: chromium } : {},
  },
  webServer: {
    env: { WORKBENCH_DATA: data },
    command: 'npm run dev -- --mode e2e --port 4191 --strictPort',
    wait: { stdout: /Local:.*127\.0\.0\.1:/ },
    timeout: 60_000,
  },
});
