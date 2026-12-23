#!/usr/bin/env node
/**
 * Browser bundle for the pinned T3 Code client runtime used by the MemoFlow
 * mobile shell (issue #1690 C-a-1).
 *
 * Separate from `build.mjs`: this entry never builds the server, the upstream
 * Web UI or the node adapter, and never writes into `vendor/t3code`. It keeps
 * the same pinned-version guard as `build.mjs`:
 *
 *   - `vendor/t3code` must be a clean checkout at the exact gitlink commit;
 *   - the pinned T3 Node/pnpm toolchain must already be installed
 *     (`dist/t3-tools`), or the build reports that limitation instead of
 *     running upstream's full prepare/build.
 *
 * Output goes to the existing generated `dist/t3-mobile` directory (ignored by
 * the root `dist` gitignore rule) and is not committed.
 *
 * Usage:
 *   node ./tools/runtime/t3/build-mobile-client.mjs
 *   node ./tools/runtime/t3/build-mobile-client.mjs --out dist/t3-mobile
 *   node ./tools/runtime/t3/build-mobile-client.mjs --copy-web   # also copy into web build output
 */
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '../../..');
const cwd = path.join(root, 'vendor/t3code');
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();

export function verifyPinnedCheckout() {
  const pin = git('rev-parse', ':vendor/t3code');
  if (!existsSync(path.join(cwd, '.git'))) {
    throw new Error(
      'vendor/t3code is not checked out; shallow-fetch the gitlink commit ' + pin + ' first.',
    );
  }
  const head = execFileSync('git', ['-C', cwd, 'rev-parse', 'HEAD'], {
    cwd: root,
    encoding: 'utf8',
  }).trim();
  if (head !== pin) {
    throw new Error(
      'Expected vendor/t3code at the MemoFlow gitlink ' + pin + ', found ' + head + '.',
    );
  }
  const dirty = execFileSync('git', ['-C', cwd, 'status', '--porcelain'], {
    cwd: root,
    encoding: 'utf8',
  }).trim();
  if (dirty) {
    throw new Error('Expected a clean vendor/t3code checkout at the gitlink.');
  }
  const { engines, packageManager } = JSON.parse(
    readFileSync(path.join(cwd, 'package.json'), 'utf8'),
  );
  return { pin, engines, packageManager };
}

/**
 * Verify the pinned client toolchain is present before bundling. The pinned
 * T3 workspace needs its own Node (engines.node) and pnpm (packageManager)
 * install; this script does not run that install.
 */
export function verifyClientToolchain() {
  const { engines, packageManager } = verifyPinnedCheckout();
  const toolchain = path.join(root, 'dist/t3-tools');
  const pinnedNode = path.join(toolchain, 'node-dist');
  const hasToolchain = existsSync(path.join(toolchain, '.resolved')) || existsSync(pinnedNode);
  if (!hasToolchain) {
    throw new Error(
      'Pinned T3 client toolchain (dist/t3-tools, Node ' +
        engines.node +
        ' / ' +
        packageManager +
        ') is not prepared in this checkout; skipping upstream install per scope.',
    );
  }
  return { engines, packageManager, toolchain };
}

/**
 * Build the minimal browser entry. Throws when the pinned client sources or
 * their npm dependencies are not resolvable; the caller reports the result.
 */
export async function buildMobileClient({ outDir = path.join(root, 'dist/t3-mobile') } = {}) {
  const { pin } = verifyPinnedCheckout();
  const entry = path.join(import.meta.dirname, 'mobile-client-entry.mjs');
  const clientNodeModules = path.join(cwd, 'packages/client-runtime/node_modules');
  const vendorNodeModules = path.join(cwd, 'node_modules');
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const result = await build({
    entryPoints: [entry],
    outfile: path.join(outDir, 'client.mjs'),
    platform: 'browser',
    format: 'esm',
    bundle: true,
    target: 'es2020',
    splitting: false,
    sourcemap: false,
    absWorkingDir: cwd,
    nodePaths: [clientNodeModules, vendorNodeModules, path.join(root, 'node_modules')],
    mainFields: ['browser', 'module', 'main'],
    conditions: ['browser', 'import', 'default'],
    define: {
      'process.env.NODE_ENV': '"production"',
    },
    logLevel: 'silent',
  });
  if (result.errors.length > 0) {
    throw new Error(
      'T3 mobile client bundle failed: ' + result.errors.map((error) => error.text).join('; '),
    );
  }
  writeFileSync(path.join(outDir, 'revision'), pin + '\n');
  return { pin, outDir, entry, outfile: path.join(outDir, 'client.mjs') };
}

/**
 * Copy the built artifact into a web build output directory so the mobile
 * WebView serves `/t3-mobile/client.mjs` on demand (the Vue page never imports
 * it statically). Absent in plain browser builds: the page then reports the
 * fixed `client-unavailable` state.
 */
export function copyMobileClientIntoWebOutput({
  outDir = path.join(root, 'dist/t3-mobile'),
  webOutDir = path.join(root, 'dist/apps/web'),
} = {}) {
  const source = path.join(outDir, 'client.mjs');
  if (!existsSync(source)) {
    throw new Error(
      'Mobile T3 client artifact is missing at ' +
        path.relative(root, source) +
        '; run build-mobile-client first.',
    );
  }
  const destinationDir = path.join(webOutDir, 't3-mobile');
  mkdirSync(destinationDir, { recursive: true });
  const destination = path.join(destinationDir, 'client.mjs');
  writeFileSync(destination, readFileSync(source));
  const revision = path.join(outDir, 'revision');
  if (existsSync(revision))
    writeFileSync(path.join(destinationDir, 'revision'), readFileSync(revision));
  return { outfile: destination, webOutDir };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const outIndex = process.argv.indexOf('--out');
  const outDir =
    outIndex !== -1 && process.argv[outIndex + 1]
      ? path.resolve(process.argv[outIndex + 1])
      : path.join(root, 'dist/t3-mobile');
  try {
    verifyClientToolchain();
    const result = await buildMobileClient({ outDir });
    if (process.argv.includes('--copy-web')) copyMobileClientIntoWebOutput({ outDir });
    console.log('[t3-mobile] built ' + path.relative(root, result.outfile) + ' at ' + result.pin);
  } catch (error) {
    console.error('[t3-mobile] ' + (error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  }
}
