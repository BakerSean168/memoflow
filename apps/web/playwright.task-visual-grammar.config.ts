import { defineConfig } from '@playwright/test';

// Isolated production components + service doubles. Never starts or mutates a database.
export default defineConfig({
  tsconfig: '../../tsconfig.workspace-playwright.json',
  testDir: './e2e/task/visual-grammar',
  testMatch: '*.spec.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 30_000,
  use: { baseURL: 'http://127.0.0.1:53171', browserName: 'chromium', reducedMotion: 'reduce' },
  snapshotPathTemplate: '../../reports/test-system-v2/task-visual-grammar/{testName}/{arg}{ext}',
  outputDir: './test-results/task-visual-grammar',
  reporter: [
    ['list'],
    [
      'html',
      { outputFolder: '../../reports/test-system-v2/task-visual-grammar/html', open: 'never' },
    ],
  ],
  webServer: {
    command:
      'node ../../node_modules/vite/bin/vite.js build --config e2e/task/visual-grammar/vite.config.ts && node ../../node_modules/vite/bin/vite.js preview --config e2e/task/visual-grammar/vite.config.ts',
    url: 'http://127.0.0.1:53171',
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
