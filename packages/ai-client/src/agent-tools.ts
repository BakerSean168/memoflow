import { z } from 'zod';
import {
  AgentMcpServersSchema,
  AgentToolsCommandSchema,
  AgentToolsListSchema,
  AgentToolsSettingsSnapshotSchema,
  McpGatewayServersSchema,
  McpGatewaySignInStartResultSchema,
  McpServerIconsSchema,
  type AgentMcpServers,
  type AgentToolsCommand,
  type AgentToolsList,
  type AgentToolsSettingsPatch,
  type AgentToolsSettingsSnapshot,
  type McpGatewayServers,
  type McpGatewaySignInStartResult,
  type McpServerIcons,
} from '@memoflow/ai-contracts';
import { AIChannels } from '@memoflow/desktop-contracts';
import { unwrapOrThrowError } from '@memoflow/transport-contracts/result';
import type { IResultIpcClient } from '@memoflow/ipc-client';

export interface AgentToolsClient {
  getSettings(): Promise<AgentToolsSettingsSnapshot>;
  updateSettings(patch: AgentToolsSettingsPatch): Promise<AgentToolsSettingsSnapshot>;
  listAgentMcpServers(): Promise<AgentMcpServers>;
  listTools(conversationId?: string): Promise<AgentToolsList>;
  gatewayServers(): Promise<McpGatewayServers>;
  gatewaySignInStart(server: string): Promise<McpGatewaySignInStartResult>;
  gatewaySignInComplete(server: string, callbackUrl: string): Promise<void>;
  gatewaySignOut(server: string, removingFrom?: string | null): Promise<void>;
  serverIcons(): Promise<McpServerIcons>;
}

export function createAgentToolsIpcClient(ipc: IResultIpcClient): AgentToolsClient {
  async function invoke<T>(command: AgentToolsCommand, schema: z.ZodType<T>): Promise<T> {
    const result = await ipc.invoke<unknown>(
      AIChannels.AGENT_TOOLS,
      AgentToolsCommandSchema.parse(command),
    );
    return schema.parse(unwrapOrThrowError(result));
  }

  return {
    getSettings: () => invoke({ action: 'get_settings' }, AgentToolsSettingsSnapshotSchema),
    updateSettings: (patch) =>
      invoke({ action: 'update_settings', patch }, AgentToolsSettingsSnapshotSchema),
    listAgentMcpServers: () =>
      invoke({ action: 'list_agent_mcp_servers' }, AgentMcpServersSchema),
    listTools: (conversationId) =>
      invoke(
        { action: 'list_tools', ...(conversationId ? { conversationId } : {}) },
        AgentToolsListSchema,
      ),
    gatewayServers: () => invoke({ action: 'gateway_servers' }, McpGatewayServersSchema),
    gatewaySignInStart: (server) =>
      invoke({ action: 'gateway_sign_in_start', server }, McpGatewaySignInStartResultSchema),
    async gatewaySignInComplete(server, callbackUrl) {
      await invoke({ action: 'gateway_sign_in_complete', server, callbackUrl }, z.null());
    },
    async gatewaySignOut(server, removingFrom) {
      await invoke(
        {
          action: 'gateway_sign_out',
          server,
          ...(removingFrom !== undefined ? { removingFrom } : {}),
        },
        z.null(),
      );
    },
    serverIcons: () => invoke({ action: 'server_icons' }, McpServerIconsSchema),
  };
}
