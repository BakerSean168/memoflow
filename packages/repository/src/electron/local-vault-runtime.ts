import type { LocalVaultGitChanges } from '@memoflow/repository-contracts';
import { readVaultGitChanges } from './local-vault-git';
import type { LocalVaultWriteReceipt } from '@memoflow/repository-contracts';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { serialize } from 'node:v8';
import matter from 'gray-matter';
import type { KnowledgeDocumentId } from '@memoflow/repository-contracts';
import {
  KnowledgeDocumentIdSchema,
  LocalVaultBindingClientDTOSchema,
} from '@memoflow/repository-contracts';
import type {
  ConfirmedLocalVaultWriteReq,
  ConfirmedLocalVaultWriteRes,
  EnsureStableDocumentIdentityReq,
  EnsureStableDocumentIdentityRes,
  KnowledgeNoteCollectionItem,
  KnowledgeNoteCollectionSettings,
  KnowledgeRepositoryContentState,
  ListKnowledgeNotesReq,
  ListKnowledgeNotesRes,
  LocalVaultBindingClientDTO,
  LocalVaultBindingSnapshotDTO,
  LocalVaultHealthDTO,
  LocalVaultNoteDTO,
  LocalVaultNoteSummaryDTO,
  LocalVaultNoteWriteReq,
  LocalVaultNoteWriteRes,
  OpenLocalVaultInObsidianReq,
  ReadLocalVaultNoteReq,
  ScanLocalVaultRes,
  SearchLocalVaultReq,
  SearchLocalVaultRes,
  SelectLocalVaultReq,
  UpdateKnowledgeNoteCollectionSettingsReq,
} from '@memoflow/repository-contracts';
// Residual 957: isMissing/isTemporaryFile duals retired — sole vault-fs-guards.
import { isMissing, isTemporaryFile } from './vault-fs-guards';
import {
  DEFAULT_EXCLUDED_DIRECTORY_NAMES,
  KnowledgeNoteCollectionPolicyError,
  ROOT_INCLUDED_FOLDER,
  assertPathInsideVault,
  isExcludedDirectoryName,
  isKnowledgeNoteFileName,
  isRelativePathExcluded,
  isRelativePathIncluded,
  normalizeReadableVaultNoteRelativePath,
  normalizeVaultNoteRelativePath,
  shouldDescendIntoFolder,
} from './knowledge-note-collection-policy';
import { LocalVaultNoteCollectionSettingsStore } from './local-vault-note-collection-settings';

const MAX_NOTE_BYTES = 2 * 1024 * 1024;
const MAX_WRITE_BYTES = 1024 * 1024;
const MAX_SCAN_ENTRIES = 100_000;
const MAX_SEARCH_RESULTS = 200;
const DEFAULT_COLLECTION_PAGE_SIZE = 200;
const MAX_COLLECTION_PAGE_SIZE = 500;
// Budget serialized payloads at 2x their size to allow for JS string/object overhead.
const MAX_CACHED_NOTE_BYTES = 128 * 1024 * 1024;
const NOTE_READ_CONCURRENCY = 8;
// Bounded retries for the metadata-only identity patch: each retry rebuilds the
// patch from the bytes an editor saved, so the editor's body is never replaced.
const MAX_IDENTITY_WRITE_ATTEMPTS = 3;
const SYNC_IGNORED_DIRECTORIES = new Set([...DEFAULT_EXCLUDED_DIRECTORY_NAMES, '.memory-flow']);

function normalizeSearchValue(value: string): string {
  return value.normalize('NFKC').toLowerCase();
}

function tokenizeSearchQuery(query: string): string[] {
  return [...new Set(query.normalize('NFKC').trim().split(/\s+/u).filter(Boolean))].slice(0, 8);
}

const searchSegments = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function displayedSearchMatch(line: string, start: number, length: number) {
  let originalStart = start;
  let originalEnd = start + length;
  if (line.normalize('NFKC') !== line || line.toLowerCase().length !== line.length) {
    let offset = 0;
    let foundStart = false;
    for (const { segment, index } of searchSegments.segment(line)) {
      const next = offset + normalizeSearchValue(segment).length;
      if (!foundStart && next > start) {
        originalStart = index;
        foundStart = true;
      }
      if (next >= start + length) {
        originalEnd = index + segment.length;
        break;
      }
      offset = next;
    }
  }
  const excerptStart = Math.max(0, originalStart - 120);
  const lineContent = line.slice(excerptStart, excerptStart + 500);
  return {
    lineContent,
    startIndex: originalStart - excerptStart,
    endIndex: Math.min(originalEnd - excerptStart, lineContent.length),
  };
}

interface StoredBindingFile {
  schemaVersion: 2;
  binding: LocalVaultBindingClientDTO;
}

interface VaultReadScope {
  binding: LocalVaultBindingClientDTO;
  root: string;
  generation: number;
  signal?: AbortSignal;
}

interface CachedVaultNote {
  absolutePath: string;
  version: string;
  note: LocalVaultNoteDTO;
  bytes: number;
}

interface VaultCatalog {
  scope: VaultReadScope;
  scan: ScanLocalVaultRes;
  byId: Map<string, LocalVaultNoteSummaryDTO[]>;
  incomplete: LocalVaultRuntimeError | null;
  skippedCount: number;
}

