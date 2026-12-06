import {
  PLUGIN_MANAGEMENT_ERROR_MESSAGES,
  PluginManagementGrantsRequestSchema,
  PluginManagementListRequestSchema,
  PluginManagementPluginRequestSchema,
  type PluginGrantSet,
  type PluginManagementCommandResponse,
  type PluginManagementErrorCode,
  type PluginManagementListResponse,
  type PluginManagementSummary,
} from '@memoflow/plugin-contracts';
import type { PluginInstallation, PluginRegistry } from './plugin-registry';
import type { PluginRuntimeSupervisor } from './plugin-runtime-supervisor';

export interface PluginManagementServiceDeps {
  readonly registry: Pick<PluginRegistry, 'installations' | 'grantSetFor' | 'saveGrants'>;
  readonly supervisor: Pick<PluginRuntimeSupervisor, 'enable' | 'disable' | 'uninstall'>;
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
  return installation.manifest.contributes.pages.map((page, index) => {
    for (const key of ['path', 'id', 'title', 'name']) {
      const value = page[key];
      if (typeof value === 'string' && value.length > 0) return value;
    }
    return `page-${index + 1}`;
  });
}

function summary(
  installation: PluginInstallation,
  grants: PluginGrantSet,
): PluginManagementSummary {
  return {
    id: installation.manifest.id,
    version: installation.manifest.version,
    state: installation.state,
    imports: [...installation.manifest.capabilities.imports],
    exports: [...installation.manifest.capabilities.exports],
    grants: { imports: [...grants.imports], exports: [...grants.exports] },
    pages: pageLabels(installation),
    cards: installation.manifest.contributes.cards.map((card) => ({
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

  async function writeGrantsRequest(
    payload: unknown,
  ): Promise<PluginManagementCommandResponse> {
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
    readSummary,
    listRequest,
    enableRequest: (payload: unknown) => command('enable', payload),
    disableRequest: (payload: unknown) => command('disable', payload),
    uninstallRequest: (payload: unknown) => command('uninstall', payload),
    writeGrantsRequest,
  };
}

export type PluginManagementService = ReturnType<typeof createPluginManagementService>;
