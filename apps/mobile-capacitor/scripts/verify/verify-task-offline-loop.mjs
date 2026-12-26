#!/usr/bin/env node
/**
 * #1688 local evidence ④: Task offline loop in headless Chromium (WASQLite).
 *
 *   node ./scripts/verify/verify-task-offline-loop.mjs [--out <json>]
 *
 * Bundles `apps/web/src/mobile-selftest/task-offline-simulation.ts`, serves it with the
 * static self-test server and records the phase results + startup timings in
 * `apps/mobile-capacitor/.selftest-evidence/task-offline-loop.json` (git-ignored).
 */
import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';

const appDir = path.resolve(import.meta.dirname, '..', '..');
const repoRoot = path.resolve(appDir, '..', '..');
const args = process.argv.slice(2);
function flag(name) {
  const index = args.indexOf(name);
  return index !== -1 ? args[index + 1] : undefined;
}
const outFile = path.resolve(
  flag('--out') ?? path.join(appDir, '.selftest-evidence', 'task-offline-loop.json'),
);
const pageDir = path.join(appDir, '.selftest-evidence', 'task-offline-page');
const port = Number(process.env.TASK_OFFLINE_PORT ?? 5176);
const entry = path.join(
  repoRoot,
  'apps',
  'web',
  'src',
  'mobile-selftest',
  'task-offline-simulation.ts',
);

function copyDir(source, destination) {
  cpSync(source, destination, { recursive: true });
}

async function buildPage() {
  const esbuild = await import('esbuild');
  rmSync(pageDir, { recursive: true, force: true });
  mkdirSync(pageDir, { recursive: true });
  await esbuild.build({
    entryPoints: [entry],
    outfile: path.join(pageDir, 'bootstrap.js'),
    bundle: true,
    format: 'esm',
    target: ['es2022', 'chrome110', 'safari16'],
    minify: true,
    sourcemap: true,
    logLevel: 'warning',
    legalComments: 'none',
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    conditions: ['@memoflow/source', 'browser', 'import', 'default'],
    mainFields: ['browser', 'module', 'main'],
  });
  const bundledWorker = path.join(repoRoot, 'node_modules', '@powersync', 'web', 'dist', 'worker');
  copyDir(bundledWorker, pageDir);
  const waSqliteDist = path.join(repoRoot, 'node_modules', '@journeyapps', 'wa-sqlite', 'dist');
  for (const fileName of readdirSync(waSqliteDist)) {
    if (fileName.endsWith('.wasm'))
      cpSync(path.join(waSqliteDist, fileName), path.join(pageDir, fileName));
  }
  writeFileSync(
    path.join(pageDir, 'index.html'),
    `<!doctype html><html><head><meta charset="utf-8"><title>MemoFlow Task offline evidence</title></head><body><pre id="out">running…</pre><script type="module" src="./bootstrap.js"></script></body></html>`,
    'utf8',
  );
}

await buildPage();

const server = spawn(
  process.execPath,
  [path.join(import.meta.dirname, 'serve-selftest.mjs'), pageDir, String(port)],
  { stdio: ['ignore', 'pipe', 'pipe'] },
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
  const page = await browser.newContext().then((context) => context.newPage());
  const consoleLogs = [];
  page.on('console', (message) => consoleLogs.push(`[${message.type()}] ${message.text()}`));
  page.on('pageerror', (error) => consoleLogs.push(`[pageerror] ${error.message}`));
  const url = `http://127.0.0.1:${port}/index.html`;
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => Boolean(window.__taskOfflineEvidence), undefined, {
    timeout: 90000,
  });
  const evidence = await page.evaluate(() => window.__taskOfflineEvidence);
  const summary = {
    capturedAt: new Date().toISOString(),
    url,
    browser: `chromium headless (playwright-core, executable ${await chromium.executablePath()})`,
    evidence,
    console: consoleLogs,
  };
  mkdirSync(path.dirname(outFile), { recursive: true });
  writeFileSync(outFile, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  console.log(
    `[verify-task-offline] passed=${evidence.passed} totalMs=${evidence.timing?.totalMs} dbOpenMs=${evidence.timing?.dbOpenMs} taskFactoryMs=${evidence.timing?.taskFactoryMs} watchFirstFrameMs=${evidence.timing?.watchFirstFrameMs} reopenMs=${evidence.timing?.reopenMs}`,
  );
  for (const phase of evidence.phases ?? []) {
    console.log(
      `  ${phase.passed ? 'PASS' : 'FAIL'} ${phase.key} (${phase.ms} ms) ${phase.passed ? phase.evidence : phase.error}`,
    );
  }
  if (evidence.error) console.error(`[verify-task-offline] error: ${evidence.error}`);
  console.log(`[verify-task-offline] evidence: ${outFile}`);
  if (evidence.passed) exitCode = 0;
  else console.log('[verify-task-offline] console tail:\n' + consoleLogs.slice(-20).join('\n'));
} finally {
  await browser?.close().catch(() => {});
  server.kill();
  rmSync(pageDir, { recursive: true, force: true });
}
process.exit(exitCode);
