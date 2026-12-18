/**
 * Import boundary lock for @memoflow/data-portability-contracts.
 *
 * The package sits at the bottom of the data-portability graph: its runtime
 * dependencies are zod and the foundational `@memoflow/transport-contracts`
 * contract leaf. #630 §4.11 settled the profile-import entanglement by keeping
 * the desktop wrapper schemas in @memoflow/desktop-contracts, which now depends
 * on this package — so any *other* `@memoflow/*` import here would close a
 * package cycle (desktop-contracts → data-portability-contracts → …) or turn a
 * business contract into a consumer of another domain.
 *
 * Issue #1677 Phase 2 added the client port here so client shells stop reaching
 * the data-portability server package for a type. The port signature needs the
 * shared `Result` envelope, so `@memoflow/transport-contracts` is the one
 * allowed workspace import: it declares zod as its only dependency and imports
 * no workspace package, so it cannot introduce a cycle.
 */
const ALLOWED_WORKSPACE_DEPENDENCIES = ['@memoflow/transport-contracts'];
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const packageRoot = join(import.meta.dirname, '..');
const sourceRoot = join(packageRoot, 'src');

function productionSources(root: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.name.endsWith('.spec.ts') || entry.name.endsWith('.test.ts')) continue;
    const path = join(root, entry.name);
    if (entry.isDirectory()) files.push(...productionSources(path));
    else if (entry.name.endsWith('.ts')) files.push(path);
  }
  return files;
}

describe('data-portability-contracts import boundary', () => {
  it('declares zod as its only package dependency', () => {
    const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    expect(Object.keys(manifest.dependencies ?? {}).sort()).toEqual(
      [...ALLOWED_WORKSPACE_DEPENDENCIES, 'zod'].sort(),
    );
  });

  it('imports no other workspace package from production sources', () => {
    const violations = productionSources(sourceRoot).flatMap((file) => {
      const source = readFileSync(file, 'utf8');
      return [...source.matchAll(/from\s+'(@memoflow\/[^']+)'/g)]
        .map((match) => match[1])
        .filter((specifier) =>
          ALLOWED_WORKSPACE_DEPENDENCIES.every(
            (allowed) => specifier !== allowed && !specifier.startsWith(`${allowed}/`),
          ),
        )
        .map((specifier) => `${file}: ${specifier}`);
    });
    expect(violations).toEqual([]);
  });
});
