/** A read-only collection candidate; discovering a note never adopts it. */
export interface KnowledgeNoteCollectionItem {
  sourceKind: 'LocalVault';
  bindingId: string;
  knowledgeSpaceId: string;
  relativePath: string;
  contentHash: string;
  documentId: string | null;
  title: string;
  updatedAt: number;
}
export interface ListKnowledgeNotesReq {
  query?: string;
  cursor?: string;
  limit?: number;
}
export interface ListKnowledgeNotesRes {
  items: KnowledgeNoteCollectionItem[];
  complete: boolean;
  cursor?: string;
}
export interface KnowledgeNoteCollectionSettings {
  version: 1;
  includedFolders: string[];
  excludedDirectoryNames: string[];
}
export interface EnsureStableDocumentIdentityReq {
  bindingId: string;
  relativePath: string;
  expectedContentHash: string;
}
