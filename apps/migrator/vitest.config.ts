import { defineConfig } from 'vitest/config';
import { createVitestReportConfig } from '../../vitest.shared.ts';

export default defineConfig({
  test: {
    // Vitest 5 defaults clearMocks to true; preserve V4 semantics (mock calls accumulate).
    clearMocks: false,
    ...createVitestReportConfig(import.meta.dirname, 'migrator'),
    include: ['src/**/*.test.ts'],
    environment: 'node',
  },
});
