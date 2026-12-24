/**
 * Workspace package resolution for Vite and Vitest.
 *
 * Every workspace package publishes a `@memoflow/source` export condition that
 * points at its TypeScript sources (`packages/<name>/package.json` →
 * `exports`). That export map is the single source of truth for workspace
 * package resolution:
 *
 * - TypeScript reaches the sources through the custom export condition
 *   (`tsconfig.workspace-src.json` → `customConditions`).
 * - Playwright's TypeScript transform does not support export conditions, so it
 *   uses the generated `tsconfig.workspace-paths.json` path map.
 * - Vite and Vitest use the alias entries rendered here from the same export
 *   maps, so a workspace package resolves to its source entrypoint without a
 *   hand-maintained alias table. The alias form is used instead of the export
 *   condition because Vite's own condition list is shared with its dependency
 *   pre-bundling, where an extra condition changes how third-party packages
 *   resolve.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import type { Alias } from 'vite';

/** Custom export condition published by every workspace package. */
export const WORKSPACE_SOURCE_CONDITION = '@memoflow/source';

/** The packages that own a workspace export map. */
function workspacePackageManifests(workspaceRoot: string) {
  const packagesDir = path.join(workspaceRoot, 'packages');
  const manifests: Array<{ name: string; dir: string; exports: Record<string, unknown> }> = [];

  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifestPath = path.join(packagesDir, entry.name, 'package.json');
    let manifest: { name?: string; exports?: Record<string, unknown> };
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch {
      continue;
    }
    if (!manifest.name?.startsWith('@memoflow/')) continue;
    manifests.push({
      name: manifest.name,
      dir: path.join(packagesDir, entry.name),
      exports: manifest.exports ?? {},
    });
  }

  return manifests;
}

function sourceTarget(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  const target = (value as Record<string, string>)[WORKSPACE_SOURCE_CONDITION];
  return typeof target === 'string' ? target : null;
}

/** The published target of an export entry, or `null` when it publishes none. */
function publishedTarget(value: unknown): string | null {
  if (typeof value === 'string') return value;
  const source = sourceTarget(value);
  if (source) return source;
  if (!value || typeof value !== 'object') return null;
  const target = (value as Record<string, string>).import;
  return typeof target === 'string' ? target : null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Render the alias entries that resolve workspace packages to their sources.
 *
 * Order matters: Vite matches alias entries in order, so the exact subpath
 * entries come first, the deep-import pattern second and the bare package
 * entry last (a bare entry would otherwise swallow every subpath).
 */
export function createWorkspaceAliasEntries(workspaceRoot: string): Alias[] {
  const exact: Alias[] = [];
  const deep: Alias[] = [];
  const bare: Alias[] = [];

  for (const manifest of workspacePackageManifests(workspaceRoot)) {
    const srcDir = path.join(manifest.dir, 'src');
    for (const [key, value] of Object.entries(manifest.exports)) {
      if (key === '.') {
        const source = sourceTarget(value);
        if (!source) continue;
        bare.push({
          find: new RegExp(`^${escapeRegExp(manifest.name)}$`),
          replacement: path.join(manifest.dir, source.replace(/^\.\//, '')),
        });
        continue;
      }
      if (key.includes('*')) {
        deep.push({
          find: new RegExp(`^${escapeRegExp(manifest.name)}\\/(.+)$`),
          replacement: `${srcDir}/$1`,
        });
        continue;
      }
      // A published asset (for example the packaged `./style.css`) has no
      // source condition; it still owns its specifier, so the exact entry
      // points at the published target instead of letting the deep-import
      // pattern rewrite it into the package source directory.
      const published = publishedTarget(value);
      const source = sourceTarget(value);
      if (!published && !source) continue;
      const resolved = path.join(manifest.dir, (source ?? published!).replace(/^\.\//, ''));
      // The exact entry is anchored so a deeper import (`<pkg>/helpers/x`) is
      // not swallowed by the `<pkg>/helpers` entry.
      exact.push({
        find: new RegExp(`^${escapeRegExp(`${manifest.name}${key.slice(1)}`)}$`),
        replacement: resolved,
      });
    }
    // Deep imports that the export map does not name resolve inside the
    // package source directory, mirroring the historical workspace alias table.
    deep.push({
      find: new RegExp(`^${escapeRegExp(manifest.name)}\\/(.+)$`),
      replacement: `${srcDir}/$1`,
    });
  }

  return [...exact, ...deep, ...bare];
}

/**
 * Root aliases of the `@memoflow/ui-vue-shadcn` package.
 *
 * The shared component library publishes `@/components/ui/*` and `@/lib/*` through its own `@/`
 * root alias. Consumers outside that package need the same binding, so it is declared once here
 * instead of being repeated by every consumer config.
 */
export function createUiVueRootAliasEntries(workspaceRoot: string): Alias[] {
  const uiVueRoot = path.join(workspaceRoot, 'packages/ui-vue-shadcn/src');

  return [
    {
      find: /^@\/components\/ui\/(.+)$/,
      replacement: `${uiVueRoot}/components/ui/$1`,
    },
    {
      find: /^@\/lib\/(.+)$/,
      replacement: `${uiVueRoot}/lib/$1`,
    },
  ];
}
