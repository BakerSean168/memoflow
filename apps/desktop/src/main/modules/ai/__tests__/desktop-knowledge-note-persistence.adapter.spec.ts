import { describe, expect, it, vi } from 'vitest';
import type { LocalVaultElectronPort } from '@memoflow/repository/electron';
import { DesktopKnowledgeNotePersistenceAdapter } from '../desktop-knowledge-note-persistence.adapter';

const BINDING_ID = 'LocalVaultBindingId_550e8400-e29b-41d4-a716-446655440000';
const DOCUMENT_ID = 'kdoc_550e8400-e29b-41d4-a716-446655440520';
const PERSISTED_HASH = 'a'.repeat(64);

function createLocalVaultPort(): LocalVaultElectronPort {
  return {
    getBinding: vi.fn(async () => ({
      binding: {
        id: BINDING_ID as never,
        knowledgeSpaceId: 'KnowledgeSpaceId_550e8400-e29b-41d4-a716-446655440001' as never,
        localProfileId: 'identity-1',
        rootPath: '/tmp/Vault',
        displayName: 'Vault',
        boundAt: 1,
        detachedAt: null,
      },
      health: { bindingId: BINDING_ID as never, state: 'Available', observedAt: 1, detail: null },
    })),
    selectVault: vi.fn(),
    detachVault: vi.fn(),
    listVaultFolders: vi.fn(async () => []),
    scanVault: vi.fn(),
    getGitChanges: vi.fn(),
    listRecentWrites: vi.fn(),
    readNote: vi.fn(),
    findNoteById: vi.fn(),
    dispose: vi.fn(),
    searchVault: vi.fn(),
    openInObsidian: vi.fn(),
    writeNote: vi.fn(async () => ({
      bindingId: BINDING_ID,
      created: true,
      note: {
        relativePath: 'Research/Approved.md',
        knowledgeDocumentId: DOCUMENT_ID as never,
        title: 'Approved',
        excerpt: 'Reviewed body',
        contentHash: PERSISTED_HASH,
        aliases: [],
        tags: ['agent'],
        outgoingLinks: ['Source'],
        size: 31,
        updatedAt: 1_750_000_000_000 as never,
        contentMarkdown: '# Approved\n\nReviewed body',
        frontmatter: { status: 'reviewed' },
      },
    })),
    writeConfirmedNote: vi.fn(async () => ({
      bindingId: BINDING_ID,
      created: true,
      note: {
        relativePath: 'Research/Approved.md',
        knowledgeDocumentId: DOCUMENT_ID as never,
        title: 'Approved',
        excerpt: 'Reviewed body',
        contentHash: PERSISTED_HASH,
        aliases: [],
        tags: ['agent'],
        outgoingLinks: ['Source'],
        size: 31,
        updatedAt: 1_750_000_000_000 as never,
        contentMarkdown: '# Approved\n\nReviewed body',
        frontmatter: { status: 'reviewed' },
      },
    })),
    listKnowledgeNotes: vi.fn(),
    getNoteCollectionSettings: vi.fn(),
    updateNoteCollectionSettings: vi.fn(),
    resetNoteCollectionSettings: vi.fn(),
    ensureStableDocumentIdentity: vi.fn(),
    inspectSyncContent: vi.fn(async () => 'NonEmpty'),
  };
}

const context = {
  identityId: 'identity-1',
  requestId: 'tool-request',
  traceId: 'trace-1',
  startedAt: 1,
  source: 'ipc' as const,
};

