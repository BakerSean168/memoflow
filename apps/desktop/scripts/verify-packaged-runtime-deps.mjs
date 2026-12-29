import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import * as asar from '@electron/asar';
import {
  electronExternalWorkspacePackages,
  electronJsExternalPackages,
  electronNativeRuntimePackages,
  electronRebuildModules,
  nativeLoaderRuntimePackages,
  powerSyncRuntimePackages,
} from '../runtime-external.config.mjs';

const require = createRequire(import.meta.url);
const desktopRoot = path.resolve(import.meta.dirname, '..');
const workspaceRoot = path.resolve(desktopRoot, '..', '..');
const requestedDistRoot = process.env.DESKTOP_PACKAGE_OUTPUT_DIR;
const seenPackages = new Set();
const seenNativePackages = new Set();
const requiredUnpackedPackages = new Set(powerSyncRuntimePackages);
const requiredRuntimeLoaderPackages = new Set(nativeLoaderRuntimePackages);

// libsql is a thin JS loader whose N-API binding lives in a platform-specific
// optional dependency (@libsql/<target>, e.g. @libsql/linux-x64-gnu). The
// libsql package tree ships even when the matching platform package was not
// installed or not unpacked, and require('@libsql/<target>') then throws only
// at runtime when libSQL is first opened. Resolve the target the same way
// libsql's own loader does (@neon-rs/load currentTarget with the glibc fallback)
// and assert that the real index.node binding exists unpacked next to app.asar.
function resolveLibsqlPlatformPackage() {
  let target;
  try {
    // Same resolution libsql/index.js performs: on glibc Linux, musl targets
    // are remapped to their gnu counterparts.
    const { currentTarget } = require('@neon-rs/load');
    target = currentTarget();
    if (target === 'linux-x64-musl' || target === 'linux-arm64-musl') {
      try {
        const { familySync } = require('detect-libc');
        if (familySync() === 'glibc') {
          target = target.replace(/-musl$/, '-gnu');
        }
      } catch {
        // detect-libc unavailable: keep the loader's target
      }
    }
  } catch {
    // @neon-rs/load unavailable (e.g. partial install): fall back to the
    // platform/arch mapping for the packaged platforms.
    if (process.platform === 'linux' && (process.arch === 'x64' || process.arch === 'arm64')) {
      target = `linux-${process.arch}-gnu`;
    } else if (
      process.platform === 'darwin' &&
      (process.arch === 'x64' || process.arch === 'arm64')
    ) {
      target = `darwin-${process.arch}`;
    } else if (
      process.platform === 'win32' &&
      (process.arch === 'x64' || process.arch === 'arm64')
    ) {
      target = process.arch === 'x64' ? 'win32-x64-msvc' : 'win32-arm64-msvc';
    }
  }

  return target ? `@libsql/${target}` : null;
}
const libsqlPlatformPackage = resolveLibsqlPlatformPackage();
// Static assets ship as unpacked extra resources next to app.asar. The runtime
// resolves icons, the default avatar and notification sounds from
// <resources>/assets; without the real files the Windows tray falls back to an
// inline SVG that reads as a dark square, so missing assets are packaging
// regressions.
const requiredAssetResources = [
  'assets/images/logos/MemoFlow.ico',
  'assets/images/logos/MemoFlow-Tray-Windows-16.png',
  'assets/images/logos/MemoFlow-Tray-Windows-32.png',
  'assets/images/logos/MemoFlow-32.png',
  'assets/images/logos/MemoFlow-512.png',
  'assets/images/avatars/profile1.png',
  'assets/audio/notifications/alert.wav',
  'assets/audio/notifications/default.wav',
  'assets/audio/notifications/error.wav',
  'assets/audio/notifications/reminder.wav',
  'assets/audio/notifications/success.wav',
];

function normalizePath(filePath) {
  return filePath.replace(/\\/g, '/').replace(/^\/+/, '');
}

/**
 * Residual 1198 keep-boundary: desktop packaged-deps readJson — filesystem path → parsed JSON.
 * Synchronous fs.readFileSync + JSON.parse for package.json inspection (throws on bad JSON).
 * Soft residual 1198: auth-web Response→unknown|null and e2e stream→Record differ (no force-merge).
 */
function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function resolveWorkspacePackageJson(packageName) {
  if (!packageName.startsWith('@memoflow/')) {
    return null;
  }

  const packageDirName = packageName.split('/')[1];
  const candidatePaths = [
    path.join(workspaceRoot, 'packages', packageDirName, 'package.json'),
    path.join(workspaceRoot, 'apps', packageDirName, 'package.json'),
  ];

  for (const candidatePath of candidatePaths) {
    if (fs.existsSync(candidatePath)) {
      return candidatePath;
    }
  }

  return null;
}

