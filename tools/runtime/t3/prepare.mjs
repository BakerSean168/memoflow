// Run with MemoFlow's Node. Keep T3's Node, pnpm and dependency graph isolated.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  assertChecksum,
  checksumFile,
  downloadFile,
  expectedChecksum,
  extractNodeArchive,
  parseChecksums,
  resolveNodeDistribution,
} from './node-dist.mjs';

const root = path.resolve(import.meta.dirname, '../../..');
const cwd = path.join(root, 'vendor/t3code');
const tools = path.join(root, 'dist/t3-tools');
if (!existsSync(path.join(cwd, '.git'))) {
  execFileSync('git', ['submodule', 'update', '--init', '--recursive', '--', 'vendor/t3code'], {
    cwd: root,
    stdio: 'inherit',
  });
}
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
if (
  git('rev-parse', ':vendor/t3code') !== git('-C', cwd, 'rev-parse', 'HEAD') ||
  git('-C', cwd, 'status', '--porcelain')
) {
  throw new Error('Expected a clean T3 checkout at the MemoFlow gitlink.');
}
const { engines, packageManager } = JSON.parse(
  readFileSync(path.join(cwd, 'package.json'), 'utf8'),
);
if (!/^\d+\.\d+\.\d+$/.test(engines.node) || !/^pnpm@\d+\.\d+\.\d+$/.test(packageManager)) {
  throw new Error('The T3 toolchain must use exact versions.');
}

// The npm node-<platform>-<arch> packages are incomplete (darwin-arm64 stops at
// 18.9.0), so every target resolves the pinned engines.node version from the
// official nodejs.org archives and verifies it against SHASUMS256.txt.
const distribution = resolveNodeDistribution(engines.node, process.platform, process.arch);
mkdirSync(tools, { recursive: true });
const nodeDist = path.join(tools, 'node-dist');
const nodeStamp = path.join(nodeDist, '.resolved');
const nodeBinary = path.join(nodeDist, distribution.binaryPath);
const stamp = `${distribution.archiveName}\n`;
const nodeReady =
  existsSync(nodeBinary) && existsSync(nodeStamp) && readFileSync(nodeStamp, 'utf8') === stamp;
if (!nodeReady) {
  const archive = path.join(tools, `.${distribution.archiveName}.partial`);
  const checksumsFile = path.join(tools, '.SHASUMS256.txt.partial');
  try {
    await downloadFile(distribution.checksumsUrl, checksumsFile);
    const expected = expectedChecksum(
      parseChecksums(readFileSync(checksumsFile, 'utf8')),
      distribution.archiveName,
    );
    await downloadFile(distribution.archiveUrl, archive);
    assertChecksum(await checksumFile(archive), expected, distribution.archiveName);
    rmSync(nodeDist, { recursive: true, force: true });
    extractNodeArchive(archive, nodeDist, process.platform);
    writeFileSync(path.join(nodeDist, '.resolved'), stamp);
  } finally {
    rmSync(archive, { force: true });
    rmSync(checksumsFile, { force: true });
  }
}

const env = { ...process.env };
for (const k of Object.keys(env)) {
  if (k.toUpperCase() === 'PATH') delete env[k];
  if (/^(npm_|pnpm_|NODE_OPTIONS$|NODE_PATH$|VITE_|T3CODE_)/i.test(k)) delete env[k];
}
env.PATH = process.env.PATH;
execFileSync(
  process.platform === 'win32' ? process.execPath : 'npm',
  [
    ...(process.platform === 'win32'
      ? [path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')]
      : []),
    'install',
    '--prefer-offline',
    '--prefix',
    '.',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    '--save-exact',
    packageManager,
  ],
  { cwd: tools, env, stdio: 'inherit' },
);
const bin = path.dirname(nodeBinary);
const pnpm = path.join(tools, 'node_modules/pnpm/bin/pnpm.mjs');
env.PATH = [bin, path.join(tools, 'node_modules/.bin'), env.PATH].join(path.delimiter);
const run = (args) => execFileSync(nodeBinary, [pnpm, ...args], { cwd, env, stdio: 'inherit' });
run([
  '--filter',
  't3...',
  '--filter',
  '@t3tools/client-runtime...',
  '--filter',
  '@t3tools/monorepo',
  'install',
  '--frozen-lockfile',
]);
run(['exec', nodeBinary, '../../tools/runtime/t3/build.mjs']);
