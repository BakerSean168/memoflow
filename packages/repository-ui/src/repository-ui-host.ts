import type { Component, InjectionKey } from 'vue';
import type { QueryKey } from '@tanstack/vue-query';
import type { KnowledgeDocumentRef } from '@memoflow/repository-contracts';
import type { RepositoryClientPort } from '@memoflow/repository-client';
import type { ElectronBridge } from '@memoflow/desktop-contracts';
import type { PlatformRendererHost, PlatformServerStateRuntime } from '@memoflow/ui-host-contracts';

/** Panel transition status; single declaration lives in the platform contract. */
export type { PanelSurfaceStatus } from '@memoflow/ui-host-contracts';
/** Panel width shape; single declaration lives in the platform contract. */
export type { PanelWidthContext, PanelWidthTier } from '@memoflow/ui-host-contracts';

/**
 * Renderer composition dependencies. Platform capabilities come from
 * {@link PlatformRendererHost}; this port only declares the Repository slots.
 */
export interface KnowledgeBusinessLink {
  documentId: string;
  subjectType: 'goal' | 'task' | 'external';
  /** Goal/Task id, or `pluginId/datasetId/objectType/objectId` for a plugin object. */
  subjectId: string;
  /** Current title, or the original reference for a tombstone. */
  title: string;
  /** `missing` keeps a Goal/Task edge visible after its owner can no longer be read. */
  state: 'resolved' | 'missing';
  reason: 'goal-not-found' | 'task-not-found' | null;
}

/**
 * Structured, desensitized read failure. Stage names the request that failed and
 * `code` carries the transport error code (or error type), never user content.
 */
export interface KnowledgeLinkFailure {
  stage: 'relations' | 'goal-title' | 'read';
  code: string;
  documentId?: string;
  subjectId?: string;
}

/** Read outcome for a batch of stable document refs; `links` holds every confirmed link. */
export interface KnowledgeBusinessLinks {
  links: KnowledgeBusinessLink[];
  failures: KnowledgeLinkFailure[];
}

export interface RepositoryUiHost extends PlatformRendererHost {
  REPOSITORY_SERVICE_KEY: InjectionKey<RepositoryClientPort>;
  DESKTOP_BRIDGE_KEY: InjectionKey<ElectronBridge>;
  SERVER_STATE_RUNTIME_KEY: InjectionKey<PlatformServerStateRuntime>;
  SERVER_STATE_IDENTITY_SCOPE_KEY: InjectionKey<() => string>;
  components: {
    CapsulePreviewHeader: Component;
    CapsulePreviewState: Component;
    ModuleHeader: Component;
    ProductSingleSelectFilter: Component;
    ProductPopoverSurface: Component;
    ProductSurfaceHeader: Component;
    ProductSurfaceState: Component;
    ProductDialogShell: Component;
    ProductSheetSurface: Component;
  };
  useKnowledgeBusinessLinks(): (
    documents: KnowledgeDocumentRef[],
  ) => Promise<KnowledgeBusinessLinks>;
  stripMarkdownFrontmatter(source: string): string;
  renderSafeMarkdown(source: string): string;
  recentKnowledgeQueryKeys: {
    all: readonly unknown[];
    identity?(identityScope: string): QueryKey;
    list?(identityScope: string, query?: unknown): QueryKey;
    recent(identityScope: string, source: string, limit: number): QueryKey;
  };
  RECENT_KNOWLEDGE_STALE_TIME_MS: number;
}

// Bound once in the renderer composition root. Holds no user state: every function
// still consults the host's existing DI, i18n, time and cache owners.
export let repositoryUiHost: RepositoryUiHost;
export function bindRepositoryUiHost(host: RepositoryUiHost): void {
  repositoryUiHost = host;
}