function resolvePackageJson(packageName) {
  const workspacePackageJson = resolveWorkspacePackageJson(packageName);
  if (workspacePackageJson) {
    return workspacePackageJson;
  }

  const packagePathParts = packageName.split('/');
  const directCandidatePaths = [
    path.join(desktopRoot, 'node_modules', ...packagePathParts, 'package.json'),
    path.join(workspaceRoot, 'node_modules', ...packagePathParts, 'package.json'),
  ];

  for (const candidatePath of directCandidatePaths) {
    if (fs.existsSync(candidatePath)) {
      return candidatePath;
    }
  }

  const resolvedEntry = require.resolve(packageName, {
    paths: [desktopRoot, workspaceRoot],
  });

  let currentDir = path.dirname(resolvedEntry);
  while (true) {
    const candidatePath = path.join(currentDir, 'package.json');
    if (fs.existsSync(candidatePath)) {
      const candidateJson = readJson(candidatePath);
      if (candidateJson.name === packageName) {
        return candidatePath;
      }
    }

    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) {
      break;
    }
    currentDir = parentDir;
  }

  throw new Error(`Unable to resolve package.json for ${packageName}`);
}

// Per-package policies for native module dependency closure verification.
// Describes which dependency *edges* to prune when walking from a specific
// package.  This handles cases where upstream packages list install-time
// tooling in `dependencies` instead of `devDependencies`.
//
// Format:  { [packageName]: { ignoreSubtreesFrom: string[] } }
//   ignoreSubtreesFrom – when walking packageName's dependencies and
//   encountering one of these names, skip the entire subtree below it.
const nativeRuntimePolicies = {
  // argon2 install script: "cross-env ZERO_AR_DATE=1 node-gyp-build"
  //   cross-env     – only invoked during `npm install`, not at app runtime
  //   node-addon-api – C++ header files consumed by node-gyp at compile time
  // Kept in the runtime closure:
  //   @phc/format    – real JS runtime dependency
  //   node-gyp-build – can act as a bindings loader at runtime
  argon2: {
    ignoreSubtreesFrom: ['cross-env', 'node-addon-api'],
  },
  // better-sqlite3 loads `bindings` at runtime to locate the compiled addon,
  // but `prebuild-install` and everything below it is only used during install.
  'better-sqlite3': {
    ignoreSubtreesFrom: ['prebuild-install'],
  },
};

function collectRuntimeDependencyClosure(packageName, parentPackage = null) {
  if (seenPackages.has(packageName)) {
    return;
  }

  // Edge-based pruning: if the parent has a policy that ignores this edge,
  // skip this package and everything below it.
  const parentPolicy = parentPackage && nativeRuntimePolicies[parentPackage];
  if (parentPolicy?.ignoreSubtreesFrom?.includes(packageName)) {
    return;
  }

  seenPackages.add(packageName);

  const packageJsonPath = resolvePackageJson(packageName);
  const packageJson = readJson(packageJsonPath);
  const dependencies = packageJson.dependencies ?? {};

  for (const [dependencyName, dependencyVersion] of Object.entries(dependencies)) {
    if (String(dependencyVersion).startsWith('workspace:')) {
      continue;
    }
    collectRuntimeDependencyClosure(dependencyName, packageName);
  }
}

function findPackagedAsars(rootDir) {
  if (!fs.existsSync(rootDir)) {
    return [];
  }

  const discovered = [];
  const stack = [rootDir];

  while (stack.length > 0) {
    const currentDir = stack.pop();
    if (!currentDir) {
      continue;
    }

    for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
      const entryPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        stack.push(entryPath);
        continue;
      }
      if (entry.isFile() && entry.name === 'app.asar') {
        discovered.push(entryPath);
      }
    }
  }

  return discovered.sort();
}

function collectPackedFiles(rootDir) {
  if (!fs.existsSync(rootDir)) {
    return new Set();
  }

  return new Set(
    fs.readdirSync(rootDir, { recursive: true }).map((entry) => normalizePath(String(entry))),
  );
}

for (const packageName of [...electronJsExternalPackages, ...electronExternalWorkspacePackages]) {
  collectRuntimeDependencyClosure(packageName);
}
for (const packageName of electronNativeRuntimePackages) {
  collectRuntimeDependencyClosure(packageName);
  seenNativePackages.add(packageName);
}

const distRoots = [
  requestedDistRoot
    ? path.resolve(desktopRoot, requestedDistRoot)
    : path.join(desktopRoot, 'dist-package'),
];