interface WriteLedgerEntry {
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

interface WriteFailureEntry {
  bindingId: string;
  requestId: string;
  operation: 'create' | 'update';
  relativePath: string;
  code: string;
  createdAt: number;
}

interface WriteLedger {
  schemaVersion: 3;
  entries: WriteLedgerEntry[];
  failures?: WriteFailureEntry[];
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

export class LocalVaultRuntimeError extends Error {
  constructor(
    readonly code: 'NOT_FOUND' | 'VALIDATION_ERROR' | 'CONFLICT' | 'FORBIDDEN' | 'INTERNAL_ERROR',
    message: string,
  ) {
    super(message);
    this.name = 'LocalVaultRuntimeError';
  }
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

/**
 * Default external-URI opener. Used only when no capability port is injected;
 * the desktop composition root injects a registry-backed `ExternalEditorPort`
 * so consumers never reach this Electron `shell` call directly.
 */
async function defaultOpenExternal(uri: string): Promise<void> {
  const { shell } = await import('electron');
  await shell.openExternal(uri);
}

/**
 * Builds the Electron-backed Local Vault platform.
 *
 * `selectDirectory` always uses Electron's native directory dialog (vault
 * selection is host-specific and not part of the external-editor capability).
 * `openExternal` defaults to Electron's `shell.openExternal` but can be
 * overridden — the desktop composition root injects the registry-owned
 * `ExternalEditorPort.openExternal` here, so `openInObsidian` routes through the
 * single capability registry instead of constructing a second Electron shell
 * provider.
 */
export function createElectronLocalVaultPlatform(
  override?: Partial<Pick<LocalVaultPlatform, 'openExternal'>>,
): LocalVaultPlatform {
  return {
    async selectDirectory({ suggestedPath }) {
      const { dialog } = await import('electron');
      const result = await dialog.showOpenDialog({
        title: 'Select Obsidian vault',
        defaultPath: suggestedPath,
        properties: ['openDirectory', 'createDirectory'],
      });
      return result.canceled ? null : (result.filePaths[0] ?? null);
    },
    async openExternal(uri) {
      await (override?.openExternal ?? defaultOpenExternal)(uri);
    },
  };
}

function toPortablePath(value: string): string {
  return value.split(path.sep).join('/');
}

function rethrowPolicyError(error: unknown): never {
  if (error instanceof KnowledgeNoteCollectionPolicyError) {
    throw new LocalVaultRuntimeError(error.code, error.message);
  }
  throw error;
}

function normalizeRelativeMarkdownPath(relativePath: string): string {
  try {
    return normalizeVaultNoteRelativePath(relativePath);
  } catch (error) {
    rethrowPolicyError(error);
  }
}

/** Read-only variant: accepts filenames that are legal on the host filesystem. */
function normalizeReadableMarkdownPath(relativePath: string): string {
  try {
    return normalizeReadableVaultNoteRelativePath(relativePath);
  } catch (error) {
    rethrowPolicyError(error);
  }
}

function assertContained(root: string, candidate: string): void {
  try {
    assertPathInsideVault(root, candidate);
  } catch (error) {
    rethrowPolicyError(error);
  }
}

/**
 * A leading `---` block that closes on its own line, empty blocks included. The
 * newline before the closing fence is captured so the block never keeps it.
 */
const FRONTMATTER_BLOCK = /^(\uFEFF?)---(\r?\n)(?:([\s\S]*?)(\r?\n))?^---(?=\r?\n|$)/m;

interface ParsedMarkdown {
  /** `gray-matter`'s raw data value; a frontmatter block is only a mapping when this is one. */
  data: unknown;
  body: string;
}

interface VaultMarkdown {
  frontmatter: Record<string, unknown>;
  body: string;
}

function isPlainFrontmatter(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

/**
 * Explicit options bypass gray-matter's unbounded process-global text cache.
 * Returns null when the block is not YAML at all.
 */
function parseMarkdown(markdown: string): ParsedMarkdown | null {
  try {
    const parsed = matter(markdown, {});
    return { data: parsed.data, body: parsed.content };
  } catch {
    return null;
  }
}

function matchLeadingFrontmatter(raw: string): RegExpExecArray | null {
  const match = FRONTMATTER_BLOCK.exec(raw);
  return match?.index === 0 ? match : null;
}

/**
 * The leading block an owner may extend: a `---` fence that really closes and
 * whose own bytes parse as a YAML mapping. A horizontal rule, a scalar block or
 * invalid YAML is not frontmatter, so a key must never be added to it.
 */
function readLeadingFrontmatter(raw: string): ParsedMarkdown | null {
  if (!matchLeadingFrontmatter(raw)) return null;
  const parsed = parseMarkdown(raw);
  return parsed && isPlainFrontmatter(parsed.data) ? parsed : null;
}

/**
 * Read-side parse. A malformed YAML block must not hide a note or break a Vault
 * scan, so it degrades to an empty frontmatter with the raw bytes as body — the
 * same projection the cloud engine materializes for the same file.
 */
function parseVaultMarkdown(raw: string): VaultMarkdown {
  const parsed = parseMarkdown(raw);
  if (!parsed) return { frontmatter: {}, body: raw };
  return {
    frontmatter: isPlainFrontmatter(parsed.data) ? parsed.data : {},
    body: parsed.body,
  };
}

/**
 * Write-side parse. Only a closed leading YAML mapping is frontmatter: a
 * leading `---` that is really a horizontal rule stays body text, so a write can
 * never swallow the document into a block that was never closed. Invalid YAML is
 * the caller's input error, not a best-effort parse.
 */
function parseWritableMarkdown(markdown: string): VaultMarkdown {
  const parsed = parseMarkdown(markdown);
  if (!parsed) {
    throw new LocalVaultRuntimeError(
      'VALIDATION_ERROR',
      'Vault note frontmatter is not valid YAML',
    );
  }
  if (!matchLeadingFrontmatter(markdown)) {
    // The opening fence is a horizontal rule: the whole document is body.
    return {
      frontmatter: {},
      body: markdown.startsWith('\uFEFF') ? markdown.slice(1) : markdown,
    };
  }
  if (!isPlainFrontmatter(parsed.data)) {
    throw new LocalVaultRuntimeError(
      'VALIDATION_ERROR',
      'Vault note frontmatter must be a YAML mapping',
    );
  }
  return { frontmatter: parsed.data, body: parsed.body };
}

interface IdentityPatch {
  patched: string;
  /** The body the patched document must parse back to. */
  body: string;
}

function buildIdentityPatch(raw: string, documentId: string): IdentityPatch {
  const bom = raw.startsWith('\uFEFF') ? '\uFEFF' : '';
  const content = bom ? raw.slice(1) : raw;
  const newline = content.startsWith('---\r\n') ? '\r\n' : '\n';
  const leading = readLeadingFrontmatter(raw);
  if (leading) {
    const at = (bom ? 1 : 0) + 3 + newline.length;
    return {
      patched: `${raw.slice(0, at)}memoflow_id: ${documentId}${newline}${raw.slice(at)}`,
      body: leading.body,
    };
  }
  return {
    patched: `${bom}---${newline}memoflow_id: ${documentId}${newline}---${newline}${newline}${content}`,
    // The new block ends with one blank line, which the parser consumes.
    body: `\n${content}`,
  };
}

/**
 * Add `memoflow_id` to frontmatter without re-serializing anything else.
 *
 * An existing block is extended only when it is a legal, closed YAML mapping;
 * otherwise a complete block is prepended. Either way only one line is inserted:
 * body, existing keys, line endings and BOM survive, and the marker can never
 * open a frontmatter block that the body would be swallowed into.
 */
export function insertIdentityMarker(raw: string, documentId: string): string {
  return buildIdentityPatch(raw, documentId).patched;
}

/**
 * Reject a generated patch that would corrupt the note. Parsing the exact bytes
 * before the replace keeps a failed verification from ever reaching disk.
 */
function assertIdentityPatch(patch: IdentityPatch, documentId: string): void {
  const parsed = parseMarkdown(patch.patched);
  const marker = parsed && isPlainFrontmatter(parsed.data) ? parsed.data['memoflow_id'] : undefined;
  if (!parsed || marker !== documentId || parsed.body !== patch.body) {
    throw new LocalVaultRuntimeError(
      'VALIDATION_ERROR',
      'Vault note frontmatter cannot carry the identity marker',
    );
  }
}

/**
 * Exact inverse of `insertIdentityMarker` for the marker line it added.
 * Used only to recognise a concurrent identity write; returns null when the
 * note does not carry the shape this runtime writes.
 */
export function removeIdentityMarker(raw: string): string | null {
  const match = matchLeadingFrontmatter(raw);
  if (!match) return null;
  const [whole, bom, newline, block] = match;
  const lines = (block ?? '').split(newline);
  const markerIndex = lines.findIndex((line) => /^memoflow_id:/.test(line));
  if (markerIndex < 0) return null;
  const rest = [...lines.slice(0, markerIndex), ...lines.slice(markerIndex + 1)];
  const after = raw.slice(whole.length);
  if (rest.every((line) => !line.trim())) {
    // The whole block was ours (no other frontmatter keys): drop it and its blank line.
    const drop = after.startsWith(`${newline}${newline}`) ? newline.length * 2 : newline.length;
    return `${bom}${after.slice(drop)}`;
  }
  return `${bom}---${newline}${rest.join(newline)}${newline}---${after}`;
}

function readNoteIdentityMarker(raw: string): LocalVaultNoteDTO['knowledgeDocumentId'] {
  return readStableKnowledgeDocumentId(parseVaultMarkdown(raw).frontmatter);
}

function isPermissionError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'EACCES' || code === 'EPERM' || code === 'EROFS';
}

function extractOutgoingLinks(markdown: string): string[] {
  const links = new Set<string>();
  const withoutCode = markdown.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
  for (const match of withoutCode.matchAll(/\[\[([^\]]+)\]\]/g)) {
    const target = match[1]?.split('|', 1)[0]?.split('#', 1)[0]?.trim();
    if (target) links.add(target);
  }
  return [...links];
}

function extractTitle(
  relativePath: string,
  markdownBody: string,
  frontmatter: Record<string, unknown>,
) {
  if (typeof frontmatter['title'] === 'string' && frontmatter['title'].trim()) {
    return frontmatter['title'].trim();
  }
  const heading = markdownBody.match(/^#\s+(.+)$/m)?.[1]?.trim();
  return heading || path.basename(relativePath, path.extname(relativePath));
}

function hashContent(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

interface CollectionSnapshot {
  id: string;
  bindingId: string;
  items: KnowledgeNoteCollectionItem[];
  complete: boolean;
  skippedCount: number;
}

function encodeCollectionCursor(snapshotId: string, offset: number): string {
  return Buffer.from(JSON.stringify({ s: snapshotId, o: offset }), 'utf8').toString('base64url');
}

function decodeCollectionCursor(cursor: string): { snapshotId: string; offset: number } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      s?: unknown;
      o?: unknown;
    };
    if (
      typeof parsed.s === 'string' &&
      parsed.s &&
      Number.isInteger(parsed.o) &&
      (parsed.o as number) >= 0
    )
      return { snapshotId: parsed.s, offset: parsed.o as number };
  } catch {
    // Fall through to the single rejection below.
  }
  throw new LocalVaultRuntimeError('VALIDATION_ERROR', 'Collection cursor is invalid');
}

function readStableKnowledgeDocumentId(
  frontmatter: Record<string, unknown>,
): LocalVaultNoteDTO['knowledgeDocumentId'] {
  const marker = frontmatter['memoflow_id'];
  if (marker === undefined || marker === null) return null;

  const parsed = KnowledgeDocumentIdSchema.safeParse(marker);
  if (!parsed.success) {
    throw new LocalVaultRuntimeError(
      'CONFLICT',
      'Vault note contains an invalid memoflow_id marker',
    );
  }
  return parsed.data;
}

/**
 * Remove the owner-managed identity key before the owner re-applies the
 * authoritative value. A caller can never smuggle `memoflow_id` through the
 * body; the runtime rejects any value that disagrees with the target first.
 */
function withoutIdentityMarker(frontmatter: Record<string, unknown>): Record<string, unknown> {
  const { memoflow_id: _managedIdentity, ...rest } = frontmatter;
  return rest;
}

function assertWritableContent(contentMarkdown: string): void {
  const contentBytes = Buffer.byteLength(contentMarkdown, 'utf8');
  if (contentBytes === 0 || contentBytes > MAX_WRITE_BYTES) {
    throw new LocalVaultRuntimeError('VALIDATION_ERROR', 'Vault note content size is invalid');
  }
}

function extractTags(frontmatter: Record<string, unknown>): string[] {
  const value = frontmatter['tags'];
  const tags = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
  return [
    ...new Set(
      tags
        .filter((item): item is string => typeof item === 'string')
        .map((tag) => tag.trim())
        .filter(Boolean),
    ),
  ];
}

function buildExcerpt(markdownBody: string): string {
  return markdownBody
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, '$2$1')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

async function writeJsonAtomically(filePath: string, value: unknown): Promise<void> {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  await fs.promises.writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  await fs.promises.rename(temporaryPath, filePath);
}

export class LocalVaultRuntime implements LocalVaultElectronPort {
  private readonly platform: LocalVaultPlatform;
  private readonly now: () => number;
  private readonly noteCollectionSettings: LocalVaultNoteCollectionSettingsStore;
  private generation = 0;
  private disposed = false;
  private mutationTail: Promise<void> = Promise.resolve();
  private readonly noteCache = new Map<string, CachedVaultNote>();
  private cachedNoteBytes = 0;
  private catalogFlight: { generation: number; promise: Promise<VaultCatalog | null> } | null =
    null;
  private collectionSnapshot: CollectionSnapshot | null = null;

