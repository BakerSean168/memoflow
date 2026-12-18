/**
 * Desktop local-agent tool host: the single MemoFlow MCP server that native
 * Agent runs and external persistent clients share.
 *
 * This module is the public facade of the host. Importers keep this one stable
 * entry point; the implementation is split by responsibility in this
 * directory:
 *
 * - `local-agent-tools-domains.ts` — optional domain seams and port shims
 *   (notification/schedule read binding, owner-result unwrapping)
 * - `local-agent-tools-read-ports.ts` — owner read ports for goals, tasks,
 *   routines, relations, notifications and schedules
 * - `local-agent-tools-write-ports.ts` — the `GatewayWritePort`, mutation
 *   authorities and owner write adapters
 * - `local-agent-tools-read-tools.ts` — shared gateway read registration and
 *   the authorized read-call adapter
 * - `local-agent-tools-write-call.ts` — the authorized write-call adapter and
 *   owner failure-code normalization
 * - `local-agent-tools-draft-tools.ts` — Task/Goal owner draft review tools
 * - `local-agent-tools-knowledge-tools.ts` — Vault search/read, note binding
 *   and direct native note writes
 * - `local-agent-tools-panel-tools.ts` — Goal panel tools over the native
 *   panel bridge
 * - `local-agent-tools-surface.ts` — assembles every surface onto one server
 *
 * `createDesktopLocalAgentTools` stays the composition entry point used by
 * `compose-ai.ts`; `LocalAgentToolBridge` owns transport, permissions, audit
 * and the grant lifecycle.
 */
import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import type { UserTimeContextPort } from '@memoflow/time';
import type { IKnowledgeSourcePort } from '@memoflow/ai/ports';
import {
  LocalAgentRepository,
  LocalAgentToolBridge,
  LocalMcpClientRepository,
  LocalGatewayAuditRepository,
  PermissionLocalRepository,
  type LocalToolContext,
} from '@memoflow/ai';
import type { IDesktopNativePanelBridge } from './desktop-native-panel-bridge';
import type { DesktopLocalAgentToolsDomains } from './local-agent-tools-domains';
import { createLocalAgentOwnerReadPorts } from './local-agent-tools-read-ports';
import { createLocalWriteCall } from './local-agent-tools-write-call';
import { registerDesktopToolSurface } from './local-agent-tools-surface';

export type { DesktopLocalAgentToolsDomains } from './local-agent-tools-domains';
export { createLocalWriteCall } from './local-agent-tools-write-call';

/** Native-session authentication stays local; owner tool contracts match hosted MCP. */
export function createDesktopLocalAgentTools(
  db: IElectronDatabase,
  store: LocalAgentRepository,
  isActive: () => boolean,
  time: UserTimeContextPort,
  knowledge?: IKnowledgeSourcePort,
  panelBridge?: IDesktopNativePanelBridge,
  mcp?: { clients: LocalMcpClientRepository; discoveryPath?: string },
  domains?: DesktopLocalAgentToolsDomains,
) {
  const reads = createLocalAgentOwnerReadPorts(db, time, domains);
  return new LocalAgentToolBridge({
    store,
    permissions: new PermissionLocalRepository(db),
    isActive,
    clients: mcp?.clients,
    audit: new LocalGatewayAuditRepository(db),
    discoveryPath: mcp?.discoveryPath,
    onRevokeGrant(grantInput) {
      panelBridge?.releaseAllForRun?.(grantInput.conversationId, grantInput.runId);
    },
    async registerTools(server, context: LocalToolContext) {
      // The bridge awaits this hook before it serves the session, so the whole
      // tool surface must be registered here: an un-awaited surface would let
      // the transport dispatch a request against a half-registered server.
      await registerDesktopToolSurface(server, context, {
        db,
        time,
        knowledge,
        panelBridge,
        domains,
        reads,
        writeCall: createLocalWriteCall(context),
      });
    },
  });
}
