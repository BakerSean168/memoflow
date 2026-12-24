#!/usr/bin/env node
/**
 * Generate the Playwright-facing workspace path map.
 *
 * TypeScript, Vite and Vitest resolve workspace packages through the
 * `@memoflow/source` export condition (see `workspace-resolution.ts`). Playwright's
 * own TypeScript transform does not support export conditions, so the browser
 * suites need an explicit `paths` map.
 *
 * This tool renders that map from the same package export maps, so the export
 * map stays the single source of truth:
 *
 *   node ./tools/build/generate-workspace-paths.mjs --write
 *   node ./tools/build/generate-workspace-paths.mjs --check
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const toolDir = path.dirname(fileURLToPath(import.meta.url));
const workspaceRoot = path.resolve(toolDir, '../..');
const target = path.join(workspaceRoot, 'tsconfig.workspace-paths.json');
const packagesDir = path.join(workspaceRoot, 'packages');

export const WORKSPACE_SOURCE_CONDITION = '@memoflow/source';

/** Read every workspace package export map and derive its TypeScript path entry. */
export function collectWorkspacePaths(root = workspaceRoot) {
  const paths = {};

  for (const entry of readdirSync(path.join(root, 'packages'), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifest = JSON.parse(
      readFileSync(path.join(root, 'packages', entry.name, 'package.json'), 'utf8'),
    );
    const name = manifest.name;
    if (!name?.startsWith('@memoflow/')) continue;

    for (const [key, value] of Object.entries(manifest.exports ?? {})) {
      const source = typeof value === 'object' ? value?.[WORKSPACE_SOURCE_CONDITION] : null;
      if (!source) continue;

      const subpath = key === '.' ? '' : key.slice(1);
      const specifier = `${name}${subpath}`;
      const file = path.join(root, 'packages', entry.name, source.replace(/^\.\//, ''));
      paths[specifier] = [path.relative(root, file).split(path.sep).join('/')];
    }
  }

  return Object.fromEntries(Object.entries(paths).sort(([a], [b]) => a.localeCompare(b)));
}

export function renderWorkspacePathsConfig(paths) {
  const entries = Object.entries(paths)
    .map(
      ([specifier, targets]) =>
        `      "${specifier}": [${targets.map((t) => `"${t}"`).join(', ')}]`,
    )
    .join(',\n');
  return `{
  // Workspace packages resolve through the \`@memoflow/source\` export
  // condition, which TypeScript activates through \`customConditions\`. Two
  // consumers cannot use export conditions: Playwright's TypeScript transform
  // and the \`tsx\` runtime (the API dev server and its integration fixtures).
  // They resolve workspace packages through this path map instead.
  //
  // It is generated from the workspace package export maps by
  // tools/build/generate-workspace-paths.mjs — never hand-edit it.
  "extends": "./tsconfig.base.json",
  "compilerOptions": {
    // \`baseUrl\` anchors the root-relative path targets for consumers that
    // require one (the \`tsx\` resolver rejects relative targets without it).
    "baseUrl": ".",
    "paths": {
${entries}
    }
  }
}
`;
}

export function syncWorkspacePaths({ write = false } = {}) {
  const paths = collectWorkspacePaths();
  const rendered = renderWorkspacePathsConfig(paths);

  if (!write) {
    const current = readFileSync(target, 'utf8');
    if (current !== rendered) {
      console.error(
        '[workspace-paths] tsconfig.workspace-paths.json drifted from the package export maps',
      );
      return 1;
    }
    console.log(
      `[workspace-paths] ${Object.keys(paths).length} workspace paths match the package export maps`,
    );
    return 0;
  }

  writeFileSync(target, rendered);
  console.log(
    `[workspace-paths] regenerated tsconfig.workspace-paths.json (${Object.keys(paths).length} paths)`,
  );
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let write = false;
  for (const arg of process.argv.slice(2)) {
    if (arg === '--write') write = true;
    else if (arg === '--check') write = false;
    else throw new Error(`unknown argument ${arg}`);
  }
  process.exitCode = syncWorkspacePaths({ write });
}