describe('DesktopKnowledgeNotePersistenceAdapter', () => {
  it('creates a confirmed note through the owner and returns the persisted receipt', async () => {
    const localVault = createLocalVaultPort();
    const adapter = new DesktopKnowledgeNotePersistenceAdapter(localVault);

    const result = await adapter.createKnowledgeNote({
      identityId: 'identity-1',
      context,
      path: 'Research/Unconfirmed.md',
      fileName: 'Unconfirmed.md',
      content: '# Unconfirmed',
      knowledgeDocumentId: DOCUMENT_ID as never,
      proposalId: 'proposal-1',
      proposalRevision: 3,
      requestId: 'request-1',
    });

    expect(localVault.writeConfirmedNote).toHaveBeenCalledWith({
      expectedBindingId: BINDING_ID,
      relativePath: 'Research/Unconfirmed.md',
      knowledgeDocumentId: DOCUMENT_ID,
      contentMarkdown: '# Unconfirmed',
      proposalId: 'proposal-1',
      proposalRevision: 3,
      requestId: 'request-1',
    });
    expect(localVault.writeNote).not.toHaveBeenCalled();
    expect(result.receipt).toEqual({
      bindingId: BINDING_ID,
      documentId: DOCUMENT_ID,
      relativePath: 'Research/Approved.md',
      contentHash: PERSISTED_HASH,
      created: true,
    });
  });

  it('maps the Vault note to the AI resource contract', async () => {
    const localVault = createLocalVaultPort();
    const adapter = new DesktopKnowledgeNotePersistenceAdapter(localVault);

    const result = await adapter.createKnowledgeNote({
      identityId: 'identity-1',
      context,
      path: 'Research/Approved.md',
      fileName: 'Approved.md',
      content: '# Approved\n\nReviewed body',
      knowledgeDocumentId: DOCUMENT_ID,
      source: { kind: 'local_vault' },
      proposalId: 'proposal-1',
      proposalRevision: 4,
      requestId: 'request-1',
    });

    expect(localVault.writeConfirmedNote).toHaveBeenCalledWith({
      expectedBindingId: BINDING_ID,
      relativePath: 'Research/Approved.md',
      knowledgeDocumentId: DOCUMENT_ID,
      contentMarkdown: '# Approved\n\nReviewed body',
      proposalId: 'proposal-1',
      proposalRevision: 4,
      requestId: 'request-1',
    });
    expect(result.note).toMatchObject({
      id: DOCUMENT_ID,
      name: 'Approved.md',
      path: 'Research/Approved.md',
      content: '# Approved\n\nReviewed body',
      mimeType: 'text/markdown',
      repositoryScopeId: 'local-vault-identity-1',
    });
  });

  it('forwards the complete read reference for direct updates and passes the owner hash through', async () => {
    const localVault = createLocalVaultPort();
    const adapter = new DesktopKnowledgeNotePersistenceAdapter(localVault);

    const result = await adapter.writeKnowledgeNote({
      operation: 'update',
      identityId: 'identity-1',
      context,
      source: {
        kind: 'local_vault',
        bindingId: BINDING_ID,
        relativePath: 'Research/Approved.md',
        contentHash: 'b'.repeat(64),
      },
      documentId: DOCUMENT_ID as never,
      contentMarkdown: '# Approved\n\nNew body',
      requestId: 'direct-1',
    });

    expect(localVault.writeNote).toHaveBeenCalledWith({
      operation: 'update',
      expectedBindingId: BINDING_ID,
      relativePath: 'Research/Approved.md',
      contentMarkdown: '# Approved\n\nNew body',
      requestId: 'direct-1',
      expectedContentHash: 'b'.repeat(64),
      expectedDocumentId: DOCUMENT_ID,
    });
    expect(result.receipt.contentHash).toBe(PERSISTED_HASH);
  });

  it('rejects a Web repository source on the Desktop persistence host', async () => {
    const localVault = createLocalVaultPort();
    const adapter = new DesktopKnowledgeNotePersistenceAdapter(localVault);

    await expect(
      adapter.createKnowledgeNote({
        identityId: 'identity-1',
        context,
        path: 'Research/Approved.md',
        fileName: 'Approved.md',
        content: '# Approved',
        knowledgeDocumentId: DOCUMENT_ID,
        source: { kind: 'repository', connectionId: 'binding-1' },
        proposalId: 'proposal-1',
        proposalRevision: 1,
        requestId: 'request-1',
      }),
    ).rejects.toThrow(/requires a local Vault source/i);
    expect(localVault.writeConfirmedNote).not.toHaveBeenCalled();
  });
});
