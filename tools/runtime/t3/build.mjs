import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { stageServer } from './stage.mjs';
import { cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '../../..');
const cwd = path.join(root, 'vendor/t3code');
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const pin = git('rev-parse', ':vendor/t3code');
if (pin !== git('-C', cwd, 'rev-parse', 'HEAD') || git('-C', cwd, 'status', '--porcelain')) {
  throw new Error('Expected a clean T3 checkout at the MemoFlow gitlink.');
}
const { engines, packageManager } = JSON.parse(
  readFileSync(path.join(cwd, 'package.json'), 'utf8'),
);
if (process.versions.node !== engines.node) throw new Error('T3 requires Node ' + engines.node);
const pnpm = (...args) =>
  execFileSync(process.env.npm_execpath, args, {
    cwd,
    stdio: 'inherit',
  });
if (
  !process.env.npm_execpath ||
  !process.env.npm_config_user_agent?.startsWith(packageManager.replace('@', '/') + ' ')
) {
  throw new Error(
    'Run with ' + packageManager + ' exec node ../../tools/runtime/t3/build.mjs from vendor/t3code',
  );
}
const destination = path.join(root, 'dist/t3');
// Upstream's `build` task builds @t3tools/web and copies apps/web/dist into
// apps/server/dist/client. `build:bundle` alone only packs the server and would
// ship a runtime with no web page.
pnpm('--filter', '@t3tools/web', 'run', 'build');
execFileSync(process.execPath, [path.join(import.meta.dirname, 'pack-server.mjs')], {
  cwd: path.join(cwd, 'apps/server'),
  stdio: 'inherit',
});
cpSync(path.join(cwd, 'apps/web/dist'), path.join(cwd, 'apps/server/dist/client'), {
  recursive: true,
});
rmSync(destination, { recursive: true, force: true });
stageServer(cwd, destination);
await build({
  entryPoints: [path.join(import.meta.dirname, 'host.mjs')],
  outfile: path.join(root, 'dist/t3/adapter.mjs'),
  platform: 'node',
  format: 'esm',
  bundle: true,
  target: 'node24',
  absWorkingDir: path.join(cwd, 'apps/server'),
  alias: { effect: 'effect', '@effect/platform-node': '@effect/platform-node' },
  banner: {
    js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
  },
});
writeFileSync(path.join(destination, 'revision'), pin);
