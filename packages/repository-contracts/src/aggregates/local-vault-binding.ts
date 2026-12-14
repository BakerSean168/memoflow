/**
 * Local Vault contracts for the per-profile Desktop knowledge source.
 *
 * ADR-089: binding lifecycle is durable user choice; filesystem health is an
 * observation. Cloud identity is intentionally absent from the binding.
 */

import { z } from 'zod';
import { brandedId, ID_PREFIXES } from '@memoflow/shared-primitives';
import type { KnowledgeSpaceId, LocalVaultBindingId } from '../ids';
import {
  KnowledgeDocumentIdSchema,
  KnowledgeDocumentRefSchema,
} from './knowledge-document-identity';

export const LocalVaultBindingClientDTOSchema = z
  .object({
    id: brandedId<LocalVaultBindingId>(ID_PREFIXES.LocalVaultBindingId),
    knowledgeSpaceId: brandedId<KnowledgeSpaceId>(ID_PREFIXES.KnowledgeSpaceId),
    /** Host-owned stable Desktop profile id; never a cloud account identity. */
    localProfileId: z.string().min(1),
    /** Canonical absolute filesystem path to the selected Vault root. */
    rootPath: z.string().min(1),
    displayName: z.string().min(1),
    boundAt: z.number(),
    detachedAt: z.number().nullable(),
  })
  .strict();
export type LocalVaultBindingClientDTO = z.infer<typeof LocalVaultBindingClientDTOSchema>;

export const LocalVaultHealthStateSchema = z.enum(['Available', 'Missing', 'Unreadable']);
export type LocalVaultHealthState = z.infer<typeof LocalVaultHealthStateSchema>;

export const LocalVaultHealthDTOSchema = z
  .object({
    bindingId: brandedId<LocalVaultBindingId>(ID_PREFIXES.LocalVaultBindingId),
    state: LocalVaultHealthStateSchema,
    observedAt: z.number(),
    detail: z.string().nullable(),
  })
  .strict();
export type LocalVaultHealthDTO = z.infer<typeof LocalVaultHealthDTOSchema>;

/** Read model combining the durable binding with the latest filesystem observation. */
export const LocalVaultBindingSnapshotDTOSchema = z
  .object({
    binding: LocalVaultBindingClientDTOSchema,
    health: LocalVaultHealthDTOSchema,
  })
  .strict();
export type LocalVaultBindingSnapshotDTO = z.infer<typeof LocalVaultBindingSnapshotDTOSchema>;

// Residual 795: select vault Req dual retired — sole ReqSchema + z.infer.
export const SelectLocalVaultReqSchema = z.object({
  /** Optional picker starting point. The renderer cannot bind an arbitrary path directly. */
  suggestedPath: z.string().optional(),
});
export type SelectLocalVaultReq = z.infer<typeof SelectLocalVaultReqSchema>;

export const LocalVaultNoteSummaryDTOSchema = z.object({
  relativePath: z.string(),
  knowledgeDocumentId: KnowledgeDocumentIdSchema.nullable(),
  title: z.string(),
  excerpt: z.string(),
  contentHash: z.string(),
  aliases: z.array(z.string()),
  tags: z.array(z.string()),
  outgoingLinks: z.array(z.string()),
  size: z.number(),
  updatedAt: z.number(),
});
export type LocalVaultNoteSummaryDTO = z.infer<typeof LocalVaultNoteSummaryDTOSchema>;

export const LocalVaultNoteDTOSchema = LocalVaultNoteSummaryDTOSchema.extend({
  contentMarkdown: z.string(),
  frontmatter: z.record(z.string(), z.unknown()),
});
export type LocalVaultNoteDTO = z.infer<typeof LocalVaultNoteDTOSchema>;

/**
 * Read result the Knowledge capability returns to a plugin.
 *
 * A plugin has no access to the Vault binding, so the owner read resolves the
 * complete `documentRef` (space + document) next to the note bytes and source
 * path. That is the reference the plugin cites; `relativePath` is the source.
 */
export const KnowledgeNoteReadResSchema = LocalVaultNoteDTOSchema.extend({
  documentRef: KnowledgeDocumentRefSchema,
});
export type KnowledgeNoteReadRes = z.infer<typeof KnowledgeNoteReadResSchema>;

// Residual 793: scan Res dual retired — sole ResSchema + z.infer.
export const ScanLocalVaultResSchema = z.object({
  binding: LocalVaultBindingClientDTOSchema,
  health: LocalVaultHealthDTOSchema,
  notes: z.array(LocalVaultNoteSummaryDTOSchema),
  scannedAt: z.number(),
});
export type ScanLocalVaultRes = z.infer<typeof ScanLocalVaultResSchema>;

// Residual 795: read note Req dual retired — sole ReqSchema + z.infer.
export const ReadLocalVaultNoteReqSchema = z.object({
  relativePath: z.string(),
});
export type ReadLocalVaultNoteReq = z.infer<typeof ReadLocalVaultNoteReqSchema>;

export type ReadLocalVaultNoteRes = LocalVaultNoteDTO;

// Residual 795: search vault Req dual retired — sole ReqSchema + z.infer.
export const SearchLocalVaultReqSchema = z.object({
  query: z.string(),
  limit: z.number().optional(),
});
export type SearchLocalVaultReq = z.infer<typeof SearchLocalVaultReqSchema>;

export const LocalVaultSearchMatchDTOSchema = z.object({
  lineNumber: z.number(),
  lineContent: z.string(),
  startIndex: z.number(),
  endIndex: z.number(),
});
export type LocalVaultSearchMatchDTO = z.infer<typeof LocalVaultSearchMatchDTOSchema>;

