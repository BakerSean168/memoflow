import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { selectCliRuntimeExternalDependencies } from '../../../vendor/t3code/scripts/lib/cli-external-packages.ts';

import { includeDependency, isRuntimeFile } from './package-files.cjs';

const manifest = (dir) => JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));

// Resolve the installed pnpm graph, including platform binaries. Never re-resolve semver
// ranges or leave links into the developer's pnpm store in a packaged application.
export function stageServer(checkout, destination) {
  const server = path.join(checkout, 'apps/server');
  const installed = new Map();
  function copyDependency(parent, target, name, optional = false) {
    const paths = createRequire(path.join(parent, 'package.json')).resolve.paths(name) ?? [];
    const source = paths
      .map((dir) => path.join(dir, name))
      .find(
        (dir) => dir.startsWith(checkout + path.sep) && existsSync(path.join(dir, 'package.json')),
      );
    if (!source && optional) return;
    if (!source) throw new Error('T3 dependency missing: ' + name);
    const real = realpathSync(source);
    if (!real.startsWith(checkout + path.sep))
      throw new Error('Unexpected dependency outside T3: ' + name);
    const { dependencies, optionalDependencies, os, cpu } = manifest(real);
    if (
      optional &&
      ((os && !os.includes(process.platform)) || (cpu && !cpu.includes(process.arch)))
    )
      return;
    const out = installed.has(name)
      ? path.join(target, 'node_modules', name)
      : path.join(destination, 'node_modules', name);
    if (installed.get(name) === real || existsSync(out)) return;
    if (!installed.has(name)) installed.set(name, real);
    cpSync(real, out, {
      recursive: true,
      filter: (file) => {
        if (path.basename(file) === 'node_modules') return false;
        if (!includeDependency(path.join(name, path.relative(real, file)))) return false;
        if (name !== 'onnxruntime-node') return true;
        const [system, arch] = path.relative(path.join(real, 'bin/napi-v6'), file).split(path.sep);
        return (
          !system ||
          system === '..' ||
          (system === process.platform && (!arch || arch === process.arch))
        );
      },
    });
    for (const dep of Object.keys({ ...dependencies, ...optionalDependencies })) {
      copyDependency(real, out, dep, Object.hasOwn(optionalDependencies ?? {}, dep));
    }
  }
  mkdirSync(destination, { recursive: true });
  for (const name of Object.keys(
    selectCliRuntimeExternalDependencies(manifest(server).dependencies),
  )) {
    copyDependency(server, destination, name);
  }
  // Upstream's `build` task bundles the web page into apps/server/dist/client.
  // Check that artifact before staging so a UI-less runtime never ships.
  const clientIndex = path.join(server, 'dist', 'client', 'index.html');
  if (!existsSync(clientIndex)) throw new Error('T3 web client build missing: ' + clientIndex);
  cpSync(path.join(server, 'dist'), path.join(destination, 'server'), {
    recursive: true,
    filter: isRuntimeFile,
  });
  cpSync(
    process.execPath,
    path.join(destination, process.platform === 'win32' ? 'node.exe' : 'node'),
  );
  cpSync(
    path.join(checkout, 'third-party-licenses'),
    path.join(destination, 'third-party-licenses'),
    { recursive: true },
  );
  cpSync(path.join(checkout, 'LICENSE'), path.join(destination, 'LICENSE'));
}