const packagedAsars = distRoots.flatMap((rootDir) => findPackagedAsars(rootDir));
const resourceNodeModulesFiles = new Set(
  distRoots.flatMap((rootDir) => {
    const resourceNodeModulesRoot = path.join(rootDir, 'resources', 'node_modules');
    return [...collectPackedFiles(resourceNodeModulesRoot)];
  }),
);

if (packagedAsars.length === 0) {
  throw new Error(`No packaged app.asar found under ${distRoots.join(', ')}`);
}

for (const asarPath of packagedAsars) {
  const files = new Set(asar.listPackage(asarPath).map(normalizePath));
  // File inventory alone can pass a corrupt archive when build outputs changed
  // between ASAR's size scan and content copy. Verify executable entry bytes.
  function verifiedEntry(entry) {
    const nativePath = path.normalize(entry);
    const stat = asar.statFile(asarPath, nativePath);
    const bytes = asar.extractFile(asarPath, nativePath);
    if (
      stat.integrity?.algorithm !== 'SHA256' ||
      createHash('sha256').update(bytes).digest('hex') !== stat.integrity.hash
    )
      throw new Error(`Packaged entry integrity mismatch: ${entry} in ${asarPath}`);
    return bytes;
  }
  const appPackage = JSON.parse(verifiedEntry('package.json').toString('utf8'));
  if (typeof appPackage.main !== 'string' || !files.has(normalizePath(appPackage.main)))
    throw new Error(`Packaged app has no valid main entry in ${asarPath}`);
  verifiedEntry(appPackage.main);
  verifiedEntry('dist-renderer/index.html');
  const prisma = 'node_modules/@memoflow/database/dist/generated/prisma';
  for (const file of [
    'client.js',
    'index.js',
    'query_compiler_fast_bg.js',
    'query_compiler_fast_bg.wasm-base64.js',
  ]) {
    verifiedEntry(`${prisma}/${file}`);
  }
  for (const file of files) {
    if (
      file.endsWith('.map') ||
      file.includes('/@memoflow/database/src/') ||
      /^node_modules\/(mermaid|echarts|@memoflow\/app-vue)\//u.test(file)
    ) {
      throw new Error(`Unexpected build dependency in ${asarPath}: ${file}`);
    }
  }
  const resourcesRoot = path.dirname(asarPath);
  const t3 = path.join(resourcesRoot, 't3');
  const expectedRevision = fs.readFileSync(path.join(workspaceRoot, 'dist/t3/revision'), 'utf8');
  if (fs.readFileSync(path.join(t3, 'revision'), 'utf8') !== expectedRevision)
    throw new Error('Packaged T3 revision differs from the staged runtime');
  for (const entry of [
    process.platform === 'win32' ? 'node.exe' : 'node',
    'adapter.mjs',
    'server/bin.mjs',
    'server/client/index.html',
    'node_modules/node-pty/package.json',
    ...(process.platform === 'win32'
      ? [
          'conpty.node',
          'conpty_console_list.node',
          'conpty/conpty.dll',
          'conpty/OpenConsole.exe',
        ].map((file) => `node_modules/node-pty/prebuilds/win32-${process.arch}/${file}`)
      : []),
    'LICENSE',
  ]) {
    const file = path.join(t3, entry);
    if (!fs.statSync(file).isFile() || !fs.statSync(file).size)
      throw new Error('Invalid packaged T3 resource: ' + file);
  }
  const missingAssetResources = requiredAssetResources.filter(
    (relativePath) => !fs.existsSync(path.join(resourcesRoot, ...relativePath.split('/'))),
  );
  if (missingAssetResources.length > 0) {
    throw new Error(
      [
        `Packaged Desktop is missing static asset resources in ${resourcesRoot}`,
        ...missingAssetResources.map((relativePath) => `- ${relativePath}`),
      ].join('\n'),
    );
  }
  // gray-matter@4 depends on js-yaml@3's safeLoad/safeDump API. electron-builder
  // can incorrectly hoist js-yaml@4 underneath gray-matter, breaking Local Vault.
  // The main entry and every split chunk must bundle gray-matter with its own
  // compatible dependency tree rather than loading an external hoisted copy.
  for (const entry of files) {
    if (!entry.startsWith('dist-electron/') || !entry.endsWith('.cjs')) continue;
    const source = verifiedEntry(entry).toString('utf8');
    if (/\b(?:require|import)\s*\(\s*['"]gray-matter['"]\s*\)/u.test(source)) {
      throw new Error(
        `Packaged Desktop must bundle gray-matter (js-yaml compatibility): ${entry} in ${asarPath}`,
      );
    }
  }
  const unpackedRoot = `${asarPath}.unpacked`;
  const unpackedFiles = collectPackedFiles(unpackedRoot);
  const missingPackages = [...seenPackages]
    .filter((packageName) => {
      if (requiredUnpackedPackages.has(packageName) || seenNativePackages.has(packageName)) {
        return (
          !unpackedFiles.has(`node_modules/${packageName}/package.json`) &&
          !resourceNodeModulesFiles.has(`${packageName}/package.json`) &&
          !files.has(`node_modules/${packageName}/package.json`)
        );
      }
      return !files.has(`node_modules/${packageName}/package.json`);
    })
    .sort();

  const nativeBindingPaths = new Set([...unpackedFiles, ...resourceNodeModulesFiles]);
  // A package.json alone does not guarantee that the rebuilt Electron binding
  // is present and unpacked from app.asar.
  const missingNativeBindings = electronRebuildModules.filter(
    (packageName) =>
      ![...nativeBindingPaths].some(
        (filePath) =>
          filePath.startsWith(`node_modules/${packageName}/`) &&
          filePath.endsWith('.node') &&
          (process.platform !== 'win32' ||
            !filePath.includes('/prebuilds/') ||
            filePath.includes(`/prebuilds/win32-${process.arch}`)),
      ),
  );
  if (missingNativeBindings.length > 0) {
    throw new Error(
      [
        `Packaged Desktop is missing compiled native bindings in ${asarPath}`,
        ...missingNativeBindings.map(
          (packageName) => `- ${packageName}: no .node in app.asar.unpacked`,
        ),
      ].join('\n'),
    );
  }

  if (libsqlPlatformPackage) {
    const packagePrefix = `node_modules/${libsqlPlatformPackage}/`;
    const hasPlatformPackage = [...nativeBindingPaths].some(
      (filePath) => filePath === `${packagePrefix}package.json`,
    );
    const hasPlatformBinding = [...nativeBindingPaths].some(
      (filePath) => filePath.startsWith(packagePrefix) && filePath.endsWith('.node'),
    );
    if (!hasPlatformPackage || !hasPlatformBinding) {
      throw new Error(
        [
          `Packaged Desktop is missing the libsql platform binding ${libsqlPlatformPackage} in ${asarPath}`,
          ...(hasPlatformPackage ? [] : [`- ${libsqlPlatformPackage}: package.json missing`]),
          ...(hasPlatformBinding
            ? []
            : [`- ${libsqlPlatformPackage}: no .node in app.asar.unpacked`]),
        ].join('\n'),
      );
    }
  }

  const missingUnpackedPackages = [...requiredUnpackedPackages]
    .filter((packageName) => !unpackedFiles.has(`node_modules/${packageName}/package.json`))
    .sort();

  const missingRuntimeLoaderPackages = [...requiredRuntimeLoaderPackages]
    .filter(
      (packageName) =>
        !unpackedFiles.has(`node_modules/${packageName}/package.json`) &&
        !resourceNodeModulesFiles.has(`${packageName}/package.json`) &&
        !files.has(`node_modules/${packageName}/package.json`),
    )
    .sort();

  if (
    missingPackages.length > 0 ||
    missingUnpackedPackages.length > 0 ||
    missingRuntimeLoaderPackages.length > 0
  ) {
    throw new Error(
      [
        `Packaged runtime dependency verification failed for ${asarPath}`,
        'Missing packages:',
        ...missingPackages.map((packageName) => `- ${packageName}`),
        ...(missingUnpackedPackages.length > 0 ? ['Missing unpacked packages:'] : []),
        ...missingUnpackedPackages.map((packageName) => `- ${packageName}`),
        ...(missingRuntimeLoaderPackages.length > 0 ? ['Missing runtime loader packages:'] : []),
        ...missingRuntimeLoaderPackages.map((packageName) => `- ${packageName}`),
      ].join('\n'),
    );
  }

  // Winston 3 requires the CommonJS is-stream 2 API. electron-builder's
  // hoister can otherwise place ESM-only is-stream 4 under Winston.
  const winstonIsStreamPath = [
    'node_modules/winston/node_modules/is-stream/package.json',
    'node_modules/is-stream/package.json',
  ].find((packagePath) => files.has(packagePath));
  const winstonIsStreamVersion = winstonIsStreamPath
    ? JSON.parse(asar.extractFile(asarPath, path.normalize(winstonIsStreamPath)).toString()).version
    : undefined;
  if (!winstonIsStreamVersion?.startsWith('2.')) {
    throw new Error(
      `Packaged Winston requires is-stream 2, found ${winstonIsStreamVersion ?? 'none'} in ${asarPath}`,
    );
  }

  console.log(
    `[verify-packaged-runtime-deps] Verified ${seenPackages.size} runtime packages in ${asarPath}`,
  );
}
