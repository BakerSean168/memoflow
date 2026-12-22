import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/** ADR-090/126: Desktop persisted refs retain stable identity; the former API AI host is retired. */
describe('stable knowledge-note persisted-ref boundary', () => {
  const dir = __dirname;
  const desktop = readFileSync(
    resolve(dir, 'desktop-knowledge-note-persistence.adapter.ts'),
    'utf8',
  );
  const apiComposition = resolve(dir, '../../../../../../apps/api/src/runtime/compose-ai.ts');
  const desktopSource = readFileSync(resolve(dir, 'desktop-knowledge-source.adapter.ts'), 'utf8');

  it('uses the stable KnowledgeDocumentId for Desktop direct persisted refs', () => {
    expect(desktop).toContain('id: note.knowledgeDocumentId');
    expect(desktop).toContain('Local Vault write did not return a stable KnowledgeDocumentId');
    expect(desktop).not.toContain("createHash('sha256').update(note.relativePath)");
    expect(desktop).toContain('writeNote');
    expect(desktop).toContain('LocalVaultNoteDTO');
    expect(desktop).not.toContain('createConfirmedKnowledgeNote');
  });

  it('does not compose the retired API note writer', () => {
    expect(
      existsSync(
        resolve(
          dir,
          '../../../../../../apps/api/src/modules/ai/repository-knowledge-note-persistence.adapter.ts',
        ),
      ),
    ).toBe(false);
    expect(existsSync(apiComposition)).toBe(false);
  });

  it('does not turn temporary source references into durable document identities', () => {
    expect(desktopSource).not.toContain('temporaryUnmanagedResourceIdForPath');
    expect(desktopSource).not.toContain('note.knowledgeDocumentId ??');
    expect(desktopSource).toContain('knowledgeDocumentId: note.knowledgeDocumentId');
    expect(desktopSource).toContain('sourceContentHash: note.contentHash');
    expect(desktopSource).toContain('note.contentHash !== source.contentHash');
    expect(desktopSource).toContain('async getNoteBySource(');
    expect(desktopSource).toContain('knowledgeSpaceId');
  });
});
