const path = require('node:path');

function isRuntimeFile(file) {
  return !/\.(?:map|d\.[cm]?ts|pdb)$/.test(file);
}

// The stage is shared by build targets. Select binaries only when electron-builder
// supplies a target. Traverse foreign directories to retain bundled notices.
function includeDependency(relative, platform, arch) {
  if (!isRuntimeFile(relative)) return false;
  const parts = relative.split(path.sep);
  const start = parts.lastIndexOf('node_modules') + 1;
  const [name, folder, target, ...rest] = parts.slice(start);
  if (name === 'cytoscape-fcose' && folder === 'demo') return false;
  if (!platform || folder !== 'prebuilds' || !target) return true;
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

module.exports = { isRuntimeFile, includeDependency };
