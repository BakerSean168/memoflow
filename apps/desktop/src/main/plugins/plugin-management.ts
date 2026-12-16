import {
  isHostCard,
  PLUGIN_MANAGEMENT_ERROR_MESSAGES,
  PluginManagementGrantsRequestSchema,
  PluginManagementInstallRequestSchema,
  PluginManagementListRequestSchema,
  PluginManagementPluginRequestSchema,
  type PluginGrantSet,
  type PluginManagementCommandResponse,
  type PluginManagementErrorCode,
  type PluginManagementListResponse,
  type PluginManagementSummary,
  type PluginPageEntry,
} from '@memoflow/plugin-contracts';
import {
  pluginDesiredEnabled,
  type PluginInstallation,
  type PluginRegistry,
} from './plugin-registry';
import type { PluginRuntimeSupervisor } from './plugin-runtime-supervisor';

export interface PluginManagementServiceDeps {
  readonly registry: Pick<PluginRegistry, 'installations' | 'grantSetFor' | 'saveGrants'>;
  readonly supervisor: Pick<
    PluginRuntimeSupervisor,
    'enable' | 'disable' | 'uninstall' | 'install' | 'update'
  >;
}

const failure = (code: PluginManagementErrorCode): PluginManagementCommandResponse => ({
  ok: false,
  error: { code, message: PLUGIN_MANAGEMENT_ERROR_MESSAGES[code] },
});

const listFailure = (code: PluginManagementErrorCode): PluginManagementListResponse => ({
  ok: false,
  error: { code, message: PLUGIN_MANAGEMENT_ERROR_MESSAGES[code] },
});

/** Human-readable page labels; page records are plugin-authored and opaque. */
function pageLabels(installation: PluginInstallation): string[] {
  if (!installation.manifest.ui) return [];
  return installation.manifest.contributes.pages.map((page, index) => {
    for (const key of ['path', 'id', 'title', 'name']) {
      const value = page[key];
      if (typeof value === 'string' && value.length > 0) return value;
    }
    return `page-${index + 1}`;
  });
}

function pageString(page: Record<string, unknown>, key: string): string | undefined {
  const value = page[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Only the host plugin-page namespace may become a navigation target: it keeps
 * entries resolvable to the sandbox host view and stops a manifest from
 * pointing the shell at a module or an external URL.
 */
function pageRoute(value: string | undefined): string | null {
  if (!value || !value.startsWith('/plugins/')) return null;
  const segments = value.split('/').slice(1);
  if (segments.some((segment) => segment === '.' || segment === '..')) return null;
  return value;
}

/**
 * Structured page contributions for shell navigation. Titles follow the same
 * fallback order as `pageLabels`, but prefer the authored `title`; `path` stays
 * nullable so the renderer can derive a canonical plugin route when the plugin
 * did not declare one.
 */
function pageEntries(installation: PluginInstallation): PluginPageEntry[] {
  if (!installation.manifest.ui) return [];
  return installation.manifest.contributes.pages.map((page, index) => {
    const fallback = `page-${index + 1}`;
    const path = pageString(page, 'path');
    return {
      id: pageString(page, 'id') ?? fallback,
      title:
        pageString(page, 'title') ??
        path ??
        pageString(page, 'id') ??
        pageString(page, 'name') ??
        fallback,
      path: pageRoute(path),
    };
  });
}

function summary(
  installation: PluginInstallation,
  grants: PluginGrantSet,
): PluginManagementSummary {
  return {
    id: installation.manifest.id,
    name: installation.manifest.name,
    version: installation.manifest.version,
    state: installation.state,
    desiredEnabled: pluginDesiredEnabled(installation),
    startFailed: installation.startFailed ?? false,
    imports: [...installation.manifest.capabilities.imports],
    exports: [...installation.manifest.capabilities.exports],
    grants: { imports: [...grants.imports], exports: [...grants.exports] },
    pages: pageLabels(installation),
    pageEntries: pageEntries(installation),
    cards: installation.manifest.contributes.cards.filter(isHostCard).map((card) => ({
      id: card.id,
      surface: card.surface,
      kind: card.kind,
    })),
  };
}

function errorCode(error: unknown): PluginManagementErrorCode {
  const message = error instanceof Error ? error.message : '';
  switch (message) {
    case 'NOT_INSTALLED':
    case 'CONFLICT':
    case 'INVALID_STATE':
    case 'GRANT_NOT_DECLARED':
      return message;
    default:
      return 'INTERNAL';
  }
}

/**
 * Main-process face of the host plugin manager. The supervisor keeps the
 * lifecycle rules; this service only validates wire payloads, projects a row
 * and maps supervisor/registry errors to the closed IPC code set.
 */
export function createPluginManagementService(deps: PluginManagementServiceDeps) {
  function readSummary(pluginId: string): PluginManagementSummary | undefined {
    const installation = deps.registry.installations.get(pluginId);
    if (!installation) return undefined;
    return summary(installation, deps.registry.grantSetFor(pluginId));
  }

  function listRequest(payload: unknown): PluginManagementListResponse {
    const parsed = PluginManagementListRequestSchema.safeParse(payload ?? {});
    if (!parsed.success) return listFailure('INVALID_REQUEST');
    const plugins: PluginManagementSummary[] = [];
    for (const [pluginId, installation] of deps.registry.installations) {
      plugins.push(summary(installation, deps.registry.grantSetFor(pluginId)));
    }
    return { ok: true, plugins };
  }

  async function command(
    action: 'enable' | 'disable' | 'uninstall',
    payload: unknown,
  ): Promise<PluginManagementCommandResponse> {
    const parsed = PluginManagementPluginRequestSchema.safeParse(payload);
    if (!parsed.success) return failure('INVALID_REQUEST');
    try {
      await deps.supervisor[action](parsed.data.pluginId);
      return { ok: true };
    } catch (error) {
      return failure(errorCode(error));
    }
  }

  async function writeGrantsRequest(payload: unknown): Promise<PluginManagementCommandResponse> {
    const parsed = PluginManagementGrantsRequestSchema.safeParse(payload);
    if (!parsed.success) return failure('INVALID_REQUEST');
    try {
      await deps.registry.saveGrants(parsed.data.pluginId, parsed.data.grants);
      return { ok: true };
    } catch (error) {
      return failure(errorCode(error));
    }
  }

  return {
    async installRequest(payload: unknown) {
      const parsed = PluginManagementInstallRequestSchema.safeParse(payload);
      if (!parsed.success) return failure('INVALID_REQUEST');
      try {
        await deps.supervisor.install(parsed.data.source);
        return { ok: true as const };
      } catch (error) {
        const message = error instanceof Error ? error.message : 'INTERNAL';
        return { ok: false as const, error: { code: 'INSTALL_FAILED', message } };
      }
    },
    async updateRequest(payload: unknown) {
      const parsed = PluginManagementPluginRequestSchema.safeParse(payload);
      if (!parsed.success) return failure('INVALID_REQUEST');
      try {
        await deps.supervisor.update(parsed.data.pluginId);
        return { ok: true as const };
      } catch (error) {
        const message = error instanceof Error ? error.message : 'INTERNAL';
        return { ok: false as const, error: { code: 'UPDATE_FAILED', message } };
      }
    },
    readSummary,
    listRequest,
    enableRequest: (payload: unknown) => command('enable', payload),
    disableRequest: (payload: unknown) => command('disable', payload),
    uninstallRequest: (payload: unknown) => command('uninstall', payload),
    writeGrantsRequest,
  };
}

export type PluginManagementService = ReturnType<typeof createPluginManagementService>;
