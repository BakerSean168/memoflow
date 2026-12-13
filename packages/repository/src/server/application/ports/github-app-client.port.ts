import type { GitHubInstallationRepositoryDTO } from '@memoflow/repository-contracts';

export type GitHubAppClientFailure =
  | { readonly kind: 'not_found' }
  | { readonly kind: 'unauthorized' }
  | { readonly kind: 'payload_too_large' }
  | { readonly kind: 'conflict' }
  | { readonly kind: 'rate_limited'; readonly retryAfterMs?: number }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'invalid_response' };

/** Provider-neutral failure emitted by the GitHub capability adapter. */
export class GitHubAppClientFailureError extends Error {
  constructor(
    readonly failure: GitHubAppClientFailure,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message);
    if (options?.cause !== undefined) Object.assign(this, { cause: options.cause });
    this.name = 'GitHubAppClientFailureError';
  }
}

export interface GitHubAppInstallationInventory {
  installationId: string;
  accountId: string;
  contentsPermission: 'read' | 'write' | 'none';
  suspended: boolean;
  repositories: GitHubInstallationRepositoryDTO[];
}

export interface GitHubInstallationAccessToken {
  token: string;
  expiresAt: number;
}

export interface GitHubRepositorySnapshot {
  repositoryId: string;
  defaultBranch: string;
  empty: boolean;
  headSha: string | null;
}

/**
 * One Markdown change reported by the provider.
 *
 * The union is discriminated by `status` so that an empty document body can
 * never be confused with a body that is missing:
 *
 * - a removal carries no body at all (`markdownContent` is `null`);
 * - every other change carries the body verbatim, and an empty string is a
 *   real, empty document body — not an absent one.
 *
 * A body the provider could not deliver is not representable here on purpose:
 * the adapter escalates to a full snapshot instead of reporting a partial
 * change set that a caller would mistake for a complete one.
 */
export type GitHubMarkdownChange =
  | {
      status: 'removed';
      relativePath: string;
      previousPath?: string;
      blobSha: null;
      markdownContent: null;
    }
  | {
      status: 'added' | 'modified' | 'renamed';
      relativePath: string;
      previousPath?: string;
      blobSha: string;
      markdownContent: string;
    };

/** One attachment change reported by the provider, discriminated like the Markdown change. */
export type GitHubAttachmentChange =
  | {
      status: 'removed';
      relativePath: string;
      previousPath?: string;
      blobSha: null;
      byteSize: null;
      mediaType: string;
    }
  | {
      status: 'added' | 'modified' | 'renamed';
      relativePath: string;
      previousPath?: string;
      blobSha: string;
      byteSize: number | null;
      mediaType: string;
    };

export interface GitHubMarkdownChanges {
  commitSha: string;
  changes: GitHubMarkdownChange[];
  attachmentChanges?: GitHubAttachmentChange[];
  requiresFullSnapshot: boolean;
}

export interface GitHubMarkdownSnapshot {
  commitSha: string;
  files: Array<{ relativePath: string; blobSha: string; markdownContent: string }>;
  attachments?: Array<{
    relativePath: string;
    blobSha: string;
    byteSize: number | null;
    mediaType: string;
  }>;
}

export interface GitHubBlobContent {
  blobSha: string;
  byteSize: number;
  bytes: Uint8Array;
}

export interface IGitHubAppClient {
  /** Discover an already-installed copy of this App for a verified GitHub account. */
  findInstallationForAccount?(
    accountId: string,
  ): Promise<{ installationId: string; accountId: string } | null>;
  getInstallationInventory(installationId: string): Promise<GitHubAppInstallationInventory>;
  getRepositorySnapshot(
    installationId: string,
    repository: GitHubInstallationRepositoryDTO,
  ): Promise<GitHubRepositorySnapshot>;
  getMarkdownChanges(
    installationId: string,
    repository: GitHubInstallationRepositoryDTO,
    beforeSha: string | null,
    afterSha: string,
  ): Promise<GitHubMarkdownChanges>;
  getFullMarkdownSnapshot(
    installationId: string,
    repository: GitHubInstallationRepositoryDTO,
    commitSha: string,
  ): Promise<GitHubMarkdownSnapshot>;
  getBlob(
    installationId: string,
    repository: GitHubInstallationRepositoryDTO,
    blobSha: string,
    maxBytes: number,
  ): Promise<GitHubBlobContent>;
  createInstallationAccessToken(
    installationId: string,
    repositoryId?: string,
  ): Promise<GitHubInstallationAccessToken>;
}
