import type {
  ConfirmedLocalVaultWriteReq,
  ConfirmedLocalVaultWriteRes,
  EnsureStableDocumentIdentityReq,
  EnsureStableDocumentIdentityRes,
  KnowledgeDocumentId,
  KnowledgeNoteCollectionItem,
  KnowledgeNoteCollectionSettings,
  KnowledgeRepositoryContentState,
  ListKnowledgeNotesReq,
  ListKnowledgeNotesRes,
  LocalVaultBindingClientDTO,
  LocalVaultBindingSnapshotDTO,
  LocalVaultGitChanges,
  LocalVaultHealthDTO,
  LocalVaultNoteDTO,
  LocalVaultNoteSummaryDTO,
  LocalVaultNoteWriteReq,
  LocalVaultNoteWriteRes,
  LocalVaultWriteReceipt,
  OpenLocalVaultInObsidianReq,
  ReadLocalVaultNoteReq,
  ScanLocalVaultRes,
  SearchLocalVaultReq,
  SearchLocalVaultRes,
  SelectLocalVaultReq,
  UpdateKnowledgeNoteCollectionSettingsReq,
} from '@memoflow/repository-contracts';
import type { LocalVaultRuntimeError } from './local-vault-error';

export interface StoredBindingFile {
  schemaVersion: 2;
  binding: LocalVaultBindingClientDTO;
}

export interface VaultReadScope {
  binding: LocalVaultBindingClientDTO;
  root: string;
  generation: number;
  signal?: AbortSignal;
}

export interface CachedVaultNote {
  absolutePath: string;
  version: string;
  note: LocalVaultNoteDTO;
  bytes: number;
}

export interface VaultCatalog {
  scope: VaultReadScope;
  scan: ScanLocalVaultRes;
  byId: Map<string, LocalVaultNoteSummaryDTO[]>;
  incomplete: LocalVaultRuntimeError | null;
  skippedCount: number;
}

export interface WriteLedgerEntry {
  bindingId: string;
  requestId: string;
  operation: 'create' | 'update';
  proposalId?: string;
  proposalRevision?: number;
  knowledgeDocumentId: string;
  relativePath: string;
  /** sha256 of the exact bytes this request wrote. */
  contentHash: string;
  /** sha256 of the caller's Markdown, before the owner adds the identity marker. */
  requestContentHash: string;
  createdAt: number;
}

export interface WriteFailureEntry {
  bindingId: string;
  requestId: string;
  operation: 'create' | 'update';
  relativePath: string;
  code: string;
  createdAt: number;
}

export interface WriteLedger {
  schemaVersion: 3;
  entries: WriteLedgerEntry[];
  failures?: WriteFailureEntry[];
}

export interface CollectionSnapshot {
  id: string;
  bindingId: string;
  items: KnowledgeNoteCollectionItem[];
  complete: boolean;
  skippedCount: number;
}

export interface LocalVaultPlatform {
  selectDirectory(options: { suggestedPath?: string }): Promise<string | null>;
  openExternal(uri: string): Promise<void>;
}

export interface LocalVaultRuntimeOptions {
  bindingFilePath: string;
  writeLedgerFilePath: string;
  /** Per-binding collection settings; defaults to a sibling of the binding file. */
  noteCollectionSettingsFilePath?: string;
  /** Stable host-owned Desktop profile identity; never a cloud account id. */
  localProfileId: string;
  platform?: LocalVaultPlatform;
  /** Drop derived host state only when actually moving off an active binding. */
  beforeReleaseBinding?: (bindingId: string) => Promise<void>;
  now?: () => number;
}

export interface LocalVaultElectronPort {
  getBinding(): Promise<LocalVaultBindingSnapshotDTO | null>;
  selectVault(request?: SelectLocalVaultReq): Promise<LocalVaultBindingSnapshotDTO | null>;
  detachVault(): Promise<void>;
  /** Settings-only directory discovery. Does not read or return note contents. */
  listVaultFolders(): Promise<string[]>;
  scanVault(options?: { requireComplete?: boolean }): Promise<ScanLocalVaultRes>;
  getGitChanges(): Promise<LocalVaultGitChanges>;
  listRecentWrites(): Promise<LocalVaultWriteReceipt[]>;
  readNote(request: ReadLocalVaultNoteReq): Promise<LocalVaultNoteDTO>;
  findNoteById(documentId: KnowledgeDocumentId): Promise<{
    binding: LocalVaultBindingClientDTO;
    note: LocalVaultNoteDTO;
  } | null>;
  searchVault(
    request: SearchLocalVaultReq,
    options?: { signal?: AbortSignal },
  ): Promise<SearchLocalVaultRes>;
  openInObsidian(request: OpenLocalVaultInObsidianReq): Promise<void>;
  /** Read-only collection query; never writes to the Vault. */
  listKnowledgeNotes(request?: ListKnowledgeNotesReq): Promise<ListKnowledgeNotesRes>;
  getNoteCollectionSettings(): Promise<KnowledgeNoteCollectionSettings>;
  updateNoteCollectionSettings(
    request: UpdateKnowledgeNoteCollectionSettingsReq,
  ): Promise<KnowledgeNoteCollectionSettings>;
  resetNoteCollectionSettings(): Promise<KnowledgeNoteCollectionSettings>;
  /**
   * Reuse or create the stable `memoflow_id` marker with a metadata-only patch.
   * Conditional on the binding, path and the note bytes the caller observed.
   */
  ensureStableDocumentIdentity(
    request: EnsureStableDocumentIdentityReq,
  ): Promise<EnsureStableDocumentIdentityRes>;
  writeConfirmedNote(request: ConfirmedLocalVaultWriteReq): Promise<ConfirmedLocalVaultWriteRes>;
  /**
   * Direct agent write. Creates a missing note or replaces an existing one only
   * when the caller proved the exact pre-edit content hash. Idempotent by
   * `requestId`.
   */
  writeNote(request: LocalVaultNoteWriteReq): Promise<LocalVaultNoteWriteRes>;
  inspectSyncContent(): Promise<KnowledgeRepositoryContentState>;
  dispose(): Promise<void>;
}
