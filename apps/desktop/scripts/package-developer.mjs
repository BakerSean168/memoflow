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
const packager = new DeveloperPackager({
  projectDir: appDir,
  targets: Platform.WINDOWS.createTarget(['dir']),
  config: {
    appId: 'com.memoflow.developer',
    productName: 'MemoFlow Developer',
    executableName: 'memoflow-developer',
    extraMetadata: { memoflowDeveloperPackage: true },
    directories: { output },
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
