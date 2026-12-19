const { cpSync } = require('node:fs');
const path = require('node:path');

// electron-builder skips node_modules while walking extraResources. The standalone
// T3 server needs its own staged dependency tree, including nested native binaries.
module.exports = function copyT3Dependencies({ appOutDir, electronPlatformName, packager }) {
  const resources =
    electronPlatformName === 'darwin'
      ? path.join(appOutDir, packager.appInfo.productFilename + '.app', 'Contents', 'Resources')
      : path.join(appOutDir, 'resources');
  cpSync(
    path.resolve(__dirname, '../../../dist/t3/node_modules'),
    path.join(resources, 't3', 'node_modules'),
    { recursive: true },
  );
};
