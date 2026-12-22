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
  it('returns only search summaries exclusively from the selected local Vault', async () => {
    const localVault = createLocalVaultPort();
    const adapter = new DesktopKnowledgeSourceAdapter(localVault);

    const [result] = await adapter.listRelevantNotes('identity-1', 'capability', 5);
    expect(localVault.searchVault).toHaveBeenCalledWith({ query: 'capability', limit: 5 });
    expect(localVault.readNote).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      knowledgeDocumentId: DOCUMENT_ID,
      excerpt: summary.excerpt,
      sourceContentHash: summary.contentHash,
    });
    expect(result).not.toHaveProperty('content');
  });

  it('reads unmanaged Markdown by exact source and rejects a changed snapshot', async () => {
    const vault = createLocalVaultPort();
    const note = { ...summary, knowledgeDocumentId: null };
    vi.mocked(vault.searchVault).mockResolvedValueOnce({
      query: 'capability',
      results: [{ note, matches: [] }],
    });
    vi.mocked(vault.readNote).mockResolvedValue({
      ...note,
      contentMarkdown: '# Body',
      frontmatter: {},
    });
    const adapter = new DesktopKnowledgeSourceAdapter(vault);
    const [hit] = await adapter.listRelevantNotes('owner', 'capability', 1);
    expect(hit!.knowledgeDocumentId).toBeNull();
    const source = {
      kind: 'local_vault' as const,
      bindingId: BINDING_ID,
      relativePath: hit!.sourcePath,
      contentHash: hit!.sourceContentHash,
    };
    await expect(adapter.getNoteBySource('owner', source)).resolves.toMatchObject({
      content: '# Body',
    });
    await expect(
      adapter.getNoteBySource('owner', { ...source, contentHash: 'b'.repeat(64) }),
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message: expect.stringContaining('changed since it was read'),
    });
  });

  it('refuses a source that belongs to a different Vault binding with both ids', async () => {
    const vault = createLocalVaultPort();
    const adapter = new DesktopKnowledgeSourceAdapter(vault);
    await expect(
      adapter.getNoteBySource('owner', {
        kind: 'local_vault',
        bindingId: 'LocalVaultBindingId_others',
        relativePath: summary.relativePath,
        contentHash: summary.contentHash,
      }),
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message: expect.stringContaining('LocalVaultBindingId_others'),
    });
    expect(vault.readNote).not.toHaveBeenCalled();
  });

  it('does not read a document from a different KnowledgeSpace', async () => {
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

  it('rejects results when the selected Vault changes during search', async () => {
    const vault = createLocalVaultPort();
    const snapshot = (await vault.getBinding())!;
    vi.mocked(vault.getBinding).mockResolvedValueOnce(snapshot).mockResolvedValueOnce(null);
    await expect(
      new DesktopKnowledgeSourceAdapter(vault).listRelevantNotes('identity-1', 'capability', 5),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('returns no knowledge and performs no scan when the profile has no Vault binding', async () => {
    const localVault = createLocalVaultPort(false);
    const adapter = new DesktopKnowledgeSourceAdapter(localVault);

    await expect(adapter.listRelevantNotes('owner', '', 5)).resolves.toEqual([]);
    expect(localVault.scanVault).not.toHaveBeenCalled();
    expect(localVault.readNote).not.toHaveBeenCalled();
  });

  it('locates the bound Vault root for the agent with its observed health', async () => {
    const localVault = createLocalVaultPort();
    const adapter = new DesktopKnowledgeSourceAdapter(localVault);

    await expect(adapter.describeVault('owner')).resolves.toEqual({
      bindingId: BINDING_ID,
      knowledgeSpaceId: SPACE_ID,
      displayName: 'Vault',
      rootPath: '/vault',
      health: 'Available',
      observedAt: 1,
    });
    expect(localVault.readNote).not.toHaveBeenCalled();
  });

  it('reports no location without a binding and keeps an unavailable path discoverable', async () => {
    await expect(
      new DesktopKnowledgeSourceAdapter(createLocalVaultPort(false)).describeVault('owner'),
    ).resolves.toBeNull();
    const vault = createLocalVaultPort();
    const snapshot = (await vault.getBinding())!;
    vi.mocked(vault.getBinding).mockResolvedValue({
      ...snapshot,
      health: { ...snapshot.health, state: 'Missing', detail: 'Vault folder is missing' },
    });
    await expect(
      new DesktopKnowledgeSourceAdapter(vault).describeVault('owner'),
    ).resolves.toMatchObject({
      rootPath: '/vault',
      health: 'Missing',
    });
  });
});
