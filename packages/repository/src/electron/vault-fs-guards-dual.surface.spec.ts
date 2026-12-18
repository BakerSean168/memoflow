import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isMissing, isTemporaryFile } from './vault-fs-guards';

/**
 * Residual 957: vault FS guard duals retired (isMissing + isTemporaryFile).
 * Sole bodies in vault-fs-guards.ts; local-vault-runtime + desktop auto-sync/git runtime import them.
 * Soft residual 955: app-vue AI getRecordString dual retired
 *   (packages/ai-ui/src/composables/get-record-string-dual.surface.spec.ts).
 * Soft residual 958: tip focused suite numbers track Residual 958 evidence tip (270/1197).
 * Soft residual 959: normalizeEmail dual retired (packages/authentication/src/server/shared/normalize-email-dual.surface.spec.ts).
 * isTemporarySyncFile name retired onto isTemporaryFile sole.
 * Does not flip §13.2 checkboxes.
 */
describe('vault FS guards dual retired (residual 957)', () => {
  const dir = __dirname;
  const sole = readFileSync(resolve(dir, 'vault-fs-guards.ts'), 'utf8');
  const localVault = readFileSync(resolve(dir, 'local-vault-runtime.ts'), 'utf8');
  const storage = readFileSync(resolve(dir, 'local-vault-runtime-storage.ts'), 'utf8');
  const health = readFileSync(resolve(dir, 'local-vault-runtime-health.ts'), 'utf8');
  const noteReader = readFileSync(resolve(dir, 'local-vault-runtime-note-reader.ts'), 'utf8');
  const policy = readFileSync(resolve(dir, 'local-vault-runtime-policy.ts'), 'utf8');
  const index = readFileSync(resolve(dir, 'index.ts'), 'utf8');

  it('owns sole isMissing / isTemporaryFile helper bodies and electron barrel export', () => {
    expect(sole).toContain('Residual 957');
    expect(sole).toMatch(/export function isMissing\b/);
    expect(sole).toMatch(/export function isTemporaryFile\b/);
    expect(sole).toContain("code === 'ENOENT'");
    expect(sole).toContain("name === '.DS_Store'");
    expect(index).toContain("export { isMissing, isTemporaryFile } from './vault-fs-guards'");
  });

  it('local-vault + desktop auto-sync/git import sole without local dual bodies', () => {
    const vaultRuntimeModules = [localVault, storage, health, noteReader, policy].join('\n');
    expect(storage).toContain("import { isMissing, isTemporaryFile } from './vault-fs-guards'");
    expect(localVault).toContain("from './local-vault-runtime-note-writer'");
    expect(vaultRuntimeModules).not.toMatch(/function isMissing\b/);
    expect(vaultRuntimeModules).not.toMatch(/function isTemporaryFile\b/);
    expect(vaultRuntimeModules).not.toMatch(/function isTemporarySyncFile\b/);
    expect(storage).toContain('isTemporaryFile(entry.name)');
    expect(health).toContain('isMissing(error)');
  });

  it('type-guards ENOENT errors and temporary basenames', () => {
    expect(isMissing(null)).toBe(false);
    expect(isMissing({ code: 'ENOENT' })).toBe(true);
    expect(isMissing({ code: 'EACCES' })).toBe(false);
    expect(isTemporaryFile('.DS_Store')).toBe(true);
    expect(isTemporaryFile('note.md')).toBe(false);
    expect(isTemporaryFile('draft.tmp')).toBe(true);
    expect(isTemporaryFile('file~')).toBe(true);
  });
});
