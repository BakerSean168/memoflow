#!/usr/bin/env node
/**
 * Build the #1688 mobile SQLite self-test page into a single static directory.
 *
 *   node ./scripts/build-selftest-page.mjs [--out <dir>]
 *
 * Produces a directory that can be served as-is:
 *   - `index.html`      the self-test page (inline module bootstrap)
 *   - `bootstrap.js`    the bundled `apps/web/src/mobile-selftest/main.ts` (esbuild, esm)
 *   - `worker.js`(+map) PowerSync web fallback worker (`@powersync/web/bundled_worker`)
 *   - `*.wasm`          WA-SQLite wasm modules used by that worker / the wasm loader
 *   - `capacitor.config.json` (optional, when `--capacitor-config <path>` relative to scripts/ is given)
 *   - `index.html` redirect at `<out>/` when `--subdir <name>` is used (page under `<out>/<name>/`)
 *
 * `--merge` keeps existing files in `<out>` (the default output directory is the regular
 * `apps/web/dist` bundle) and writes the page only. The self-test APK build passes
 * `--out ./selftest-dist` instead, which produces the complete standalone page directory that
 * `CAPACITOR_SELFTEST_DIR` points `webDir` at.
 *
 * The default output directory is `apps/web/dist/mobile-selftest` (git-ignored), so the page
 * ships inside the bundled Capacitor web assets and is reachable at `/#/mobile-selftest`
 * (hash) or `/mobile-selftest` (explicit path). Nothing here is committed.
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const scriptDir = import.meta.dirname;
const appDir = path.resolve(scriptDir, '..');
const repoRoot = path.resolve(scriptDir, '..', '..', '..');
const args = process.argv.slice(2);
function flag(name) {
  const index = args.indexOf(name);
  return index !== -1 ? args[index + 1] : undefined;
}
const outDir = path.resolve(
  appDir,
  flag('--out') ?? path.join(repoRoot, 'apps', 'web', 'dist', 'mobile-selftest'),
);
const capacitorConfig = flag('--capacitor-config');

// `--subdir <name>` puts the page under `<out>/<name>/` and (unless `--merge`) writes a tiny
// forwarding `<out>/index.html`. The regular web bundle is built with `--merge --out
// <apps/web/dist> --subdir mobile-selftest`, so the HashRouter page `/#/mobile-selftest` lives
// inside the bundled APK.
const subdir = flag('--subdir');
// `--merge` keeps the existing entry point in <out> (regular web bundle); without it a
// subdir build gets a tiny redirect at <out>/index.html.
const merge = args.includes('--merge');

const selftestSrc = path.join(repoRoot, 'apps', 'web', 'src', 'mobile-selftest');
const entry = path.join(selftestSrc, 'main.ts');

function copyDir(source, destination) {
  mkdirSync(destination, { recursive: true });
  for (const entryName of readdirSync(source)) {
    const from = path.join(source, entryName);
    const to = path.join(destination, entryName);
    if (statSync(from).isDirectory()) copyDir(from, to);
    else copyFileSync(from, to);
  }
}

async function buildPageDir(pageDir) {
  const esbuild = await import('esbuild');
  const { renderSelfTestHtml } = await import(
    pathToFileURL(path.join(selftestSrc, 'page-html.ts')).href
  );

  rmSync(pageDir, { recursive: true, force: true });
  mkdirSync(pageDir, { recursive: true });

  await esbuild.build({
    entryPoints: [entry],
    outfile: path.join(pageDir, 'bootstrap.js'),
    bundle: true,
    format: 'esm',
    // Lower target so the API 30 emulator WebView (older Chromium) can parse the
    // self-test bundle; modern devices are unaffected.
    target: ['es2020', 'chrome83'],
    minify: true,
    sourcemap: true,
    logLevel: 'warning',
    legalComments: 'none',
    define: {
      'process.env.NODE_ENV': JSON.stringify('production'),
    },
    conditions: ['browser', 'import', 'default'],
    mainFields: ['browser', 'module', 'main'],
  });

  // PowerSync's bundled web worker (WASQLite in a module worker) and the wasm modules it loads.
  const bundledWorker = path.join(repoRoot, 'node_modules', '@powersync', 'web', 'dist', 'worker');
  copyDir(bundledWorker, pageDir);
  const waSqliteDist = path.join(repoRoot, 'node_modules', '@journeyapps', 'wa-sqlite', 'dist');
  for (const fileName of readdirSync(waSqliteDist)) {
    if (fileName.endsWith('.wasm'))
      copyFileSync(path.join(waSqliteDist, fileName), path.join(pageDir, fileName));
  }

  writeFileSync(path.join(pageDir, 'index.html'), renderSelfTestHtml(), 'utf8');
  for (const file of ['index.html', 'bootstrap.js', 'worker.js', 'wa-sqlite-async.wasm']) {
    if (!existsSync(path.join(pageDir, file))) {
      throw new Error(`expected output missing: ${file}`);
    }
  }
}

async function main() {
  const pageDir = subdir ? path.join(outDir, subdir) : outDir;
  await buildPageDir(pageDir);
  if (subdir && !merge) {
    rmSync(path.join(outDir, 'index.html'), { force: true });
    writeFileSync(
      path.join(outDir, 'index.html'),
      `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="0; url=./${subdir}/index.html"></head><body><a href="./${subdir}/index.html">打开手机端 SQLite 自检页</a></body></html>\n`,
      'utf8',
    );
  }
  if (capacitorConfig) {
    // The remote-mode hosts only forward plain static files; the self-test page is enough to
    // exercise the native SQLite/PowerSync bridge there. Paths are relative to the app dir.
    // `--capacitor-config` is resolved against the build script directory (scripts/).
    copyFileSync(
      path.resolve(scriptDir, capacitorConfig),
      path.join(pageDir, 'capacitor.config.json'),
    );
  }
  console.log(`[selftest-page] wrote ${pageDir}`);
}

await main();
