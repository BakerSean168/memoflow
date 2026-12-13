import { describe, expect, it, vi } from 'vitest';
import { DesktopKnowledgeSourceAdapter } from '../desktop-knowledge-source.adapter';

const BINDING_ID = 'LocalVaultBindingId_550e8400-e29b-41d4-a716-446655440010' as never;
const SPACE_ID = 'KnowledgeSpaceId_550e8400-e29b-41d4-a716-446655440011' as never;
const DOCUMENT_ID = 'kdoc_550e8400-e29b-41d4-a716-446655440521' as never;

const summary = {
  relativePath: 'Architecture/Runtime.md',
  knowledgeDocumentId: DOCUMENT_ID,
  title: 'Runtime architecture',
  excerpt: 'Capability resolution',
  contentHash: 'a'.repeat(64),
  aliases: [],
  tags: ['architecture'],
  outgoingLinks: ['ADR-035'],
  size: 100,
  updatedAt: 1_750_000_000_000 as never,
};

function createLocalVaultPort(
  active = true,
): ConstructorParameters<typeof DesktopKnowledgeSourceAdapter>[0] {
  return {
    commitBoundIndexWrite: vi.fn(async (_id, write) => write()),
    listRecentWrites: vi.fn(async () => []),
    getBinding: vi.fn(async () => {
      if (!active) return null;
      const bindingId = BINDING_ID;
      return {
        binding: {
          id: bindingId,
          knowledgeSpaceId: SPACE_ID,
          localProfileId: 'p_ai_source',
          rootPath: '/vault',
          displayName: 'Vault',
          boundAt: 1,
          detachedAt: null,
        },
        health: { bindingId, state: 'Available' as const, observedAt: 1, detail: null },
      };
    }),
    selectVault: vi.fn(),
    findNoteById: vi.fn(),
    dispose: vi.fn(),
    detachVault: vi.fn(),
    listVaultFolders: vi.fn(async () => []),
    scanVault: vi.fn(async () => ({
      binding: {
        id: BINDING_ID,
        knowledgeSpaceId: SPACE_ID,
        localProfileId: 'p_ai_source',
        rootPath: '/vault',
        displayName: 'Vault',
        boundAt: 1,
        detachedAt: null,
      },
      health: { bindingId: BINDING_ID, state: 'Available' as const, observedAt: 1, detail: null },
      notes: [summary],
      scannedAt: 1_750_000_000_000 as never,
    })),
    readNote: vi.fn(async () => ({
      ...summary,
      contentMarkdown: '# Runtime architecture\n\nCapability resolution is explicit.',
      frontmatter: { owner: 'platform' },
    })),
    searchVault: vi.fn(async () => ({
      query: 'capability',
      results: [{ note: summary, matches: [] }],
    })),
    openInObsidian: vi.fn(),
    writeConfirmedNote: vi.fn(),
    listKnowledgeNotes: vi.fn(),
    getNoteCollectionSettings: vi.fn(),
    updateNoteCollectionSettings: vi.fn(),
    resetNoteCollectionSettings: vi.fn(),
    ensureStableDocumentIdentity: vi.fn(),
    inspectSyncContent: vi.fn(async () => 'NonEmpty'),
  };
}