export const LocalVaultSearchResultDTOSchema = z.object({
  note: LocalVaultNoteSummaryDTOSchema,
  matches: z.array(LocalVaultSearchMatchDTOSchema),
});
export type LocalVaultSearchResultDTO = z.infer<typeof LocalVaultSearchResultDTOSchema>;

// Residual 793: search Res dual retired — sole ResSchema + z.infer.
export const SearchLocalVaultResSchema = z.object({
  query: z.string(),
  results: z.array(LocalVaultSearchResultDTOSchema),
});
export type SearchLocalVaultRes = z.infer<typeof SearchLocalVaultResSchema>;

// Residual 795: open-in-obsidian req dual retired — sole ReqSchema + z.infer.
export const OpenLocalVaultInObsidianReqSchema = z.object({
  relativePath: z.string().optional(),
});
export type OpenLocalVaultInObsidianReq = z.infer<typeof OpenLocalVaultInObsidianReqSchema>;

// Residual 795: confirmed write req dual retired — sole ReqSchema + z.infer.
export const ConfirmedLocalVaultWriteReqSchema = z.object({
  /** Binding the user approved; a reviewed create never lands in another Vault. */
  expectedBindingId: z.string().min(1),
  relativePath: z.string(),
  knowledgeDocumentId: KnowledgeDocumentIdSchema,
  contentMarkdown: z.string(),
  proposalId: z.string(),
  proposalRevision: z.number(),
  requestId: z.string(),
});
export type ConfirmedLocalVaultWriteReq = z.infer<typeof ConfirmedLocalVaultWriteReqSchema>;

// Residual 793: confirmed write Res dual retired — sole ResSchema + z.infer.
export const ConfirmedLocalVaultWriteResSchema = z.object({
  bindingId: z.string().min(1),
  note: LocalVaultNoteDTOSchema,
  created: z.boolean(),
});
export type ConfirmedLocalVaultWriteRes = z.infer<typeof ConfirmedLocalVaultWriteResSchema>;

const directWriteBase = {
  /** Binding captured when the write was authorized; never an implicit current one. */
  expectedBindingId: z.string().min(1),
  relativePath: z.string(),
  contentMarkdown: z.string(),
  /** Stable idempotency key; a replay with the same content is a no-op. */
  requestId: z.string().min(1),
};

/**
 * Direct agent write into the currently selected Vault.
 *
 * A create carries the authorization-time binding and never an identity: the
 * Repository owner mints a whole-Vault-unique `memoflow_id`.
 *
 * An update carries the complete reference observed by the preceding read —
 * binding, path, document identity and content hash. The owner rejects the
 * write when any part moved, and the body may not introduce or rewrite the
 * stable identity; `memoflow_id` belongs to the owner alone.
 */
export const LocalVaultNoteWriteReqSchema = z.discriminatedUnion('operation', [
  z
    .object({
      operation: z.literal('create'),
      ...directWriteBase,
    })
    .strict(),
  z
    .object({
      operation: z.literal('update'),
      ...directWriteBase,
      /** sha256 of the exact file bytes the writer observed before editing. */
      expectedContentHash: z.string().regex(/^[a-f0-9]{64}$/),
      /** Identity returned by that same read; `null` for an unmanaged Markdown file. */
      expectedDocumentId: KnowledgeDocumentIdSchema.nullable(),
    })
    .strict(),
]);
export type LocalVaultNoteWriteReq = z.infer<typeof LocalVaultNoteWriteReqSchema>;

export const LocalVaultNoteWriteResSchema = z.object({
  bindingId: z.string().min(1),
  note: LocalVaultNoteDTOSchema,
  created: z.boolean(),
});
export type LocalVaultNoteWriteRes = z.infer<typeof LocalVaultNoteWriteResSchema>;

/**
 * A generated report saved as a Knowledge note through the owner write chain.
 *
 * `requestId` is the public idempotency key: replaying the same report returns
 * the existing note instead of creating a duplicate. The writer derives the
 * stable document identity from it, so the caller never mints handles.
 */
export const KnowledgeReportSaveReqSchema = z.object({
  title: z.string().trim().min(1).max(200),
  contentMarkdown: z.string().min(1),
  /** Optional Vault-relative `.md` path; defaults to `notes/<title>.md`. */
  relativePath: z.string().min(1).optional(),
  requestId: z.string().min(1),
});
export type KnowledgeReportSaveReq = z.infer<typeof KnowledgeReportSaveReqSchema>;

/** Successful MemoFlow deliveries into the currently selected Vault. */
export const LocalVaultWriteReceiptSchema = z.object({
  documentId: KnowledgeDocumentIdSchema,
  title: z.string(),
  relativePath: z.string(),
  createdAt: z.number(),
});
export type LocalVaultWriteReceipt = z.infer<typeof LocalVaultWriteReceiptSchema>;

/** Read-only Git observation, scoped to the currently selected local Vault. */
export const LocalVaultGitChangeSchema = z.object({
  relativePath: z.string(),
  previousPath: z.string().optional(),
  status: z.enum(['added', 'modified', 'deleted', 'renamed', 'conflicted']),
});
export type LocalVaultGitChange = z.infer<typeof LocalVaultGitChangeSchema>;
export const LocalVaultGitChangesSchema = z.object({
  bindingId: LocalVaultBindingClientDTOSchema.shape.id,
  state: z.enum(['ready', 'not-repository', 'unavailable']),
  changes: z.array(LocalVaultGitChangeSchema),
  observedAt: z.number(),
});
export type LocalVaultGitChanges = z.infer<typeof LocalVaultGitChangesSchema>;
