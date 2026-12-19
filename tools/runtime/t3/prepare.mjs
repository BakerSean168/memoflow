// Run with MemoFlow's Node. Keep T3's Node, pnpm and dependency graph isolated.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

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
const nodePackage =
  'node-' + (process.platform === 'win32' ? 'win' : process.platform) + '-' + process.arch;
mkdirSync(tools, { recursive: true });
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
    nodePackage + '@' + engines.node,
    packageManager,
  ],
  { cwd: tools, env, stdio: 'inherit' },
);
const bin = path.join(tools, 'node_modules', nodePackage, 'bin');
const node = path.join(bin, process.platform === 'win32' ? 'node.exe' : 'node');
const pnpm = path.join(tools, 'node_modules/pnpm/bin/pnpm.mjs');
env.PATH = [bin, path.join(tools, 'node_modules/.bin'), env.PATH].join(path.delimiter);
const run = (args) => execFileSync(node, [pnpm, ...args], { cwd, env, stdio: 'inherit' });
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
run(['exec', node, '../../tools/runtime/t3/build.mjs']);