describe('DesktopKnowledgeSourceAdapter', () => {
  it('requires a complete manifest and never converts scan errors into an empty index', async () => {
    const vault = createLocalVaultPort();
    const source = new DesktopKnowledgeSourceAdapter(vault);
    const snapshot = await source.readIndexSnapshot('identity-1', 1);
    expect(snapshot.resources).toMatchObject([
      { repositoryId: BINDING_ID, knowledgeDocumentId: DOCUMENT_ID },
    ]);
    expect(snapshot.manifest).toEqual([
      { knowledgeSpaceId: SPACE_ID, knowledgeDocumentId: DOCUMENT_ID },
    ]);
    expect(vault.scanVault).toHaveBeenCalledExactlyOnceWith({ requireComplete: true });
    const commit = vi.fn(async () => {});
    await source.withIndexWrite(snapshot.repositoryId, commit, summary.relativePath);
    expect(vault.commitBoundIndexWrite).toHaveBeenCalledExactlyOnceWith(
      BINDING_ID,
      commit,
      summary.relativePath,
    );
    vi.mocked(vault.scanVault).mockRejectedValueOnce(new Error('scan incomplete'));
    await expect(source.readIndexSnapshot('identity-1', 1)).rejects.toThrow('scan incomplete');
    expect(vault.readNote).toHaveBeenCalledTimes(1);
  });
  it('hydrates relevant resources exclusively from the selected local Vault', async () => {
    const localVault = createLocalVaultPort();
    const adapter = new DesktopKnowledgeSourceAdapter(localVault);

    const resources = await adapter.listRelevantNotes('identity-1', 'capability', 5);

    expect(localVault.searchVault).toHaveBeenCalledWith({ query: 'capability', limit: 5 });
    expect(resources).toHaveLength(1);
    expect(resources[0]).toMatchObject({
      identityId: 'identity-1',
      repositoryId: BINDING_ID,
      knowledgeSpaceId: SPACE_ID,
      knowledgeDocumentId: DOCUMENT_ID,
      sourcePath: 'Architecture/Runtime.md',
      sourceContentHash: expect.any(String),
      title: 'Runtime architecture',
      content: '# Runtime architecture\n\nCapability resolution is explicit.',
    });
    expect(resources[0]?.metadata).toMatchObject({
      owner: 'platform',
      tags: ['architecture'],
      knowledgeDocumentId: DOCUMENT_ID,
      knowledgeSpaceId: SPACE_ID,
    });
  });

  it('does not derive a durable AI identity from an unmanaged path', async () => {
    const localVault = createLocalVaultPort();
    localVault.scanVault.mockResolvedValueOnce({
      ...(await localVault.scanVault()),
      notes: [{ ...summary, knowledgeDocumentId: null }],
    });
    const adapter = new DesktopKnowledgeSourceAdapter(localVault);

    await expect(adapter.listIndexableNotes('identity-1', 20)).resolves.toEqual([]);
  });

  it('does not hydrate a document from a different KnowledgeSpace', async () => {
    const localVault = createLocalVaultPort();
    const adapter = new DesktopKnowledgeSourceAdapter(localVault);

    await expect(
      adapter.getNoteById('identity-1', DOCUMENT_ID, 'KnowledgeSpaceId_other'),
    ).resolves.toBeNull();
    expect(localVault.scanVault).not.toHaveBeenCalled();
    expect(localVault.readNote).not.toHaveBeenCalled();
  });

  it('uses the stable lookup when reading a document by id', async () => {
    const vault = createLocalVaultPort();
    vi.mocked(vault.findNoteById).mockResolvedValue({
      binding: (await vault.getBinding())!.binding,
      note: await vault.readNote({ relativePath: summary.relativePath }),
    });
    const adapter = new DesktopKnowledgeSourceAdapter(vault);
    expect((await adapter.getNoteById('identity-1', DOCUMENT_ID))?.sourcePath).toBe(
      summary.relativePath,
    );
    expect(vault.findNoteById).toHaveBeenCalledWith(DOCUMENT_ID);
    expect(vault.scanVault).not.toHaveBeenCalled();
  });

  it('rejects hydration when the selected Vault changes during a read', async () => {
    const vault = createLocalVaultPort();
    const snapshot = (await vault.getBinding())!;
    const note = await vault.readNote({ relativePath: summary.relativePath });
    vi.mocked(vault.readNote).mockImplementationOnce(async () => {
      vi.mocked(vault.getBinding).mockResolvedValueOnce(null);
      return note;
    });
    expect(snapshot.binding.id).toBe(BINDING_ID);
    await expect(
      new DesktopKnowledgeSourceAdapter(vault).listRelevantNotes('identity-1', 'capability', 5),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('returns no knowledge and performs no scan when the profile has no Vault binding', async () => {
    const localVault = createLocalVaultPort(false);
    const adapter = new DesktopKnowledgeSourceAdapter(localVault);

    await expect(adapter.listIndexableNotes('identity-1', 20)).resolves.toEqual([]);
    expect(localVault.scanVault).not.toHaveBeenCalled();
    expect(localVault.readNote).not.toHaveBeenCalled();
  });
});
