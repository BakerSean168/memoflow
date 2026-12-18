import CapsulePreviewHeader from '../shared/components/CapsulePreviewHeader.vue';
import CapsulePreviewState from '../shared/components/CapsulePreviewState.vue';
import ModuleHeader from '../components/shared/ModuleHeader.vue';
import ProductSingleSelectFilter from '../shared/components/ProductSingleSelectFilter.vue';
import ProductPopoverSurface from '../shared/components/ProductPopoverSurface.vue';
import { useKnowledgeBusinessLinks } from './use-knowledge-business-links';
import { REPOSITORY_UI_HOST_KEY, type RepositoryUiHost } from '@memoflow/repository-ui/host';
import type { App } from 'vue';
import ProductSurfaceHeader from '../shared/components/ProductSurfaceHeader.vue';
import ProductSurfaceState from '../shared/components/ProductSurfaceState.vue';
import ProductDialogShell from '../shared/components/ProductDialogShell.vue';
import ProductSheetSurface from '../shared/components/ProductSheetSurface.vue';
import { renderSafeMarkdown, stripMarkdownFrontmatter } from '../shared/utils/safe-markdown';
import {
  SERVER_STATE_IDENTITY_SCOPE_KEY,
  SERVER_STATE_RUNTIME_KEY,
} from '../platform/server-state';
import { recentKnowledgeQueryKeys } from '../platform/server-state/query-keys';
import { RECENT_KNOWLEDGE_STALE_TIME_MS } from '../platform/server-state/query-policy';
import { DESKTOP_BRIDGE_KEY, REPOSITORY_SERVICE_KEY } from './keys';
import { installPlatformRendererHost } from './platform-ui-host';

/** Build the Repository renderer host from the composition-root capabilities. */
export function createRepositoryUiHost(): RepositoryUiHost {
  return {
    ...installPlatformRendererHost(),
    REPOSITORY_SERVICE_KEY,
    DESKTOP_BRIDGE_KEY,
    SERVER_STATE_RUNTIME_KEY,
    SERVER_STATE_IDENTITY_SCOPE_KEY,
    components: {
      CapsulePreviewHeader,
      CapsulePreviewState,
      ModuleHeader,
      ProductSingleSelectFilter,
      ProductPopoverSurface,
      ProductSurfaceHeader,
      ProductSurfaceState,
      ProductDialogShell,
      ProductSheetSurface,
    },
    useKnowledgeBusinessLinks,
    stripMarkdownFrontmatter,
    renderSafeMarkdown,
    recentKnowledgeQueryKeys,
    RECENT_KNOWLEDGE_STALE_TIME_MS,
  };
}

/**
 * Provide the Repository host into the renderer's Vue provide/inject tree (#1677
 * 决策 2). Returns the created host so callers/tests can provide the same
 * instance without re-installing a module-level singleton.
 */
export function installRepositoryUiHost(app: App): RepositoryUiHost {
  const host = createRepositoryUiHost();
  app.provide(REPOSITORY_UI_HOST_KEY, host);
  return host;
}
