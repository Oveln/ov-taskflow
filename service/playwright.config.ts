import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './test-web', workers: 1, timeout: 30_000,
  use: { baseURL: 'http://127.0.0.1:17931', browserName: 'chromium', trace: 'retain-on-failure' },
  webServer: {
    command: '"' + process.execPath + '" test-web/server.mjs',
    url: 'http://127.0.0.1:17931/health', reuseExistingServer: false, timeout: 30_000,
  },
})
