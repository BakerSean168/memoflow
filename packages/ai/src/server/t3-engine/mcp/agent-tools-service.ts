// Adapted from pingdotgg/t3code (MIT) at baseline 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5; upstream path recorded in THIRD_PARTY_NOTICES.md.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  AgentToolsSettingsSnapshotSchema,
  type AgentMcpServers,
  type AgentToolsList,
  type AgentToolsSettingsPatch,
  type AgentToolsSettingsSnapshot,
  type McpGatewayServers,
  type McpServerIcons,
  type ThreadToolOverrides,
} from '@memoflow/ai-contracts';
import { discoverAgentMcpServers } from './agent-mcp-servers';
import { McpGatewayService } from './mcp-gateway';
import {
  commitMcpSecretChanges,
  materializeMcpSecrets,
  redactMcpSecrets,
  type McpSecretStorePort,
} from './mcp-server-secrets';
import type { McpProviderSessionTools } from './mcp-session';
import { listAgentTools, resolveAgentTools } from './resolve-agent-tools';

export interface AgentToolsServiceOptions {
  readonly storageDir: string;
  readonly secretStore: McpSecretStorePort;
  readonly onSettingsChanged?: (snapshot: AgentToolsSettingsSnapshot) => void;
}

const DEFAULT_SNAPSHOT: AgentToolsSettingsSnapshot = {
  mcpServers: {},
  disabledSkills: [],
  disabledAgentMcpServers: [],
  mcpGatewayEnabled: true,
  revision: 0,
};

export class AgentToolsService {
  private readonly filePath: string;
  private readonly secretStore: McpSecretStorePort;
  private readonly gateway = new McpGatewayService();
  private readonly onSettingsChanged?: (snapshot: AgentToolsSettingsSnapshot) => void;
  private cache: AgentToolsSettingsSnapshot | null = null;
  private writeChain = Promise.resolve();

  constructor(options: AgentToolsServiceOptions) {
    this.filePath = path.join(options.storageDir, 'agent-tools.json');
    this.secretStore = options.secretStore;
    this.onSettingsChanged = options.onSettingsChanged;
  }

  async getSettings(): Promise<AgentToolsSettingsSnapshot> {
    if (this.cache) return this.cache;
    try {
      const raw = await readFile(this.filePath, 'utf8');
      const parsed = AgentToolsSettingsSnapshotSchema.safeParse(JSON.parse(raw));
      if (parsed.success) {
        this.cache = redactMcpSecrets(parsed.data);
        return this.cache;
      }
    } catch {
      // First run or missing file: return default snapshot.
    }
    this.cache = DEFAULT_SNAPSHOT;
    return this.cache;
  }

  async updateSettings(patch: AgentToolsSettingsPatch): Promise<AgentToolsSettingsSnapshot> {
    const run = this.writeChain.then(async () => {
      const prev = await this.getSettings();
      const nextMcpServers = { ...prev.mcpServers };
      if (patch.mcpServers) {
        for (const [name, entry] of Object.entries(patch.mcpServers)) {
          if (entry === null) {
            delete nextMcpServers[name];
          } else {
            nextMcpServers[name] = entry;
          }
        }
      }
      const merged: AgentToolsSettingsSnapshot = {
        mcpServers: nextMcpServers,
        disabledSkills: patch.disabledSkills ?? prev.disabledSkills,
        disabledAgentMcpServers: patch.disabledAgentMcpServers ?? prev.disabledAgentMcpServers,
        mcpGatewayEnabled: patch.mcpGatewayEnabled ?? prev.mcpGatewayEnabled,
        revision: prev.revision + 1,
      };
      const redacted = await commitMcpSecretChanges(prev, merged, this.secretStore);
      await mkdir(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp`;
      await writeFile(tmp, JSON.stringify(redacted, null, 2), 'utf8');
      await rename(tmp, this.filePath);
      this.cache = redacted;
      this.gateway.policyChanged();
      this.onSettingsChanged?.(redacted);
      return redacted;
    });
    this.writeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async listAgentMcpServers(): Promise<AgentMcpServers> {
    return discoverAgentMcpServers();
  }

  async listTools(overrides?: ThreadToolOverrides): Promise<AgentToolsList> {
    const settings = await this.getSettings();
    return listAgentTools({ settings, overrides });
  }

  async resolveSessionTools(overrides?: ThreadToolOverrides): Promise<McpProviderSessionTools> {
    const settings = await this.getSettings();
    const materialized = await materializeMcpSecrets(settings, this.secretStore, {
      requireEnabledSecrets: true,
    });
    return resolveAgentTools(materialized, overrides);
  }

  async gatewayServers(): Promise<McpGatewayServers> {
    const settings = await this.getSettings();
    return this.gateway.listGatewayServers(settings);
  }

  async gatewaySignInStart(serverName: string): Promise<{ authorizationUrl: string }> {
    const settings = await this.getSettings();
    const materialized = await materializeMcpSecrets(settings, this.secretStore);
    const config = materialized.mcpServers[serverName];
    if (!config || config.transport.type !== 'http') {
      throw new Error(`HTTP MCP server "${serverName}" not found`);
    }
    return this.gateway.startSignIn(serverName, config.transport);
  }

  async gatewaySignInComplete(serverName: string, callbackUrl: string): Promise<void> {
    await this.gateway.completeSignIn(serverName, callbackUrl);
  }

  async gatewaySignOut(serverName: string): Promise<void> {
    this.gateway.signOut(serverName);
  }

  async serverIcons(): Promise<McpServerIcons> {
    return { icons: {} };
  }

  getGateway(): McpGatewayService {
    return this.gateway;
  }
}
