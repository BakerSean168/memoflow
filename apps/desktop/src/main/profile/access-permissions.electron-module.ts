/**
 * Trusted settings channel for Apps & Permissions (#1993).
 *
 * The renderer's `LocalAgentClient` reaches its host-only data through
 * `AIChannels.LOCAL_AGENT`. This module registers that single handler for the
 * active Profile and routes the permission commands to the shared policy
 * service (`createAccessSettingsService`), which is backed by the real
 * `PermissionLocalRepository` — no second policy exists.
 *
 * Only the profile's own owner identity may read or change policy: the
 * authenticated context resolves the owner and the handler never accepts an
 * owner from the payload. The handler returns the Result envelope expected by
 * the renderer client and never includes tokens, prompts, request bodies or
 * note content.
 */
import { ipcMain } from 'electron';
import { AIChannels } from '@memoflow/desktop-contracts';
import { createAuthenticatedIpcWrapper } from '@memoflow/host-runtime/electron-ipc';
import {
  LocalAgentClientCommandSchema,
  PermissionSnapshotSchema,
  type LocalMcpServiceState,
} from '@memoflow/ai-contracts';
import { fail, ok, type IpcResult } from '@memoflow/transport-contracts/result';
import { PermissionRevisionConflictError, PermissionStorageInvalidError } from '@memoflow/ai';
import type { IElectronModule, IElectronModuleContext } from '@memoflow/desktop-contracts';
import {
  LocalExternalBusinessAccessSwitch,
  createAccessSettingsService,
  type AccessSettingsService,
} from '../security/access-settings';

const withAuthenticatedValue = createAuthenticatedIpcWrapper({
  unexpectedErrorCode: 'INTERNAL_ERROR',
  unexpectedErrorMessage: 'Access settings operation failed',
});

/** Read-only view of the managed T3 MCP service for the settings page. */
export interface McpServiceSnapshot {
  readonly state: 'starting' | 'ready' | 'stopped';
  readonly httpBaseUrl: string | null;
}

export interface AccessPermissionsModuleOptions {
  /** Real managed-T3 state; never starts the service just to answer. */
  readonly readT3Service?: () => McpServiceSnapshot;
}

export function createAccessPermissionsElectronModule(
  options: AccessPermissionsModuleOptions = {},
): IElectronModule {
  const readT3Service = options.readT3Service ?? (() => ({ state: 'stopped', httpBaseUrl: null }));
  let moduleContext: IElectronModuleContext | null = null;
  let registered = false;
  // The Profile owner is stable for the lifetime of an activated Profile; the
  // cache keeps the per-owner repository/switch tables from being recreated.
  const services = new Map<string, AccessSettingsService>();

  function serviceFor(identityId: string): AccessSettingsService {
    if (!moduleContext) throw new Error('Access permissions module is not registered');
    let cached = services.get(identityId);
    if (!cached) {
      cached = createAccessSettingsService({
        db: moduleContext.db,
        identityId,
        externalBusiness: new LocalExternalBusinessAccessSwitch(moduleContext.db),
      });
      services.set(identityId, cached);
    }
    return cached;
  }

  async function mcpServiceState(identityId: string): Promise<LocalMcpServiceState> {
    const service = serviceFor(identityId);
    const snapshot = readT3Service();
    const endpoint =
      snapshot.state === 'ready' && snapshot.httpBaseUrl
        ? { url: `${snapshot.httpBaseUrl}/mcp`, discoveryPath: null }
        : null;
    return {
      serviceState: snapshot.state,
      endpoint,
      externalBusinessAllowed: await service.externalBusinessAllowed(),
    };
  }

  return {
    name: 'AccessPermissions',
    register(context: IElectronModuleContext) {
      if (registered) throw new Error('AccessPermissionsModule may only register once');
      registered = true;
      moduleContext = context;
      ipcMain.handle(AIChannels.LOCAL_AGENT, (_event, raw: unknown) =>
        withAuthenticatedValue(context, async (requestContext): Promise<IpcResult<unknown>> => {
          const command = LocalAgentClientCommandSchema.safeParse(raw);
          if (!command.success) {
            return fail({ code: 'VALIDATION_ERROR', message: 'Invalid local agent request' });
          }
          const access = serviceFor(requestContext.identityId);
          const input = command.data;
          try {
            switch (input.action) {
              case 'permissions': {
                const snapshot = await access.executeCommand(input.command);
                return ok(PermissionSnapshotSchema.parse(snapshot));
              }
              case 'mcp_endpoint': {
                const state = await mcpServiceState(requestContext.identityId);
                return ok(state.endpoint);
              }
              case 'mcp_service_state':
                return ok(await mcpServiceState(requestContext.identityId));
              case 'set_mcp_service_settings': {
                await access.setExternalBusinessAllowed(input.settings.externalBusinessAllowed);
                return ok(await mcpServiceState(requestContext.identityId));
              }
              case 'access_overview':
                return ok(await access.readOverview());
              case 'permission_audit':
                return ok(await access.readAudit(input.limit));
              case 'list_gateway_audit':
                if (!access.listGatewayAudit) return ok([]);
                return ok(await access.listGatewayAudit(input.limit));
              default:
                return fail({
                  code: 'VALIDATION_ERROR',
                  message: `Unsupported local agent action: ${input.action}`,
                });
            }
          } catch (error) {
            if (error instanceof PermissionRevisionConflictError) {
              return fail({
                code: 'CONFLICT',
                message: 'Permission settings changed. Reload and retry.',
              });
            }
            if (error instanceof PermissionStorageInvalidError) {
              return fail({
                code: 'INTERNAL_ERROR',
                message: 'Invalid permission data. Restore or repair the permission settings.',
              });
            }
            throw error;
          }
        }),
      );
    },
    destroy() {
      if (registered) ipcMain.removeHandler(AIChannels.LOCAL_AGENT);
      registered = false;
      moduleContext = null;
      services.clear();
    },
  };
}
