/// <reference types="vitest" />
import { defineConfig } from 'vitest/config';

// Vitest projects add signal/exit listeners in several worker modes.
// Raise the cap slightly to avoid tool-internal listener noise in CI.
process.setMaxListeners(32);

/**
 * Vitest Configuration for MemoFlow Monorepo
 *
 * This file configures all test projects in the monorepo using the test.projects field.
 * Each project can have its own configuration while inheriting common settings.
 *
 * Documentation: https://vitest.dev/guide/projects
 *
 * Note: This configuration is now in the main vitest config file, not a separate workspace file.
 * The workspace file format has been deprecated in Vitest 3.x.
 */
// Root config keeps project registry + cross-project defaults.
// Alias/plugin helpers are centralized in vitest.workspace-helpers.ts.

export default defineConfig({
  assetsInclude: ['**/*.icns'],
  test: {
    // Keep local runs detailed, but make CI logs compact and high-signal.
    reporters: process.env.CI ? ['dot'] : ['verbose'],

    // Root vitest.config.ts is a pure workspace registry.
    // Project-local vitest.config.ts files own project behavior, aliases, and coverage.
    //
    // Project discovery is glob-based: every workspace package that owns a unit suite
    // contributes its own Vitest project, so a new package needs no registry edit.
    projects: [
      './packages/*/vitest.config.ts',
      './apps/*/vitest.config.ts',
      // Suites that need their own runner (database, performance, use-case and mapper
      // slices) are invoked through their own Nx target and stay out of this registry.
      './apps/api/vitest.smoke.config.ts',
      './apps/desktop/vitest.ipc.config.ts',
      './apps/desktop/vitest.main.config.ts',
      // The Storybook browser suite needs a running Storybook server and is driven by
      // tools/test/run-storybook-browser.mjs.
      '!./apps/storybook/vitest.config.ts',
    ],

    // Global test settings.
    // Projects with no tests must be explicit exceptions in governance tooling.
    globals: true,
    // Vitest 5 defaults `clearMocks` to true; keep the Vitest 4 semantics.
    clearMocks: false,
    passWithNoTests: false,

    // Bail early in CI environments
    bail: process.env.CI ? 1 : 0,
  },
});