  constructor(private readonly options: LocalVaultRuntimeOptions) {
    this.platform = options.platform ?? createElectronLocalVaultPlatform();
    this.now = options.now ?? Date.now;
    this.noteCollectionSettings = new LocalVaultNoteCollectionSettingsStore(
      options.noteCollectionSettingsFilePath ??
        path.join(path.dirname(options.bindingFilePath), 'local-vault-note-collection.json'),
    );
  }

  async getBinding(): Promise<LocalVaultBindingSnapshotDTO | null> {
    await this.mutationTail;
    const generation = this.generation;
    this.assertGeneration(generation);
    const stored = await this.loadBinding();
    this.assertGeneration(generation);
    if (!stored || stored.binding.detachedAt !== null) return null;
    const health = await this.observeHealth(stored.binding);
    this.assertGeneration(generation);
    return {
      binding: stored.binding,
      health,
    };
  }

  async selectVault(
    request: SelectLocalVaultReq = {},
  ): Promise<LocalVaultBindingSnapshotDTO | null> {
    this.assertGeneration(this.generation);
    const selectedPath = await this.platform.selectDirectory({
      suggestedPath: request.suggestedPath,
    });
    if (!selectedPath) return this.getBinding();

    const canonicalRoot = await fs.promises.realpath(selectedPath);
    const stat = await fs.promises.stat(canonicalRoot);
    if (!stat.isDirectory()) {
      throw new LocalVaultRuntimeError('VALIDATION_ERROR', 'Selected Vault must be a directory');
    }

    return this.runMutation(() => this.bindDirectory(canonicalRoot));
  }

  private async bindDirectory(canonicalRoot: string): Promise<LocalVaultBindingSnapshotDTO> {
    const existing = await this.loadBinding();
    if (
      existing?.binding.detachedAt === null &&
      existing.binding.rootPath === canonicalRoot &&
      existing.binding.localProfileId === this.options.localProfileId
    ) {
      return {
        binding: existing.binding,
        health: await this.observeHealth(existing.binding),
      };
    }

    const timestamp = this.now();
    const binding: LocalVaultBindingClientDTO = {
      id: `LocalVaultBindingId_${randomUUID()}` as LocalVaultBindingClientDTO['id'],
      knowledgeSpaceId:
        existing?.binding.knowledgeSpaceId ??
        (`KnowledgeSpaceId_${randomUUID()}` as LocalVaultBindingClientDTO['knowledgeSpaceId']),
      localProfileId: this.options.localProfileId,
      rootPath: canonicalRoot,
      displayName: path.basename(canonicalRoot),
      boundAt: timestamp,
      detachedAt: null,
    };
    if (existing?.binding.detachedAt === null)
      await this.options.beforeReleaseBinding?.(existing.binding.id);
    await this.saveBinding(binding);
    return {
      binding,
      health: {
        bindingId: binding.id,
        state: 'Available',
        observedAt: timestamp,
        detail: null,
      },
    };
  }

  async detachVault(): Promise<void> {
    await this.runMutation(async () => {
      const stored = await this.loadBinding();
      if (!stored || stored.binding.detachedAt !== null) return;
      await this.options.beforeReleaseBinding?.(stored.binding.id);
      await this.saveBinding({
        ...stored.binding,
        detachedAt: this.now(),
      });
    });
  }

  async listRecentWrites(): Promise<LocalVaultWriteReceipt[]> {
    const ledger = await this.loadLedger();
    if (!ledger.entries.length) return [];
    const catalog = await this.getCatalog();
    if (!catalog) return [];
    this.assertScope(catalog.scope);
    const seen = new Set<string>();
    return [...ledger.entries]
      .reverse()
      .flatMap((entry) => {
        if (entry.bindingId && entry.bindingId !== catalog.scope.binding.id) return [];
        if (seen.has(entry.knowledgeDocumentId)) return [];
        const matches = catalog.byId.get(entry.knowledgeDocumentId);
        if (matches?.length !== 1) return [];
        const note = matches[0]!;
        seen.add(entry.knowledgeDocumentId);
        return [
          {
            documentId: note.knowledgeDocumentId!,
            title: note.title,
            relativePath: note.relativePath,
            createdAt: entry.createdAt,
          },
        ];
      })
      .slice(0, 20);
  }

  async getGitChanges(): Promise<LocalVaultGitChanges> {
    const scope = await this.captureScope();
    const settings = await this.noteCollectionSettings.read(scope.binding.id);
    const observation = await readVaultGitChanges(scope.root, settings.includedFolders);
    this.assertScope(scope);
    return { bindingId: scope.binding.id, ...observation, observedAt: this.now() };
  }

  async listVaultFolders(): Promise<string[]> {
    const scope = await this.captureScope();
    const folders = new Set<string>([ROOT_INCLUDED_FOLDER]);
    await this.walkNotes(scope, () => {}, { folders, pruneCache: false });
    return [...folders].sort();
  }

  async scanVault(options?: { requireComplete?: boolean }): Promise<ScanLocalVaultRes> {
    const catalog = await this.getCatalog();
    if (!catalog) throw new LocalVaultRuntimeError('NOT_FOUND', 'No local Vault is selected');
    this.assertScope(catalog.scope);
    if (options?.requireComplete && catalog.incomplete) throw catalog.incomplete;
    return structuredClone(catalog.scan);
  }

  /**
   * Read-only collection view over the catalog under the current settings.
   * Never writes to the Vault; filtering happens before pagination.
   */
  async listKnowledgeNotes(request: ListKnowledgeNotesReq = {}): Promise<ListKnowledgeNotesRes> {
    const limit = Math.min(
      Math.max(request.limit ?? DEFAULT_COLLECTION_PAGE_SIZE, 1),
      MAX_COLLECTION_PAGE_SIZE,
    );
    // A cursor pages through the immutable snapshot its first page built:
    // one Vault scan per load, and external edits between pages can neither
    // duplicate nor drop rows. A fresh load (no cursor) rescans and
    // replaces the snapshot; settings edits and rebinding drop it.
    let snapshot: CollectionSnapshot;
    let offset = 0;
    if (request.cursor) {
      const decoded = decodeCollectionCursor(request.cursor);
      if (!this.collectionSnapshot || this.collectionSnapshot.id !== decoded.snapshotId)
        throw new LocalVaultRuntimeError('VALIDATION_ERROR', 'Collection cursor is invalid');
      snapshot = this.collectionSnapshot;
      offset = decoded.offset;
    } else {
      const catalog = await this.getCatalog();
      if (!catalog) throw new LocalVaultRuntimeError('NOT_FOUND', 'No local Vault is selected');
      this.assertScope(catalog.scope);
      const query = normalizeSearchValue(request.query?.trim() ?? '');
      const items = catalog.scan.notes
        .filter((note) => !request.stableOnly || note.knowledgeDocumentId !== null)
        .filter(
          (note) =>
            !query ||
            [note.title, note.relativePath, ...note.aliases].some((value) =>
              normalizeSearchValue(value).includes(query),
            ),
        )
        .map<KnowledgeNoteCollectionItem>((note) => ({
          sourceKind: 'LocalVault',
          bindingId: catalog.scope.binding.id,
          knowledgeSpaceId: catalog.scope.binding.knowledgeSpaceId,
          relativePath: note.relativePath,
          contentHash: note.contentHash,
          documentId: note.knowledgeDocumentId,
          title: note.title,
          updatedAt: Number(note.updatedAt),
        }))
        .sort(
          (left, right) =>
            right.updatedAt - left.updatedAt || left.relativePath.localeCompare(right.relativePath),
        );
      snapshot = {
        id: randomUUID(),
        bindingId: catalog.scope.binding.id,
        items,
        complete: catalog.incomplete === null,
        skippedCount: catalog.skippedCount,
      };
      if (!request.preview) this.collectionSnapshot = snapshot;
    }
    const page = snapshot.items.slice(offset, offset + limit);
    const next = offset + limit;
    return {
      items: page,
      complete: snapshot.complete,
      ...(snapshot.skippedCount ? { skippedCount: snapshot.skippedCount } : {}),
      ...(!request.preview && next < snapshot.items.length
        ? { cursor: encodeCollectionCursor(snapshot.id, next) }
        : {}),
    };
  }

