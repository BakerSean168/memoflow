import { z } from 'zod';
import { KnowledgeDocumentIdSchema } from '../aggregates/knowledge-document-identity';

/**
 * Read-only Local Vault note collection.
 *
 * Discovering a note never adopts it: an item may carry `documentId: null`
 * until a binding command explicitly writes a stable identity marker.
 */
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
  /** Limit reference pickers to managed documents before ranking or slicing. */
  stableOnly?: boolean;
  /** A single page for pickers; must not replace the workspace's open cursor. */
  preview?: boolean;
  /** Case-insensitive title/path/alias filter applied before pagination. */
  query?: string;
  /** Opaque pagination cursor returned by the previous page. */
  cursor?: string;
  limit?: number;
}

export interface ListKnowledgeNotesRes {
  items: KnowledgeNoteCollectionItem[];
  /** False when the scan could not read every candidate note. */
  complete: boolean;
  /** Number of candidate notes the scan could not read; absent when zero. */
  skippedCount?: number;
  cursor?: string;
}

/**
 * Directories that are never part of the Knowledge note collection.
 *
 * They are excluded in the enumeration layer, never appear in a Vault folder
 * picker, and are not user-configurable. The Desktop runtime and the
 * repository UI share this single list.
 */
export const KNOWLEDGE_BUILTIN_EXCLUDED_DIRECTORY_NAMES = [
  '.git',
  '.obsidian',
  '.trash',
  '.Trash',
  'node_modules',
] as const;

const knowledgeBuiltinExcluded = new Set<string>(KNOWLEDGE_BUILTIN_EXCLUDED_DIRECTORY_NAMES);

export function isKnowledgeBuiltinExcludedDirectoryName(name: string): boolean {
  return knowledgeBuiltinExcluded.has(name);
}

/** True when any directory segment of a Vault-relative path is built-in excluded. */
export function isKnowledgePathBuiltinExcluded(relativePath: string): boolean {
  return relativePath
    .replace(/\\/g, '/')
    .split('/')
    .slice(0, -1)
    .some(isKnowledgeBuiltinExcludedDirectoryName);
}

/**
 * Collection settings are relative to the Vault root.
 * `includedFolders: ['.']` means the whole Vault; anything outside the list is
 * ignored. Built-in excluded directory names are always applied.
 */
export interface KnowledgeNoteCollectionSettings {
  version: 1;
  includedFolders: string[];
  excludedDirectoryNames: string[];
}

export interface UpdateKnowledgeNoteCollectionSettingsReq {
  settings: Omit<KnowledgeNoteCollectionSettings, 'version'>;
}

export interface EnsureStableDocumentIdentityReq {
  bindingId: string;
  relativePath: string;
  /** sha256 of the exact note bytes the caller observed. */
  expectedContentHash: string;
}

export interface EnsureStableDocumentIdentityRes {
  bindingId: string;
  relativePath: string;
  documentId: string;
  /** sha256 of the note bytes after the marker-only patch. */
  contentHash: string;
  /** True only when this call wrote a new marker. */
  created: boolean;
}

// ============ Runtime validation ============

const vaultRelativeMarkdownPath = z
  .string()
  .min(1)
  .max(1024)
  .refine((value) => !value.startsWith('/') && !/^[A-Za-z]:/.test(value.split('\\').join('/')), {
    message: 'Note path must be relative to the Vault root',
  })
  .refine((value) => !value.split(/[\\/]/).includes('..'), {
    message: 'Note path cannot contain traversal segments',
  })
  .refine((value) => value.toLowerCase().endsWith('.md'), {
    message: 'Knowledge notes must use the .md extension',
  });

const relativeFolder = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => !value.startsWith('/') && !/^[A-Za-z]:/.test(value.split('\\').join('/')), {
    message: 'Included folder must be relative to the Vault root',
  })
  .refine((value) => !value.split(/[\\/]/).includes('..'), {
    message: 'Included folder cannot contain traversal segments',
  });

const excludedDirectoryName = z
  .string()
  .min(1)
  .max(255)
  .refine((value) => !/[\\/]/.test(value), { message: 'Directory name must be a single segment' })
  .refine((value) => value !== '.' && value !== '..', {
    message: 'Directory name must be a real segment',
  });

export const KnowledgeNoteCollectionSettingsInputSchema = z
  .object({
    includedFolders: z.array(relativeFolder).max(64),
    excludedDirectoryNames: z.array(excludedDirectoryName).max(64),
  })
  .strict();
export type KnowledgeNoteCollectionSettingsInput = z.infer<
  typeof KnowledgeNoteCollectionSettingsInputSchema
>;

export const KnowledgeNoteCollectionSettingsSchema = z
  .object({
    version: z.literal(1),
    includedFolders: z.array(relativeFolder).min(1).max(64),
    excludedDirectoryNames: z.array(excludedDirectoryName).max(64),
  })
  .strict();

export const UpdateKnowledgeNoteCollectionSettingsReqSchema = z
  .object({ settings: KnowledgeNoteCollectionSettingsInputSchema })
  .strict();

export const ListKnowledgeNotesReqSchema = z
  .object({
    stableOnly: z.boolean().optional(),
    preview: z.boolean().optional(),
    query: z.string().max(200).optional(),
    cursor: z.string().max(512).optional(),
    limit: z.number().int().min(1).max(500).optional(),
  })
  .strict();

export const EnsureStableDocumentIdentityReqSchema = z
  .object({
    bindingId: z.string().min(1).max(200),
    relativePath: vaultRelativeMarkdownPath,
    expectedContentHash: z.string().regex(/^[0-9a-f]{64}$/i),
  })
  .strict();

export const EnsureStableDocumentIdentityResSchema = z
  .object({
    bindingId: z.string().min(1),
    relativePath: z.string().min(1),
    documentId: KnowledgeDocumentIdSchema,
    contentHash: z.string().regex(/^[0-9a-f]{64}$/i),
    created: z.boolean(),
  })
  .strict();

/**
 * A candidate is the repository layer's observation of a discovered note
 * (binding id, Vault-relative path, content hash, optional resolved document id).
 * Relation owns only the resolved KnowledgeDocumentId it persists; path identity
 * never crosses into the relation contracts.
 */
export const KnowledgeNoteBindingCandidateSchema = z
  .object({
    bindingId: z.string().min(1).max(200),
    relativePath: vaultRelativeMarkdownPath,
    contentHash: z.string().regex(/^[0-9a-f]{64}$/i),
    documentId: KnowledgeDocumentIdSchema.optional(),
  })
  .strict();
export type KnowledgeNoteBindingCandidate = z.infer<typeof KnowledgeNoteBindingCandidateSchema>;
