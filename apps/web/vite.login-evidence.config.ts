import path from 'node:path';
import { defineConfig, type UserConfig } from 'vite';
import baseConfigFactory from './vite.config';

/**
 * Dedicated Vite build for the mobile Android login-evidence self-test page.
 *
 * Reuses the exact web app plugin/alias pipeline (`./vite.config.ts`) so the page
 * bundles the REAL `AuthApp` → `WebAuthView` + `MobileServerPicker` components
 * with the same Tailwind/Vue/workspace-source resolution the production web
 * build uses. Only `root` and `build.outDir` differ, so the production web build
 * (`dist/apps/web`) is untouched. Invoked by
 * `apps/mobile-capacitor/scripts/build-login-evidence-page.mjs`.
 */
const webAppRoot = import.meta.dirname;
const harnessRoot = path.resolve(webAppRoot, 'src/mobile-selftest/login-evidence');
const outDir = path.resolve(webAppRoot, '../../apps/mobile-capacitor/dist-login-evidence');

export default defineConfig(async (configEnv) => {
  const factory = baseConfigFactory as unknown as (env: {
    mode: string;
    command: string;
  }) => UserConfig | Promise<UserConfig>;
  const base = await factory({ mode: configEnv.mode, command: 'build' });

  return {
    ...base,
    root: harnessRoot,
    base: './',
    build: {
      ...base.build,
      outDir,
      emptyOutDir: true,
      sourcemap: false,
      minify: true,
      reportCompressedSize: false,
      // The API-30 emulator WebView is an older Chromium (~83). Keep the same
      // conservative target the existing SQLite self-test page uses so logical
      // assignment / class fields are transpiled instead of crashing the page.
      target: ['es2020', 'chrome83'],
    },
  } satisfies UserConfig;
});