  async getNoteCollectionSettings(): Promise<KnowledgeNoteCollectionSettings> {
    const scope = await this.captureScope();
    this.assertScope(scope);
    return this.noteCollectionSettings.read(scope.binding.id);
  }

  async updateNoteCollectionSettings(
    request: UpdateKnowledgeNoteCollectionSettingsReq,
  ): Promise<KnowledgeNoteCollectionSettings> {
    const scope = await this.captureScope();
    return this.runMutation(async () => {
      this.assertScope(scope);
      const settings = await this.noteCollectionSettings.update(scope.binding.id, request.settings);
      // The collection projection and every open scan depend on these rules.
      this.invalidateProjection();
      return settings;
    });
  }

  async resetNoteCollectionSettings(): Promise<KnowledgeNoteCollectionSettings> {
    const scope = await this.captureScope();
    return this.runMutation(async () => {
      this.assertScope(scope);
      const settings = await this.noteCollectionSettings.reset(scope.binding.id);
      this.invalidateProjection();
      return settings;
    });
  }

  private async getCatalog(): Promise<VaultCatalog | null> {
    const generation = this.generation;
    if (this.catalogFlight?.generation === generation) return this.catalogFlight.promise;
    const flight = { generation, promise: this.buildCatalog() };
    this.catalogFlight = flight;
    try {
      return await flight.promise;
    } finally {
      if (this.catalogFlight === flight) this.catalogFlight = null;
    }
  }

  private async buildCatalog(): Promise<VaultCatalog | null> {
    const scope = await this.captureOptionalScope();
    if (!scope) return null;
    const notes: LocalVaultNoteSummaryDTO[] = [];
    const byId = new Map<string, LocalVaultNoteSummaryDTO[]>();
    const { incomplete, skippedCount } = await this.walkNotes(scope, (note) => {
      const summary = this.toSummary(note);
      notes.push(summary);
      if (summary.knowledgeDocumentId) {
        const matches = byId.get(summary.knowledgeDocumentId) ?? [];
        matches.push(summary);
        byId.set(summary.knowledgeDocumentId, matches);
      }
    });
    const scannedAt = this.now();
    return {
      scope,
      byId,
      incomplete,
      skippedCount,
      scan: {
        binding: scope.binding,
        health: {
          bindingId: scope.binding.id,
          state: 'Available',
          observedAt: scannedAt,
          detail: null,
        },
        notes,
        scannedAt,
      },
    };
  }

  private async walkNotes(
    scope: VaultReadScope,
    visit: (note: LocalVaultNoteDTO) => void,
    options: {
      requireComplete?: boolean;
      pruneCache?: boolean;
      /** Internal write validation checks uniqueness across the whole physical Vault. */
      validateIdentity?: boolean;
      /** Only the settings picker may enumerate all folder names without reading notes. */
      folders?: Set<string>;
    } = {},
  ): Promise<{ incomplete: LocalVaultRuntimeError | null; skippedCount: number }> {
    const requireComplete = options.requireComplete ?? false;
    // Built-in directories are skipped while walking, before any entry is read.
    const excludedDirectoryNames = DEFAULT_EXCLUDED_DIRECTORY_NAMES;
    const includedFolders =
      options.validateIdentity || options.folders
        ? [ROOT_INCLUDED_FOLDER]
        : (await this.noteCollectionSettings.read(scope.binding.id)).includedFolders;
    this.assertScope(scope);
    let entryCount = 0;
    const seenPaths = new Set<string>();
    let incomplete: LocalVaultRuntimeError | null = null;
    let skippedCount = 0;
    const walk = async (directory: string): Promise<void> => {
      const entries = await fs.promises.readdir(directory, { withFileTypes: true });
      this.assertScope(scope);
      entryCount += entries.length;
      if (entryCount > MAX_SCAN_ENTRIES) {
        throw new LocalVaultRuntimeError(
          'VALIDATION_ERROR',
          'Vault exceeds the complete scan budget of 100,000 directory entries',
        );
      }
      entries.sort((left, right) => left.name.localeCompare(right.name));

      let batch: Promise<LocalVaultNoteDTO>[] = [];
      const flush = async () => {
        const results = await Promise.allSettled(batch);
        batch = [];
        this.assertScope(scope);
        for (const result of results) {
          if (result.status === 'fulfilled') {
            visit(result.value);
            continue;
          }
          const error: unknown = result.reason;
          if (
            requireComplete ||
            !(error instanceof LocalVaultRuntimeError) ||
            error.code === 'CONFLICT'
          ) {
            throw error;
          }
          // One unreadable file must not remove readable notes, but it also
          // must not disappear silently: keep a representative error and count.
          skippedCount += 1;
          incomplete ??= error;
        }
      };

      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const absolutePath = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          if (isExcludedDirectoryName(entry.name, excludedDirectoryNames)) continue;
          const relativeFolder = toPortablePath(path.relative(scope.root, absolutePath));
          if (!shouldDescendIntoFolder(relativeFolder, includedFolders)) continue;
          options.folders?.add(relativeFolder);
          await flush();
          await walk(absolutePath);
          continue;
        }
        if (options.folders || !entry.isFile() || !isKnowledgeNoteFileName(entry.name)) continue;

        const relativePath = toPortablePath(path.relative(scope.root, absolutePath));
        if (!isRelativePathIncluded(relativePath, includedFolders)) continue;
        seenPaths.add(relativePath);
        batch.push(this.readNoteInScope(scope, { relativePath }));
        if (batch.length === NOTE_READ_CONCURRENCY) await flush();
      }
      await flush();
    };

