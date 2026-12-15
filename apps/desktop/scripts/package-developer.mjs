import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { Packager, Platform } from 'app-builder-lib';
import { verifyDeveloperStartup } from './verify-developer-startup.mjs';

if (process.platform !== 'win32')
  throw new Error('Developer daily packaging runs on native Windows');
const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.resolve(appDir, '../..');
// Use electron-builder's existing filesystem collector. pnpm 11's recursive list
// expands shared workspace subtrees and is prohibitively slow in this monorepo.
// Nightly packaging keeps its existing collector and publication pipeline.
class DeveloperPackager extends Packager {
  async getPackageManager() {
    return 'traversal';
  }
  async getWorkspaceRoot() {
    return root;
  }
}
const output = path.join(appDir, 'dist-developer');
const stage = path.join(output, 'app');
fs.mkdirSync(stage, { recursive: true });
const manifest = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8'));
const closure = spawnSync(
  process.execPath,
  [path.join(appDir, 'scripts/verify-packaged-runtime-deps.mjs'), '--list-runtime-dependencies'],
  { cwd: appDir, encoding: 'utf8' },
);
if (closure.status !== 0) throw new Error(`Cannot resolve runtime closure: ${closure.stderr}`);
const dependencies = JSON.parse(closure.stdout);
fs.writeFileSync(
  path.join(stage, 'package.json'),
  JSON.stringify(
    { ...manifest, memoflowDeveloperPackage: true, dependencies, devDependencies: {} },
    null,
    2,
  ),
);
for (const dir of ['dist-renderer', 'dist-electron']) {
  fs.rmSync(path.join(stage, dir), { recursive: true, force: true });
  fs.cpSync(path.join(appDir, dir), path.join(stage, dir), { recursive: true });
}

const packager = new DeveloperPackager({
  projectDir: appDir,
  targets: Platform.WINDOWS.createTarget(['dir']),
  config: {
    appId: 'com.memoflow.developer',
    productName: 'MemoFlow Developer',
    executableName: 'memoflow-developer',
    directories: { output, app: stage },
    files: [
      'dist-renderer/**/*',
      'dist-electron/**/*',
      'package.json',
      '!node_modules/@anthropic-ai/claude-agent-sdk-*/**/*',
      {
        from: path.join(appDir, 'node_modules/is-stream'),
        to: 'node_modules/winston/node_modules/is-stream',
        filter: ['**/*'],
      },
      {
        from: path.join(root, 'packages/database'),
        to: 'node_modules/@memoflow/database',
        filter: ['package.json', 'dist/**/*'],
      },
      ...['dotenv', 'dotenv-expand'].map((name) => ({
        from: path.join(root, 'node_modules', name),
        to: `node_modules/${name}`,
        filter: ['**/*'],
      })),
    ],
  },
});
await packager.build();
const result = spawnSync(
  process.execPath,
  [path.join(appDir, 'scripts/verify-packaged-runtime-deps.mjs')],
  {
    cwd: appDir,
    stdio: 'inherit',
    env: { ...process.env, DESKTOP_PACKAGE_OUTPUT_DIR: output },
  },
);
if (result.status !== 0) throw new Error('Developer runtime dependency verification failed');
await verifyDeveloperStartup(path.join(output, 'win-unpacked', 'memoflow-developer.exe'));
const git = spawnSync('git', ['rev-parse', 'HEAD'], {
  cwd: root,
  encoding: 'utf8',
});
const dirty = spawnSync('git', ['status', '--porcelain', '--untracked-files=normal'], {
  cwd: root,
  encoding: 'utf8',
});
if (git.status !== 0 || dirty.status !== 0)
  throw new Error('Cannot record developer build provenance');
fs.writeFileSync(
  path.join(output, 'win-unpacked', 'developer-build.json'),
  JSON.stringify(
    {
      commit: git.stdout.trim(),
      dirty: Boolean(dirty.stdout.trim()),
      builtAt: new Date().toISOString(),
    },
    null,
    2,
  ),
);
