#!/usr/bin/env node
/**
 * #1688 Task offline-chain Node-reference build gate.
 *
 * Fails when Node built-ins re-enter the mobile packaging chain:
 *   1. production Task/Goal/Routine/Notification sources (`packages/task/src`,
 *      `packages/goal/src`, `packages/routine/src`, `packages/notification/src`,
 *      excluding tests/testing/electron) import `node:*` or a bare Node builtin;
 *   2. the built WebView bundle (`dist/apps/web`, or `--dist`) contains an
 *      import/require of `node:*` or a bare Node builtin.
 *
 * Usage:
 *   node ./scripts/check-mobile-bundle-node.mjs [--dist <dir>] [--skip-dist]
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const appDir = path.resolve(import.meta.dirname, '..');
const repoRoot = path.resolve(appDir, '..', '..');
const args = process.argv.slice(2);
const flag = (name) => {
  const index = args.indexOf(name);
  return index !== -1 ? args[index + 1] : undefined;
};
const skipDist = args.includes('--skip-dist');
const distDir = path.resolve(repoRoot, flag('--dist') ?? path.join('dist', 'apps', 'web'));
const sourceDirs = [
  { label: 'task-source', dir: path.join(repoRoot, 'packages', 'task', 'src') },
  { label: 'goal-source', dir: path.join(repoRoot, 'packages', 'goal', 'src') },
  { label: 'routine-source', dir: path.join(repoRoot, 'packages', 'routine', 'src') },
  { label: 'notification-source', dir: path.join(repoRoot, 'packages', 'notification', 'src') },
];

const NODE_BUILTINS = [
  'assert',
  'async_hooks',
  'buffer',
  'child_process',
  'cluster',
  'console',
  'constants',
  'crypto',
  'dgram',
  'diagnostics_channel',
  'dns',
  'domain',
  'events',
  'fs',
  'http',
  'http2',
  'https',
  'inspector',
  'module',
  'net',
  'os',
  'path',
  'perf_hooks',
  'process',
  'punycode',
  'querystring',
  'readline',
  'repl',
  'stream',
  'string_decoder',
  'timers',
  'tls',
  'trace_events',
  'tty',
  'url',
  'util',
  'v8',
  'vm',
  'wasi',
  'worker_threads',
  'zlib',
];
const builtinAlternation = NODE_BUILTINS.join('|');
const SPECIFIER_PATTERN = new RegExp(
  `(?:from\\s*|import\\s*\\(\\s*|require\\s*\\(\\s*)['"](node:[^'"]+|${builtinAlternation}(?:/[^'"]+)?)['"]`,
  'g',
);

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

const violations = [];
function scanFile(file, label, allowNodeModules = false) {
  if (!statSync(file).isFile()) return;
  if (!allowNodeModules && /\.(spec|test|bench)\.[cm]?[jt]sx?$/.test(file)) return;
  const text = readFileSync(file, 'utf8');
  for (const match of text.matchAll(SPECIFIER_PATTERN)) {
    violations.push(`${label}: ${match[1]} (${path.relative(repoRoot, file)})`);
  }
}

// 1. Production Task/Goal/Routine/Notification source graphs used by the mobile seams.
for (const { label, dir } of sourceDirs) {
  for (const file of walk(dir)) {
    if (!/\.(ts|tsx|js|mjs|cjs)$/.test(file)) continue;
    const rel = path.relative(dir, file).replaceAll(path.sep, '/');
    if (rel.startsWith('testing/')) continue;
    if (rel.startsWith('__tests__/') || rel.includes('/__tests__/')) continue;
    if (rel === 'electron/index.ts' || rel.startsWith('electron/')) continue;
    scanFile(file, label);
  }
}

// 2. Built WebView bundle.
if (!skipDist) {
  if (!existsSync(path.join(distDir, 'index.html'))) {
    violations.push(`web bundle missing: ${path.relative(repoRoot, distDir)}/index.html`);
  } else {
    for (const file of walk(distDir)) {
      if (!/\.(js|mjs|cjs)$/.test(file)) continue;
      scanFile(file, 'web-bundle', true);
    }
  }
}

if (violations.length > 0) {
  console.error('[mobile-capacitor:no-node-in-task-chain] FAIL');
  for (const violation of violations.slice(0, 50)) console.error(`  - ${violation}`);
  if (violations.length > 50) console.error(`  ... and ${violations.length - 50} more`);
  process.exit(1);
}

console.log(
  `[mobile-capacitor:no-node-in-task-chain] passed (task+goal+routine+notification sources${skipDist ? '' : ' + web bundle'}).`,
);