    await walk(scope.root);
    this.assertScope(scope);
    if (options.pruneCache !== false) {
      for (const relativePath of this.noteCache.keys()) {
        if (!seenPaths.has(relativePath)) this.forgetNote(relativePath);
      }
    }
    return { incomplete, skippedCount };
  }

  private async isCollected(bindingId: string, relativePath: string): Promise<boolean> {
    const settings = await this.noteCollectionSettings.read(bindingId);
    return (
      isRelativePathIncluded(relativePath, settings.includedFolders) &&
      !isRelativePathExcluded(relativePath, settings.excludedDirectoryNames)
    );
  }

  async readNote(request: ReadLocalVaultNoteReq): Promise<LocalVaultNoteDTO> {
    const scope = await this.captureScope();
    const relativePath = normalizeReadableMarkdownPath(request.relativePath);
    const included = await this.isCollected(scope.binding.id, relativePath);
    this.assertScope(scope);
    if (!included) {
      throw new LocalVaultRuntimeError('NOT_FOUND', 'Note not in the current collection');
    }
    return structuredClone(await this.readNoteInScope(scope, { relativePath }));
  }

  async findNoteById(
    documentId: KnowledgeDocumentId,
  ): ReturnType<LocalVaultElectronPort['findNoteById']> {
    const catalog = await this.getCatalog();
    if (!catalog) return null;
    this.assertScope(catalog.scope);
    if (catalog.incomplete) throw catalog.incomplete;
    const matches = catalog.byId.get(documentId) ?? [];
    if (matches.length > 1) {
      throw new LocalVaultRuntimeError(
        'CONFLICT',
        'Knowledge document identity is ambiguous in the active Local Vault',
      );
    }
    const match = matches[0];
    if (!match) return null;
    const note = await this.readNoteInScope(catalog.scope, { relativePath: match.relativePath });
    if (note.knowledgeDocumentId !== documentId) {
      throw new LocalVaultRuntimeError(
        'CONFLICT',
        'Knowledge document identity changed during lookup',
      );
    }
    return structuredClone({ binding: catalog.scope.binding, note });
  }

  async searchVault(
    request: SearchLocalVaultReq,
    options: { signal?: AbortSignal } = {},
  ): Promise<SearchLocalVaultRes> {
    this.assertGeneration(this.generation);
    const query = request.query.trim();
    if (!query) return { query, results: [] };
    const limit = Math.min(Math.max(request.limit ?? 50, 1), MAX_SEARCH_RESULTS);
    const scope = await this.captureScope(options.signal);
    const normalizedQuery = normalizeSearchValue(query);
    const terms = tokenizeSearchQuery(query).map(normalizeSearchValue);
    const ranked: Array<{
      result: SearchLocalVaultRes['results'][number];
      score: number;
      updatedAt: number;
    }> = [];

    await this.walkNotes(scope, (note) => {
      const summary = this.toSummary(note);
      const normalizedTitle = normalizeSearchValue(summary.title);
      const normalizedPath = normalizeSearchValue(summary.relativePath);
      const normalizedContent = normalizeSearchValue(note.contentMarkdown);
      if (
        !terms.every(
          (term) =>
            normalizedTitle.includes(term) ||
            normalizedPath.includes(term) ||
            normalizedContent.includes(term),
        )
      ) {
        return;
      }

      const matches: SearchLocalVaultRes['results'][number]['matches'] = [];
      for (const [index, line] of note.contentMarkdown.split(/\r?\n/).entries()) {
        const normalizedLine = normalizeSearchValue(line);
        const phraseIndex = normalizedLine.indexOf(normalizedQuery);
        const firstTermIndex = terms.reduce((best, term) => {
          const candidate = normalizedLine.indexOf(term);
          if (candidate < 0) return best;
          return best < 0 ? candidate : Math.min(best, candidate);
        }, -1);
        const startIndex = phraseIndex >= 0 ? phraseIndex : firstTermIndex;
        if (startIndex < 0) continue;
        const matchedLength =
          phraseIndex >= 0
            ? normalizedQuery.length
            : (terms.find((term) => normalizedLine.indexOf(term) === startIndex)?.length ?? 1);
        matches.push({
          lineNumber: index + 1,
          ...displayedSearchMatch(line, startIndex, matchedLength),
        });
        if (matches.length >= 5) break;
      }

      const pathSegments = normalizedPath.split('/');
      const basename =
        pathSegments[pathSegments.length - 1]?.replace(/\.md$/u, '') ?? normalizedPath;
      let score = 0;
      if (normalizedTitle === normalizedQuery) score += 2_000;
      else if (normalizedTitle.startsWith(normalizedQuery)) score += 1_200;
      else if (normalizedTitle.includes(normalizedQuery)) score += 800;
      if (basename === normalizedQuery) score += 1_500;
      else if (basename.startsWith(normalizedQuery)) score += 900;
      else if (normalizedPath.includes(normalizedQuery)) score += 500;
      for (const term of terms) {
        if (normalizedTitle === term) score += 300;
        else if (normalizedTitle.startsWith(term)) score += 180;
        else if (normalizedTitle.includes(term)) score += 120;
        if (basename.includes(term)) score += 100;
        else if (normalizedPath.includes(term)) score += 60;
        if (normalizedContent.includes(term)) score += 12;
      }
      ranked.push({
        result: { note: summary, matches },
        score,
        updatedAt: Number(summary.updatedAt),
      });
    });

    return {
      query,
      results: ranked
        .sort((left, right) => right.score - left.score || right.updatedAt - left.updatedAt)
        .slice(0, limit)
        .map(({ result }) => result),
    };
  }

  async openInObsidian(request: OpenLocalVaultInObsidianReq): Promise<void> {
    const scope = await this.captureScope();
    const targetPath = request.relativePath
      ? await this.resolveExistingNotePath(scope, request.relativePath)
      : scope.root;
    this.assertScope(scope);
    const search = new URLSearchParams({ path: targetPath });
    await this.platform.openExternal(`obsidian://open?${search.toString()}`);
  }

  async writeConfirmedNote(
    request: ConfirmedLocalVaultWriteReq,
  ): Promise<ConfirmedLocalVaultWriteRes> {
    const scope = await this.captureScope();
    return this.runMutation(() => {
      this.assertScope(scope);
      return this.writeNoteInScope(scope, request);
    });
  }

  async writeNote(request: LocalVaultNoteWriteReq): Promise<LocalVaultNoteWriteRes> {
    const scope = await this.captureScope();
    return this.runMutation(async () => {
      this.assertScope(scope);
      return this.writeNoteDirectInScope(scope, request);
    });
  }

  /**
   * Reuse or create the stable identity marker with a metadata-only patch.
   *
   * The operation is conditional on the active binding, the relative path and
   * the exact bytes the caller observed. A concurrent identity write is
   * recognised by stripping exactly the marker line this runtime adds, so the
   * winner's ID is reused instead of minting a second one.
   *
   * The whole-Vault uniqueness scan runs *before* the target read so the
   * verified read and the patch write stay adjacent: an editor save landing in
   * that window makes the verified re-read fail, and the patch is rebuilt from
   * the bytes the editor just saved instead of replacing them. Retries are
   * bounded; exhausting them is an explicit conflict, never a silent overwrite.
   */
  async ensureStableDocumentIdentity(
    request: EnsureStableDocumentIdentityReq,
  ): Promise<EnsureStableDocumentIdentityRes> {
    const scope = await this.captureScope();
    return this.runMutation(async () => {
      this.assertScope(scope);
      if (request.bindingId !== scope.binding.id) {
        throw new LocalVaultRuntimeError(
          'CONFLICT',
          'The note candidate belongs to another Vault binding',
        );
      }
      const relativePath = normalizeRelativeMarkdownPath(request.relativePath);
      const candidate = path.resolve(scope.root, relativePath);
      assertContained(scope.root, candidate);
      let stat: fs.Stats;
      try {
        stat = await fs.promises.lstat(candidate);
      } catch (error) {
        if (isMissing(error)) {
          throw new LocalVaultRuntimeError('NOT_FOUND', 'Vault note was not found');
        }
        throw error;
      }
      if (stat.isSymbolicLink()) {
        throw new LocalVaultRuntimeError('FORBIDDEN', 'Vault note target is a symbolic link');
      }
      if (!stat.isFile() || stat.size > MAX_NOTE_BYTES) {
        throw new LocalVaultRuntimeError('VALIDATION_ERROR', 'Vault note is not editable Markdown');
      }
      if ((stat.mode & 0o222) === 0) {
        throw new LocalVaultRuntimeError('FORBIDDEN', 'Vault note is not writable');
      }
      const canonicalPath = await fs.promises.realpath(candidate);
      assertContained(scope.root, canonicalPath);

      // Scan first, read second: the scan is the slow step, so keeping it on the
      // far side of the target read removes the window this bug exploited.
      const documentIdAtPath = await this.collectVaultDocumentIds(scope);
      const assertUnique = (documentId: string): void => {
        const otherPaths = (documentIdAtPath.get(documentId) ?? []).filter(
          (carryingPath) => carryingPath !== relativePath,
        );
        if (otherPaths.length > 0) {
          throw new LocalVaultRuntimeError(
            'CONFLICT',
            'Knowledge document identity already exists in this Vault',
          );
        }
      };

      const documentId = `kdoc_${randomUUID()}` as KnowledgeDocumentId;
      // `authorized` becomes true on the read that proves the caller observed
      // these exact bytes. Later reads are retries after an editor save, so the
      // patch follows the editor's newest body instead of restoring the old one.
      let authorized = false;
      for (let attempt = 1; attempt <= MAX_IDENTITY_WRITE_ATTEMPTS; attempt++) {
        let raw: string;
        try {
          raw = await fs.promises.readFile(canonicalPath, 'utf8');
        } catch (error) {
          if (isMissing(error)) {
            throw new LocalVaultRuntimeError('NOT_FOUND', 'Vault note was not found');
          }
          throw error;
        }
        this.assertScope(scope);
        const contentHash = hashContent(raw);
        const existing = readNoteIdentityMarker(raw);

        if (!authorized) {
          if (existing) {
            // Accept a marker only when the caller's bytes plus exactly that
            // marker line are what is on disk, i.e. a concurrent call already
            // won this identity for the same note.
            const withoutMarker = removeIdentityMarker(raw);
            const wonByConcurrentCall =
              withoutMarker !== null && hashContent(withoutMarker) === request.expectedContentHash;
            if (contentHash !== request.expectedContentHash && !wonByConcurrentCall) {
              throw new LocalVaultRuntimeError(
                'CONFLICT',
                'The note changed since it was read; reload before binding',
              );
            }
            assertUnique(existing);
            return {
              bindingId: scope.binding.id,
              relativePath,
              documentId: existing,
              contentHash,
              created: false,
            };
          }
          if (contentHash !== request.expectedContentHash) {
            throw new LocalVaultRuntimeError(
              'CONFLICT',
              'The note changed since it was read; reload before binding',
            );
          }
          authorized = true;
        } else if (existing) {
          // An editor introduced an identity marker after this call was
          // authorized. Adopting it would need a fresh uniqueness scan, so the
          // caller reloads instead of this runtime guessing an identity.
          throw new LocalVaultRuntimeError(
            'CONFLICT',
            'The note changed since it was read; reload before binding',
          );
        }

        assertUnique(documentId);
        const patch = buildIdentityPatch(raw, documentId);
        // The exact bytes must parse back to one frontmatter mapping carrying
        // this identity before they replace the note: a verification that only
        // ran after the replace would leave corrupt text on disk.
        assertIdentityPatch(patch, documentId);

        // Verify immediately before the replace. If an editor saved after this
        // read, the next attempt rebuilds the patch from the newer body.
        const currentRaw = await fs.promises.readFile(canonicalPath, 'utf8');
        this.assertScope(scope);
        if (hashContent(currentRaw) !== contentHash) continue;

        try {
          await this.atomicReplace(canonicalPath, patch.patched);
        } catch (error) {
          if (isPermissionError(error)) {
            throw new LocalVaultRuntimeError('FORBIDDEN', 'Vault note is not writable');
          }
          throw error;
        }
        this.invalidateNoteProjection(relativePath);
        return {
          bindingId: scope.binding.id,
          relativePath,
          documentId,
          contentHash: hashContent(patch.patched),
          created: true,
        };
      }

      throw new LocalVaultRuntimeError(
        'CONFLICT',
        'The note kept changing while binding; reload before binding',
      );
    });
  }

  /** Complete identity scan: `documentId` to every path currently carrying it. */
  private async collectVaultDocumentIds(scope: VaultReadScope): Promise<Map<string, string[]>> {
    const documentIdAtPath = new Map<string, string[]>();
    await this.walkNotes(
      scope,
      (note) => {
        if (!note.knowledgeDocumentId) return;
        const paths = documentIdAtPath.get(note.knowledgeDocumentId);
        if (paths) paths.push(note.relativePath);
        else documentIdAtPath.set(note.knowledgeDocumentId, [note.relativePath]);
      },
      { requireComplete: true, pruneCache: false, validateIdentity: true },
    );
    return documentIdAtPath;
  }

  /**
   * Direct write path for authorized Desktop agents.
   *
   * The caller proves the Vault it authorized against, and for updates the
   * complete source it read: path, content hash and document identity. The
   * owner re-checks all of them, refuses `memoflow_id` values supplied through
   * the body, and mints the identity itself when an ordinary Markdown note is
   * managed for the first time. Successful requests and failures are appended
   * to the same bounded ledger used by confirmed writes, keyed by `requestId`,
   * so a retried tool call never creates a second note.
   */
  private async writeNoteDirectInScope(
    scope: VaultReadScope,
    request: LocalVaultNoteWriteReq,
  ): Promise<LocalVaultNoteWriteRes> {
    if (request.expectedBindingId !== scope.binding.id) {
      throw new LocalVaultRuntimeError('CONFLICT', 'The target Vault is no longer selected');
    }
    const requestId = request.requestId.trim();
    if (!requestId) {
      throw new LocalVaultRuntimeError('VALIDATION_ERROR', 'A write request id is required');
    }
    const relativePath = normalizeRelativeMarkdownPath(request.relativePath);
    const root = scope.root;
    const candidate = path.resolve(root, relativePath);
    assertContained(root, candidate);

    const requested = parseWritableMarkdown(request.contentMarkdown);
    const requestedFrontmatter = requested.frontmatter;
    // Parsing here also rejects malformed markers before any file mutation.
    const embeddedDocumentId = readStableKnowledgeDocumentId(requestedFrontmatter);
    const requestContentHash = hashContent(request.contentMarkdown);
    const ledger = await this.loadLedger();
    const replay = ledger.entries.find((entry) => entry.requestId === requestId);
    if (replay) {
      if (
        replay.bindingId !== scope.binding.id ||
        replay.operation !== request.operation ||
        replay.relativePath !== relativePath ||
        replay.requestContentHash !== requestContentHash
      ) {
        throw new LocalVaultRuntimeError(
          'CONFLICT',
          'Write request ID was reused for different content',
        );
      }
      return {
        bindingId: scope.binding.id,
        note: structuredClone(await this.readNoteInScope(scope, { relativePath })),
        created: false,
      };
    }

    if (request.operation === 'create') {
      // Identity is owner-owned on creation too: a body that carries one is
      // either a copy of another document or a stale replay, never authority.
      if (embeddedDocumentId !== null) {
        throw new LocalVaultRuntimeError(
          'CONFLICT',
          'Note content must not carry a memoflow_id marker',
        );
      }
      try {
        const linkStat = await fs.promises.lstat(candidate);
        if (linkStat.isSymbolicLink()) {
          throw new LocalVaultRuntimeError('FORBIDDEN', 'Vault note target is a symbolic link');
        }
        throw new LocalVaultRuntimeError('CONFLICT', 'A Vault note already exists at this path');
      } catch (error) {
        if (!isMissing(error)) throw error;
      }

      const knowledgeDocumentId = await this.mintUniqueDocumentId(scope);
      const contentMarkdown = matter.stringify(
        { content: requested.body },
        { ...withoutIdentityMarker(requestedFrontmatter), memoflow_id: knowledgeDocumentId },
        {},
      );
      assertWritableContent(contentMarkdown);
      await this.ensureSafeParent(root, path.dirname(candidate));
      this.assertScope(scope);
      try {
        await this.exclusiveCreate(candidate, contentMarkdown);
      } catch (error) {
        await this.recordWriteFailure(ledger, {
          bindingId: scope.binding.id,
          requestId,
          operation: 'create',
          relativePath,
          code: error instanceof LocalVaultRuntimeError ? error.code : 'INTERNAL_ERROR',
          createdAt: this.now(),
        });
        throw error;
      }

      this.invalidateNoteProjection(relativePath);
      const note = structuredClone(await this.readNoteInScope(scope, { relativePath }));
      await this.appendWriteLedgerEntry(ledger, {
        bindingId: scope.binding.id,
        requestId,
        operation: 'create',
        knowledgeDocumentId,
        relativePath,
        contentHash: note.contentHash,
        requestContentHash,
        createdAt: this.now(),
      });
      return { bindingId: scope.binding.id, note, created: true };
    }

    let existing: {
      canonicalPath: string;
      contentHash: string;
      knowledgeDocumentId: KnowledgeDocumentId | null;
    };
    try {
      const linkStat = await fs.promises.lstat(candidate);
      if (linkStat.isSymbolicLink()) {
        throw new LocalVaultRuntimeError('FORBIDDEN', 'Vault note target is a symbolic link');
      }
      if (!linkStat.isFile()) {
        throw new LocalVaultRuntimeError('VALIDATION_ERROR', 'Vault note target is not a file');
      }
      if (linkStat.size > MAX_NOTE_BYTES) {
        throw new LocalVaultRuntimeError('VALIDATION_ERROR', 'Vault note is too large to edit');
      }
      const canonicalPath = await fs.promises.realpath(candidate);
      assertContained(root, canonicalPath);
      const contentMarkdown = await fs.promises.readFile(canonicalPath, 'utf8');
      this.assertScope(scope);
      existing = {
        canonicalPath,
        contentHash: hashContent(contentMarkdown),
        knowledgeDocumentId: readNoteIdentityMarker(contentMarkdown),
      };
    } catch (error) {
      if (isMissing(error)) {
        throw new LocalVaultRuntimeError(
          'CONFLICT',
          'The note no longer exists at the expected version',
        );
      }
      throw error;
    }

    if (request.expectedContentHash !== existing.contentHash) {
      throw new LocalVaultRuntimeError(
        'CONFLICT',
        'The note changed since it was read; reload before editing',
      );
    }
    if (request.expectedDocumentId !== existing.knowledgeDocumentId) {
      throw new LocalVaultRuntimeError(
        'CONFLICT',
        'The knowledge document identity changed since it was read',
      );
    }
    // Existing managed identity is immutable; an ordinary note may not import
    // one from its body. The owner decides the identity below.
    if (embeddedDocumentId !== null && embeddedDocumentId !== existing.knowledgeDocumentId) {
      throw new LocalVaultRuntimeError(
        'CONFLICT',
        'Note content must not change the memoflow_id marker',
      );
    }
    const knowledgeDocumentId =
      existing.knowledgeDocumentId ?? (await this.mintUniqueDocumentId(scope));
    const contentMarkdown = matter.stringify(
      { content: requested.body },
      { ...withoutIdentityMarker(requestedFrontmatter), memoflow_id: knowledgeDocumentId },
      {},
    );
    assertWritableContent(contentMarkdown);
    this.assertScope(scope);

    try {
      // Verify immediately before replacing. The AI body was authored against
      // the bytes read above, so an editor save in that window must fail
      // explicitly instead of being overwritten by the older AI content.
      const currentMarkdown = await fs.promises.readFile(existing.canonicalPath, 'utf8');
      this.assertScope(scope);
      if (hashContent(currentMarkdown) !== existing.contentHash) {
        throw new LocalVaultRuntimeError(
          'CONFLICT',
          'The note changed since it was read; reload before editing',
        );
      }
      await this.atomicReplace(existing.canonicalPath, contentMarkdown);
    } catch (error) {
      await this.recordWriteFailure(ledger, {
        bindingId: scope.binding.id,
        requestId,
        operation: 'update',
        relativePath,
        code: error instanceof LocalVaultRuntimeError ? error.code : 'INTERNAL_ERROR',
        createdAt: this.now(),
      });
      throw error;
    }

    this.invalidateNoteProjection(relativePath);
    const note = structuredClone(await this.readNoteInScope(scope, { relativePath }));
    await this.appendWriteLedgerEntry(ledger, {
      bindingId: scope.binding.id,
      requestId,
      operation: 'update',
      knowledgeDocumentId,
      relativePath,
      contentHash: note.contentHash,
      requestContentHash,
      createdAt: this.now(),
    });
    return { bindingId: scope.binding.id, note, created: false };
  }

  /**
   * Unified first-manage flow for ordinary Markdown: a complete whole-Vault
   * identity scan runs before a fresh owner-owned id is assigned. A UI scan may
   * skip unreadable files, so only the complete walk is authoritative.
   */
  private async mintUniqueDocumentId(scope: VaultReadScope): Promise<KnowledgeDocumentId> {
    const documentIdAtPath = await this.collectVaultDocumentIds(scope);
    for (let attempt = 0; attempt < 5; attempt++) {
      const documentId = `kdoc_${randomUUID()}` as KnowledgeDocumentId;
      if (!documentIdAtPath.has(documentId)) return documentId;
    }
    throw new LocalVaultRuntimeError(
      'INTERNAL_ERROR',
      'Could not allocate a unique knowledge document identity',
    );
  }

  private async appendWriteLedgerEntry(
    ledger: WriteLedger,
    entry: WriteLedgerEntry,
  ): Promise<void> {
    ledger.entries.push(entry);
    ledger.entries = ledger.entries.slice(-1000);
    await writeJsonAtomically(this.options.writeLedgerFilePath, ledger);
  }

  private async exclusiveCreate(candidate: string, contentMarkdown: string): Promise<void> {
    let handle: fs.promises.FileHandle | null = null;
    try {
      handle = await fs.promises.open(candidate, 'wx', 0o600);
      await handle.writeFile(contentMarkdown, 'utf8');
      await handle.sync();
    } catch (error) {
      if (
        error !== null &&
        typeof error === 'object' &&
        'code' in error &&
        (error as NodeJS.ErrnoException).code === 'EEXIST'
      ) {
        throw new LocalVaultRuntimeError('CONFLICT', 'A Vault note already exists at this path');
      }
      throw error;
    } finally {
      await handle?.close();
    }
  }

  /** Replace file bytes through a synced sibling temp file, never a partial in-place write. */
  private async atomicReplace(candidate: string, contentMarkdown: string): Promise<void> {
    const temporaryPath = `${candidate}.${process.pid}.${randomUUID()}.tmp`;
    let handle: fs.promises.FileHandle | null = null;
    try {
      handle = await fs.promises.open(temporaryPath, 'wx', 0o600);
      await handle.writeFile(contentMarkdown, 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      await fs.promises.rename(temporaryPath, candidate);
    } finally {
      await handle?.close();
      await fs.promises.rm(temporaryPath, { force: true }).catch(() => undefined);
    }
  }

  private async recordWriteFailure(ledger: WriteLedger, entry: WriteFailureEntry): Promise<void> {
    try {
      ledger.failures = [...(ledger.failures ?? []), entry].slice(-200);
      await writeJsonAtomically(this.options.writeLedgerFilePath, ledger);
    } catch {
      // Best effort: the original write error must remain the surfaced failure.
    }
  }

  private async writeNoteInScope(
    scope: VaultReadScope,
    request: ConfirmedLocalVaultWriteReq,
  ): Promise<ConfirmedLocalVaultWriteRes> {
    if (request.expectedBindingId !== scope.binding.id) {
      throw new LocalVaultRuntimeError('CONFLICT', 'The reviewed Vault is no longer selected');
    }
    if (!request.proposalId.trim() || !request.requestId.trim() || request.proposalRevision < 1) {
      throw new LocalVaultRuntimeError(
        'VALIDATION_ERROR',
        'Confirmed proposal metadata is required',
      );
    }
    const parsedDocumentId = KnowledgeDocumentIdSchema.safeParse(request.knowledgeDocumentId);
    if (!parsedDocumentId.success) {
      throw new LocalVaultRuntimeError(
        'VALIDATION_ERROR',
        'Confirmed knowledge document identity is invalid',
      );
    }
    const knowledgeDocumentId = parsedDocumentId.data;
    const requested = parseWritableMarkdown(request.contentMarkdown);
    const requestedFrontmatter = requested.frontmatter;
    const embeddedDocumentId = readStableKnowledgeDocumentId(requestedFrontmatter);
    if (embeddedDocumentId !== null && embeddedDocumentId !== knowledgeDocumentId) {
      throw new LocalVaultRuntimeError(
        'CONFLICT',
        'Confirmed note contains a different memoflow_id marker',
      );
    }
    const contentMarkdown = matter.stringify(
      { content: requested.body },
      { ...withoutIdentityMarker(requestedFrontmatter), memoflow_id: knowledgeDocumentId },
      {},
    );
    assertWritableContent(contentMarkdown);

    const relativePath = normalizeRelativeMarkdownPath(request.relativePath);
    const requestContentHash = hashContent(request.contentMarkdown);
    const ledger = await this.loadLedger();
    const replay = ledger.entries.find((entry) => entry.requestId === request.requestId);
    if (replay) {
      if (
        replay.bindingId !== scope.binding.id ||
        replay.operation !== 'create' ||
        replay.requestContentHash !== requestContentHash ||
        replay.proposalId !== request.proposalId ||
        replay.proposalRevision !== request.proposalRevision ||
        replay.knowledgeDocumentId !== knowledgeDocumentId ||
        replay.relativePath !== relativePath
      ) {
        throw new LocalVaultRuntimeError(
          'CONFLICT',
          'Write request ID was reused for another proposal',
        );
      }
      return {
        bindingId: scope.binding.id,
        note: structuredClone(await this.readNoteInScope(scope, { relativePath })),
        created: false,
      };
    }

    // A UI scan may omit unreadable files; absence is only authoritative after
    // a complete identity check. Mutations share one queue with binding changes.
    await this.walkNotes(
      scope,
      (note) => {
        if (note.knowledgeDocumentId === knowledgeDocumentId) {
          throw new LocalVaultRuntimeError(
            'CONFLICT',
            'Knowledge document identity already exists in this Vault',
          );
        }
      },
      { requireComplete: true, pruneCache: false, validateIdentity: true },
    );

    const root = scope.root;
    const candidate = path.resolve(root, relativePath);
    assertContained(root, candidate);
    await this.ensureSafeParent(root, path.dirname(candidate));
    this.assertScope(scope);

    let handle: fs.promises.FileHandle | null = null;
    try {
      handle = await fs.promises.open(candidate, 'wx', 0o600);
      await handle.writeFile(contentMarkdown, 'utf8');
      await handle.sync();
    } catch (error) {
      if (
        error !== null &&
        typeof error === 'object' &&
        'code' in error &&
        (error as NodeJS.ErrnoException).code === 'EEXIST'
      ) {
        throw new LocalVaultRuntimeError('CONFLICT', 'A Vault note already exists at this path');
      }
      throw error;
    } finally {
      await handle?.close();
    }

    this.invalidateNoteProjection(relativePath);
    const note = structuredClone(await this.readNoteInScope(scope, { relativePath }));
    await this.appendWriteLedgerEntry(ledger, {
      bindingId: scope.binding.id,
      requestId: request.requestId,
      operation: 'create',
      proposalId: request.proposalId,
      proposalRevision: request.proposalRevision,
      knowledgeDocumentId,
      relativePath,
      contentHash: note.contentHash,
      requestContentHash,
      createdAt: this.now(),
    });
    return { bindingId: scope.binding.id, note, created: true };
  }

  async inspectSyncContent(): Promise<KnowledgeRepositoryContentState> {
    const scope = await this.captureScope();

    const containsUserContent = async (directory: string): Promise<boolean> => {
      const entries = await fs.promises.readdir(directory, { withFileTypes: true });
      this.assertScope(scope);
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const absolutePath = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          if (SYNC_IGNORED_DIRECTORIES.has(entry.name)) continue;
          if (await containsUserContent(absolutePath)) return true;
          continue;
        }
        if (!entry.isFile() || isTemporaryFile(entry.name)) continue;
        return true;
      }
      return false;
    };

    return (await containsUserContent(scope.root)) ? 'NonEmpty' : 'Empty';
  }

  private async observeHealth(binding: LocalVaultBindingClientDTO): Promise<LocalVaultHealthDTO> {
    let state: LocalVaultHealthDTO['state'] = 'Available';
    let detail: string | null = null;
    try {
      const stat = await fs.promises.stat(binding.rootPath);
      if (!stat.isDirectory()) {
        state = 'Unreadable';
        detail = 'Selected Vault root is not a directory';
      } else {
        await fs.promises.access(binding.rootPath, fs.constants.R_OK);
      }
    } catch (error) {
      state = isMissing(error) ? 'Missing' : 'Unreadable';
      detail =
        state === 'Missing'
          ? 'Selected Vault root is missing'
          : 'Selected Vault root is unreadable';
    }
    return {
      bindingId: binding.id,
      state,
      observedAt: this.now(),
      detail,
    };
  }

  private async captureOptionalScope(): Promise<VaultReadScope | null> {
    const generation = this.generation;
    const snapshot = await this.getBinding();
    if (!snapshot) return null;
    if (snapshot.health.state !== 'Available') {
      throw new LocalVaultRuntimeError(
        'NOT_FOUND',
        `Local Vault is ${snapshot.health.state.toLowerCase()}`,
      );
    }
    const binding = snapshot.binding;
    const root = await fs.promises.realpath(binding.rootPath);
    const scope = { binding, root, generation };
    this.assertScope(scope);
    return scope;
  }

  private async captureScope(signal?: AbortSignal): Promise<VaultReadScope> {
    const scope = await this.captureOptionalScope();
    if (!scope) throw new LocalVaultRuntimeError('NOT_FOUND', 'No local Vault is selected');
    scope.signal = signal;
    this.assertScope(scope);
    return scope;
  }

  private runMutation<T>(operation: () => Promise<T>): Promise<T> {
    this.catalogFlight = null;
    return this.runExclusive(operation);
  }

  /** Commit derived state in the binding owner's queue. The callback must only write
   * the external index; reading the Vault here would wait on this same queue. */
  async commitBoundIndexWrite(
    bindingId: string | null,
    write: () => Promise<void>,
    sourcePath?: string,
  ): Promise<void> {
    return this.runExclusive(async () => {
      const stored = await this.loadBinding();
      const active = stored?.binding.detachedAt === null ? stored.binding : null;
      if (
        (active?.id ?? null) !== bindingId ||
        (active && (await this.observeHealth(active)).state !== 'Available')
      ) {
        throw new LocalVaultRuntimeError('CONFLICT', 'Vault binding changed or is unavailable');
      }
      // Settings can be narrowed while an earlier note is being ingested.
      // Cleanup is still allowed; content and failure rows must be in scope.
      if (
        sourcePath !== undefined &&
        (!active || !(await this.isCollected(active.id, sourcePath)))
      ) {
        throw new LocalVaultRuntimeError('CONFLICT', 'Note left the current collection');
      }
      this.assertGeneration(this.generation);
      await write();
    });
  }

  private runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.mutationTail.then(() => {
      this.assertGeneration(this.generation);
      return operation();
    });
    this.mutationTail = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private assertScope(scope: VaultReadScope): void {
    this.assertGeneration(scope.generation);
    if (scope.signal?.aborted) {
      throw new LocalVaultRuntimeError('CONFLICT', 'Vault operation was cancelled');
    }
  }

  private assertGeneration(generation: number): void {
    if (this.disposed || generation !== this.generation) {
      throw new LocalVaultRuntimeError(
        'CONFLICT',
        'The selected Vault changed during the operation',
      );
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.invalidateProjection();
    // Finish any write already past its exclusive file creation before releasing the profile.
    await this.mutationTail;
  }

  private invalidateProjection(): void {
    this.generation++;
    this.collectionSnapshot = null;
    this.invalidateCatalogProjection();
  }

  /**
   * One Vault note's bytes changed on disk. Every projection derived from the
   * previous bytes is stale: a catalog built during the write, the cached note
   * at this path and any open collection page. Writers and identity injection
   * call this immediately after the bytes land.
   */
  private invalidateNoteProjection(relativePath: string): void {
    this.catalogFlight = null;
    this.forgetNote(relativePath);
    this.collectionSnapshot = null;
  }

  /**
   * Drop derived scan data without invalidating the binding generation:
   * settings edits and identity writes change the projection but not the Vault.
   */
  private invalidateCatalogProjection(): void {
    this.catalogFlight = null;
    this.noteCache.clear();
    this.cachedNoteBytes = 0;
  }

  private async resolveExistingNotePath(
    scope: VaultReadScope,
    relativePathValue: string,
  ): Promise<string> {
    const relativePath = normalizeReadableMarkdownPath(relativePathValue);
    const root = scope.root;
    const candidate = path.resolve(root, relativePath);
    assertContained(root, candidate);
    let canonicalPath: string;
    try {
      canonicalPath = await fs.promises.realpath(candidate);
    } catch (error) {
      if (isMissing(error)) {
        throw new LocalVaultRuntimeError('NOT_FOUND', 'Vault note was not found');
      }
      throw error;
    }
    this.assertScope(scope);
    assertContained(root, canonicalPath);
    return canonicalPath;
  }

  private async readNoteInScope(
    scope: VaultReadScope,
    request: ReadLocalVaultNoteReq,
  ): Promise<LocalVaultNoteDTO> {
    this.assertScope(scope);
    const relativePath = normalizeReadableMarkdownPath(request.relativePath);
    const absolutePath = await this.resolveExistingNotePath(scope, relativePath);
    const stat = await fs.promises.stat(absolutePath);
    this.assertScope(scope);
    if (!stat.isFile() || stat.size > MAX_NOTE_BYTES) {
      this.forgetNote(relativePath);
      throw new LocalVaultRuntimeError(
        'VALIDATION_ERROR',
        'Vault note is not a readable Markdown file',
      );
    }
    const version = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    const cached = this.noteCache.get(relativePath);
    if (cached?.absolutePath === absolutePath && cached.version === version) {
      this.noteCache.delete(relativePath);
      this.noteCache.set(relativePath, cached);
      return cached.note;
    }
    this.forgetNote(relativePath);
    const contentMarkdown = await fs.promises.readFile(absolutePath, 'utf8');
    this.assertScope(scope);
    const { frontmatter, body } = parseVaultMarkdown(contentMarkdown);
    const note: LocalVaultNoteDTO = {
      relativePath,
      knowledgeDocumentId: readStableKnowledgeDocumentId(frontmatter),
      title: extractTitle(relativePath, body, frontmatter),
      excerpt: buildExcerpt(body),
      contentHash: createHash('sha256').update(contentMarkdown).digest('hex'),
      aliases:
        typeof frontmatter.aliases === 'string'
          ? [frontmatter.aliases]
          : Array.isArray(frontmatter.aliases)
            ? frontmatter.aliases.filter((alias): alias is string => typeof alias === 'string')
            : [],
      tags: extractTags(frontmatter),
      outgoingLinks: extractOutgoingLinks(body),
      size: stat.size,
      updatedAt: stat.mtimeMs as LocalVaultNoteDTO['updatedAt'],
      contentMarkdown,
      frontmatter,
    };
    const bytes = serialize(note).byteLength * 2 + absolutePath.length * 2 + 256;
    if (bytes <= MAX_CACHED_NOTE_BYTES) {
      this.forgetNote(relativePath);
      while (this.cachedNoteBytes + bytes > MAX_CACHED_NOTE_BYTES) {
        const oldestPath = this.noteCache.keys().next().value;
        if (oldestPath === undefined) break;
        this.forgetNote(oldestPath);
      }
      this.noteCache.set(relativePath, { absolutePath, version, note, bytes });
      this.cachedNoteBytes += bytes;
    }
    return note;
  }

  private forgetNote(relativePath: string): void {
    const cached = this.noteCache.get(relativePath);
    if (!cached) return;
    this.cachedNoteBytes -= cached.bytes;
    this.noteCache.delete(relativePath);
  }

  private toSummary(note: LocalVaultNoteDTO): LocalVaultNoteSummaryDTO {
    const { contentMarkdown: _contentMarkdown, frontmatter: _frontmatter, ...summary } = note;
    return { ...summary, tags: [...summary.tags], outgoingLinks: [...summary.outgoingLinks] };
  }

  private async ensureSafeParent(root: string, parent: string): Promise<void> {
    assertContained(root, parent);
    const relative = path.relative(root, parent);
    let current = root;
    for (const segment of relative.split(path.sep).filter(Boolean)) {
      current = path.join(current, segment);
      try {
        const stat = await fs.promises.lstat(current);
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          throw new LocalVaultRuntimeError('FORBIDDEN', 'Vault write path contains an unsafe link');
        }
      } catch (error) {
        if (!isMissing(error)) throw error;
        await fs.promises.mkdir(current, { mode: 0o700 });
      }
    }
  }

  private async loadBinding(): Promise<StoredBindingFile | null> {
    try {
      const raw = JSON.parse(
        await fs.promises.readFile(this.options.bindingFilePath, 'utf8'),
      ) as unknown;
      if (
        !raw ||
        typeof raw !== 'object' ||
        (raw as { schemaVersion?: unknown }).schemaVersion !== 2
      ) {
        // ADR-111 destructive cutover: schemaVersion 1 is unsupported and never migrated.
        return null;
      }
      const candidate = raw as { schemaVersion: 2; binding?: unknown };
      const parsed = LocalVaultBindingClientDTOSchema.safeParse(candidate.binding);
      if (!parsed.success || parsed.data.localProfileId !== this.options.localProfileId) {
        throw new LocalVaultRuntimeError(
          'INTERNAL_ERROR',
          'Local Vault binding metadata is invalid for this profile',
        );
      }
      return { schemaVersion: 2, binding: parsed.data };
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  private async saveBinding(binding: LocalVaultBindingClientDTO): Promise<void> {
    this.invalidateProjection();
    await writeJsonAtomically(this.options.bindingFilePath, { schemaVersion: 2, binding });
  }

  private async loadLedger(): Promise<WriteLedger> {
    try {
      const parsed = JSON.parse(
        await fs.promises.readFile(this.options.writeLedgerFilePath, 'utf8'),
      ) as WriteLedger;
      return parsed.schemaVersion === 3 && Array.isArray(parsed.entries)
        ? parsed
        : { schemaVersion: 3, entries: [] };
    } catch (error) {
      if (isMissing(error)) return { schemaVersion: 3, entries: [] };
      throw error;
    }
  }
}

export function createLocalVaultRuntime(options: LocalVaultRuntimeOptions): LocalVaultRuntime {
  return new LocalVaultRuntime(options);
}
