const { cpSync } = require('node:fs');
const path = require('node:path');
const { Arch } = require('app-builder-lib');

// The stage is shared by build targets. Select binaries only when electron-builder
// supplies a target. Traverse foreign directories to retain bundled notices.
function includeDependency(relative, platform, arch) {
  if (/\.(?:map|d\.[cm]?ts|pdb)$/.test(relative)) return false;
  const parts = relative.split(path.sep);
  const start = parts.lastIndexOf('node_modules') + 1;
  const [name, folder, target, ...rest] = parts.slice(start);
  if (name === 'cytoscape-fcose' && folder === 'demo') return false;
  if (folder !== 'prebuilds' || !target) return true;
  if (name === 'better-sqlite3') {
    if (!target.endsWith('.node')) return true;
    return matchesTarget(target.slice(0, -5), platform, arch);
  }
  if (name !== 'node-pty' && name !== 'argon2') return true;
  if (!rest.length || matchesTarget(target, platform, arch)) return true;
  return !/\.(?:node|dll|exe|so|dylib)$|^spawn-helper$/i.test(parts.at(-1));
}

function matchesTarget(target, platform, arch) {
  const systems = platform === 'linux' ? ['linux', 'linuxmusl'] : [platform];
  const architectures = arch === 'universal' ? ['arm64', 'x64'] : [arch];
  return systems.some((system) => architectures.some((cpu) => target === system + '-' + cpu));
}

// electron-builder skips node_modules while walking extraResources. The standalone
// T3 server needs its own staged dependency tree, including nested native binaries.
module.exports = function copyT3Dependencies({ appOutDir, electronPlatformName, arch, packager }) {
  const resources =
    electronPlatformName === 'darwin'
      ? path.join(appOutDir, packager.appInfo.productFilename + '.app', 'Contents', 'Resources')
      : path.join(appOutDir, 'resources');
  const source = path.resolve(__dirname, '../../../dist/t3/node_modules');
  cpSync(source, path.join(resources, 't3', 'node_modules'), {
    recursive: true,
    filter(file) {
      return includeDependency(path.relative(source, file), electronPlatformName, Arch[arch]);
    },
  });
};
