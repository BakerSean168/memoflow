import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Residual 213: AI knowledge source port drops Resource dual-track method/type names
 * after database Resource CRUD retirement. Stable KnowledgeDocumentId and the
 * current source path are separate fields.
 */
describe('AI knowledge source note port surface', () => {
  const dir = __dirname;
  const sourcePort = readFileSync(resolve(dir, 'knowledge-source.port.ts'), 'utf8');
  const desktopAdapter = readFileSync(
    resolve(
      dir,
      '../../../../../../apps/desktop/src/main/modules/ai/desktop-knowledge-source.adapter.ts',
    ),
    'utf8',
  );

  it('port type and methods use note naming', () => {
    expect(sourcePort).toContain('export interface IKnowledgeSourcePort');
    expect(sourcePort).toContain('listRelevantNotes');
    expect(sourcePort).toContain('getNoteById');
    expect(sourcePort).toContain('KnowledgeSourceNote');
    expect(sourcePort).not.toContain('listRelevantResources');
    expect(sourcePort).not.toContain('listIndexableResources');
    expect(sourcePort).not.toContain('getResourceById');
    expect(sourcePort).not.toContain('KnowledgeSourceResource');
    expect(sourcePort).toContain('export interface KnowledgeSourceNote');
    expect(sourcePort).not.toContain('export interface KnowledgeSourceResource');
  });

  it('Desktop implements note methods only', () => {
    expect(desktopAdapter).toContain('listRelevantNotes');
    expect(desktopAdapter).toContain('getNoteById');
    expect(desktopAdapter).not.toContain('listRelevantResources');
    expect(desktopAdapter).not.toContain('getResourceById');
  });

  it('protocol stable document identity and source snapshot fields are explicit', () => {
    expect(sourcePort).toContain('knowledgeSpaceId: string');
    expect(sourcePort).toContain('knowledgeDocumentId: string | null');
    expect(sourcePort).toContain('sourcePath: string');
    expect(sourcePort).toContain('sourceContentHash: string');
    expect(sourcePort).not.toContain('resourceId: string');
    expect(sourcePort).not.toContain('resourcePath: string');
  });
});
