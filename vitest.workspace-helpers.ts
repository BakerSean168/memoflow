import path from 'node:path';
import type { Alias } from 'vite';

/**
 * Bind a domain package's own `@/` root alias to its `src` directory.
 *
 * Used by the integration suites, which run without the shared project config and therefore
 * need to bind the root alias to the package that owns the suite.
 */
export function createPackageRootAliasEntries(projectRoot: string): Alias[] {
  return [
    {
      find: /^@\/(.+)/,
      replacement: path.resolve(projectRoot, './src/$1'),
    },
  ];
}

/**
 * Cross-package `@/` root alias resolver for Vitest.
 *
 * A project-local `resolve.alias` can only bind `@/` to the project that owns the config. This
 * plugin resolves `@/<subpath>` imports against the *importing* package's `src` directory, so a
 * domain package can use its own root alias from inside another workspace project.
 *
 * Workspace package specifiers (`@memoflow/*`) are not handled here: they resolve through the
 * alias entries rendered from the `@memoflow/source` export condition of every workspace package
 * (`workspace-resolution.ts`).
 */
export const domainResolveAtAlias = {
  name: 'domain-resolve-at-alias',
  enforce: 'pre' as const,
  async resolveId(
    this: {
      resolve: (id: string, importer: string, opts: Record<string, unknown>) => Promise<unknown>;
    },
    source: string,
    importer: string | undefined,
    options: Record<string, unknown>,
  ) {
    if (!source.startsWith('@/') || !importer) return null;
    const subpath = source.slice(2);
    const packagesDir = path.resolve(import.meta.dirname, 'packages');

    const domainPackages = [
      'task',
      'setting',
      'goal',
      'routine',
      'ai',
      'cloud-auth',
      'account',
      'account-contracts',
      'notification',
      'repository',
      'schedule',
      'scheduler',
      'schedule-orchestration',
    ];

    let root: string | null = null;
    for (const pkg of domainPackages) {
      if (importer.startsWith(path.resolve(packagesDir, pkg) + '/')) {
        root = path.resolve(packagesDir, pkg, 'src');
        break;
      }
    }

    if (!root) return null;

    const resolved = path.resolve(root, subpath);
    return this.resolve(resolved, importer, {
      ...options,
      skipSelf: true,
    });
  },
};
