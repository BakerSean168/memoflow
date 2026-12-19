#!/usr/bin/env node
/**
 * #1688 local evidence ②: Web fallback self-check in headless Chromium (WASQLite path).
 *
 *   node ./scripts/verify/verify-web-fallback.mjs [--dir <served-dir>] [--url <path>] [--out <json>]
 *
 * Starts the tiny static server (serve-selftest.mjs), opens the self-test page in Playwright's
 * bundled Chromium (headless) and waits for `window.__mobileSelfTestResult`.
 *
 * Two entry pages are supported:
 *   - the standalone self-test page (`selftest-dist` or `apps/web/dist/mobile-selftest`):
 *     served at `/index.html` directly;
 *   - the regular web bundle with `--subdir mobile-selftest --merge` built in: the page is at
 *     `/#/mobile-selftest` (HashRouter entry, `--url '/#/mobile-selftest'`).
 *
 * Prints a summary and writes the full JSON evidence. Exit code 0 only when every phase passed.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';

const appDir = path.resolve(import.meta.dirname, '..', '..');
const repoRoot = path.resolve(appDir, '..', '..');
const args = process.argv.slice(2);
function flag(name) {
  const index = args.indexOf(name);
  return index !== -1 ? args[index + 1] : undefined;
}
const pageDir = path.resolve(
  appDir,
  flag('--dir') ?? path.join(repoRoot, 'apps', 'web', 'dist', 'mobile-selftest'),
);
const urlPath = flag('--url') ?? '/index.html';
const outFile = path.resolve(
  flag('--out') ?? path.join(appDir, '.selftest-evidence', 'web-fallback.json'),
);
const port = Number(process.env.SELFTEST_PORT ?? 5174);

if (!existsSync(path.join(pageDir, 'index.html'))) {
  console.error(`[verify-web] page directory has no index.html: ${pageDir}`);
  process.exit(1);
}

const server = spawn(
  process.execPath,
  [
    path.join(import.meta.dirname, 'serve-selftest.mjs'),
    pageDir,
    String(port),
    ...(process.env.SELFTEST_SERVE_HOST ? ['--host', process.env.SELFTEST_SERVE_HOST] : []),
  ],
  {
    stdio: ['ignore', 'pipe', 'pipe'],
  },
);
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('static server did not start in time')), 10000);
  server.stdout.on('data', (chunk) => {
    if (String(chunk).includes('http://')) {
      clearTimeout(timer);
      resolve();
    }
  });
  server.on('error', reject);
});

let browser;
let exitCode = 1;
try {
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  const page = await context.newPage();
  const consoleLogs = [];
  page.on('console', (message) => consoleLogs.push(`[${message.type()}] ${message.text()}`));
  page.on('pageerror', (error) => consoleLogs.push(`[pageerror] ${error.message}`));
  const url = `http://${process.env.SELFTEST_SERVE_HOST ?? '127.0.0.1'}:${port}${urlPath}`;
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => Boolean(window.__mobileSelfTestResult || window.__mobileSelfTestError),
    undefined,
    { timeout: 90000 },
  );
  const result = await page.evaluate(
    () => window.__mobileSelfTestResult ?? { startupError: window.__mobileSelfTestError },
  );
  const summary = {
    capturedAt: new Date().toISOString(),
    url,
    pageDir,
    browser: `chromium headless (playwright-core, executable ${await chromium.executablePath()})`,
    result,
    console: consoleLogs,
  };
  mkdirSync(path.dirname(outFile), { recursive: true });
  writeFileSync(outFile, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  if (result.startupError) {
    console.error('[verify-web] self-test failed to start:', result.startupError);
  } else {
    console.log(
      `[verify-web] url=${url} passed=${result.passed} totalMs=${result.totalMs} sdkName=${result.runtime?.sdkName}`,
    );
    for (const phase of result.phases ?? []) {
      console.log(
        `  ${phase.status === 'passed' ? 'PASS' : 'FAIL'} ${phase.key} (${phase.ms} ms) ${phase.status === 'passed' ? phase.evidence : phase.error}`,
      );
    }
    if (result.passed) exitCode = 0;
  }
  console.log(`[verify-web] evidence: ${outFile}`);
  if (exitCode !== 0) {
    console.log('[verify-web] console tail:\n' + consoleLogs.slice(-20).join('\n'));
  }
} finally {
  await browser?.close().catch(() => {});
  server.kill();
}
process.exit(exitCode);
