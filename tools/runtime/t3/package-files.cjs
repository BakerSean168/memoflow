const path = require('node:path');

function isRuntimeFile(file) {
  return !/\.(?:map|d\.[cm]?ts|pdb)$/.test(file);
}

function includeDependency(relative) {
  return (
    isRuntimeFile(relative) &&
    !relative.startsWith('cytoscape-fcose' + path.sep + 'demo' + path.sep)
  );
}

module.exports = { isRuntimeFile, includeDependency };
