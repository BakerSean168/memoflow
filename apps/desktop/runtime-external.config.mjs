import workspaceExternals from './runtime-workspace-externals.json' with { type: 'json' };

export const electronRebuildModules = ['argon2', 'better-sqlite3'];
export const electronNativeModules = ['electron', ...electronRebuildModules];

// libsql is bundled through AI, but dynamically loads its platform N-API binding.
// Include its package tree without rebuilding its ABI-independent binding.
export const electronNativeRuntimePackages = [...electronRebuildModules, 'libsql'];

export const electronJsExternalPackages = [
  '@powersync/node',
  '@powersync/common',
  'date-fns',
  // js-yaml 3 leaves an optional require('esprima') in the bundled Local Vault loader.
  'esprima',
  // Bundle gray-matter and its js-yaml 3 dependency into main.cjs.
  // electron-builder's hoister otherwise substitutes js-yaml 4 at runtime.
  'winston',
  'winston-daily-rotate-file',
];

export const electronExternalWorkspacePackages = workspaceExternals;

export const powerSyncRuntimePackages = [
  '@powersync/node',
  '@powersync/common',
  'async-mutex',
  'bson',
  'comlink',
  'event-iterator',
  'undici',
];

export const nativeLoaderRuntimePackages = ['bindings', 'file-uri-to-path'];
