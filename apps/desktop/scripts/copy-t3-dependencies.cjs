const { cpSync } = require('node:fs');
const path = require('node:path');
const { includeDependency } = require('../../../tools/runtime/t3/package-files.cjs');
const { Arch } = require('app-builder-lib');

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
