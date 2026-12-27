const { cpSync } = require('node:fs');
const path = require('node:path');
const { Arch } = require('app-builder-lib');

// electron-builder skips node_modules while walking extraResources. The standalone
// T3 server needs its own staged dependency tree, including nested native binaries.
module.exports = function copyT3Dependencies({ appOutDir, electronPlatformName, arch, packager }) {
  const resources =
    electronPlatformName === 'darwin'
      ? path.join(appOutDir, packager.appInfo.productFilename + '.app', 'Contents', 'Resources')
      : path.join(appOutDir, 'resources');
  const source = path.resolve(__dirname, '../../../dist/t3/node_modules');
  const prebuilds = path.join(source, 'node-pty/prebuilds');
  cpSync(source, path.join(resources, 't3', 'node_modules'), {
    recursive: true,
    filter(file) {
      // node-pty loads its own platform directory including the ConPTY helpers.
      if (path.dirname(file) === prebuilds && arch !== Arch.universal) {
        return path.basename(file) === `${electronPlatformName}-${Arch[arch]}`;
      }
      return !file.endsWith('.pdb');
    },
  });
};
