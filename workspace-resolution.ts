/**
 * Workspace package resolution for Vite and Vitest.
 *
 * Every workspace package publishes a `@memoflow/source` export condition that points at its
 * TypeScript sources (`packages/<name>/package.json` → `exports`). Activating that condition
 * makes Vite resolve `@memoflow/*` specifiers through the package's own export map, so the
 * repository needs no per-package alias table to reach a sibling package's source entrypoint.
 *
 * The published `types`/`import` conditions stay the resolution path for production builds and
 * for consumers that do not enable the custom condition.
 */
import path from 'node:path';
import { defaultClientConditions, defaultServerConditions, type Alias } from 'vite';

/** Custom export condition published by every workspace package. */
export const WORKSPACE_SOURCE_CONDITION = '@memoflow/source';

/** Export conditions for browser-facing resolution (Vite client environment). */
export const workspaceClientConditions = [WORKSPACE_SOURCE_CONDITION, ...defaultClientConditions];

/** Export conditions for server-side resolution (Vite SSR environment, Vitest node runtime). */
export const workspaceServerConditions = [WORKSPACE_SOURCE_CONDITION, ...defaultServerConditions];

/**
 * Prepend the workspace source condition to an existing export condition list.
 *
 * Vite replaces (rather than extends) the default condition list when `resolve.conditions` is
 * set, so callers that need their own list must add the workspace condition explicitly.
 */
export function withWorkspaceSourceCondition(conditions: readonly string[] = []): string[] {
  return [
    WORKSPACE_SOURCE_CONDITION,
    ...conditions.filter((condition) => condition !== WORKSPACE_SOURCE_CONDITION),
  ];
}

/**
 * Build the `resolve` options that resolve workspace packages to their sources.
 *
 * Project-local aliases (for example the `@/` root alias) stay explicit; only the
 * `@memoflow/*` package specifiers are handed to the export map. The SSR block is required
 * because Vite reads the server-side conditions from `ssr.resolve.conditions` instead of
 * `resolve.conditions`.
 */
export function createWorkspaceResolveOptions(alias: Alias[] = []) {
  return {
    resolve: {
      alias,
      conditions: workspaceClientConditions,
    },
    ssr: {
      resolve: {
        conditions: workspaceServerConditions,
      },
    },
  };
}

/**
 * Root aliases of the `@memoflow/ui-vue-shadcn` package.
 *
 * The shared component library publishes `@/components/ui/*` and `@/lib/*` through its own `@/`
 * root alias. Consumers outside that package need the same binding, so it is declared once here
 * instead of being repeated by every consumer config.
 */
export function createUiVueRootAliasEntries(workspaceRoot: string): Alias[] {
  const uiVueRoot = path.resolve(workspaceRoot, 'packages/ui-vue-shadcn/src');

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
