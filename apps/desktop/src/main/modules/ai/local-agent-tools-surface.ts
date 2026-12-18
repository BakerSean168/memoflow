/**
 * Tool-surface assembly for the Desktop local-agent host.
 *
 * One MemoFlow MCP server carries every local tool. Registration order is
 * stable and each surface is gated by the same rule: absent domain seam means
 * absent tool, never a weaker check. `registerDesktopToolSurface` is called by
 * the bridge with the authenticated `LocalToolContext` of the current run or
 * external client.
 */
import type { McpServer } from '@modelcontextprotocol/server';
import { registerLocalConversationReadTools, type LocalToolContext } from '@memoflow/ai';
import type { IKnowledgeSourcePort } from '@memoflow/ai/ports';
import {
  registerWorkflowGuides,
  registerWriteTools,
  registerGoalPlanTools,
  type ReadToolCall,
} from '@memoflow/agent-gateway/server';
import type { UserTimeContextPort } from '@memoflow/time';
import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import type { IDesktopNativePanelBridge } from './desktop-native-panel-bridge';
import { registerContextTools } from '../../plugins/plugin-mcp-aggregation';
import { registerGoalPanelPresentation } from './present-goal-panel';
import type { DesktopLocalAgentToolsDomains } from './local-agent-tools-domains';
import { registerKnowledgeTools } from './local-agent-tools-knowledge-tools';
import { registerOwnerDraftTools } from './local-agent-tools-draft-tools';
import { registerGoalPanelTools } from './local-agent-tools-panel-tools';
import { registerGatewayReadTools } from './local-agent-tools-read-tools';
import { createLocalAgentWritePorts } from './local-agent-tools-write-ports';
import type { LocalAgentOwnerReadPorts } from './local-agent-tools-read-ports';

export interface ToolSurfaceOptions {
  readonly db: IElectronDatabase;
  readonly time: UserTimeContextPort;
  readonly knowledge?: IKnowledgeSourcePort;
  readonly panelBridge?: IDesktopNativePanelBridge;
  readonly domains?: DesktopLocalAgentToolsDomains;
  readonly reads: LocalAgentOwnerReadPorts;
  readonly writeCall: ReadToolCall;
}

export async function registerDesktopToolSurface(
  server: McpServer,
  context: LocalToolContext,
  options: ToolSurfaceOptions,
): Promise<void> {
  const { db, time, domains, knowledge, panelBridge, reads, writeCall } = options;
  const writePorts = createLocalAgentWritePorts({
    db,
    time,
    domains,
    reads,
    context,
    panelBridge,
  });
  domains?.pluginTools?.registerTools(server, context);
  if (domains?.context) {
    registerContextTools(
      server,
      context,
      domains.context.service,
      domains.context.readableDatasets,
    );
  }
  await registerWorkflowGuides(server);
  // External agents use the same versioned owner form and authorized submit path.
  if (panelBridge) registerGoalPanelPresentation(server, panelBridge, context);
  registerKnowledgeTools({
    server,
    context,
    knowledge,
    bindKnowledgeNote: domains?.bindKnowledgeNote,
    knowledgeNoteWrites: domains?.knowledgeNoteWrites,
    writeCall,
  });
  // Local AI sessions are read through the bounded projection only; the
  // provider credential and permission tables have no tool surface.
  registerLocalConversationReadTools(server, reads.assistantConversations, context);
  registerOwnerDraftTools({ server, context, ports: writePorts, writeCall });
  registerWriteTools(
    server,
    writePorts.writes,
    context,
    context.writeScopes,
    writePorts.writeAuthority,
    writeCall,
  );
  registerGoalPlanTools(server, {
    writes: writePorts.writes,
    context,
    authority: writePorts.writeAuthority,
    call: writeCall,
    signal: context.signal,
    deadlineAt: context.deadlineAt,
  });
  if (panelBridge) registerGoalPanelTools({ server, context, panelBridge });
  registerGatewayReadTools({ server, context, reads, domains });
}
