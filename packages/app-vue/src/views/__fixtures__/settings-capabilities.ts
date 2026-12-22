import { onBeforeUnmount, provide, ref } from 'vue';
import { ok } from '@memoflow/transport-contracts/result';
import type {
  AgentInstance,
  AIProviderConfigClientDTO,
  LocalAgentConnection,
  LocalAgentStatus,
  PermissionCommand,
  PermissionSnapshot,
} from '@memoflow/ai-contracts';
import type {
  DesktopStartupPatch,
  DesktopStartupSnapshot,
  DesktopUpdateSnapshotDTO,
} from '@memoflow/desktop-contracts';
import { useSettingUiHost, type SettingComposerDefaultsPort } from '@memoflow/setting-ui/host';
import { DATA_PORTABILITY_SERVICE_KEY, MOBILE_PAIRING_SERVICE_KEY } from '../../di/keys';

/** In-memory capabilities for the full settings stories. No live service is contacted. */
export function provideSettingsCapabilities(): void {
  const settingHost = useSettingUiHost();
  const originalAi = settingHost.useAiFacade;
  const providers = ref<AIProviderConfigClientDTO[]>([]);
  let composerDefault: ReturnType<SettingComposerDefaultsPort['readNewSessionDefault']> = {
    enabled: false,
    selection: null,
  };
  const unavailableProvider = async (): Promise<never> => {
    throw new Error('This Storybook example uses local providers only.');
  };
  settingHost.useAiFacade = () => ({
    providers,
    loadProviders: async () => providers.value,
    loadProviderCatalog: async () => [],
    invalidateConfiguration: () => undefined,
    probeProviderConnection: unavailableProvider,
    probeProviderReplacement: unavailableProvider,
    testProviderOnboardingModel: unavailableProvider,
    commitProviderOnboarding: unavailableProvider,
    commitProviderReplacement: unavailableProvider,
    refreshProviderModels: unavailableProvider,
    updateProvider: async (id, request) => {
      const provider = providers.value.find((entry) => entry.id === id);
      if (!provider) throw new Error(`Provider ${id} is not part of this Storybook example.`);
      Object.assign(provider, request);
      return provider;
    },
    deleteProvider: async (id) => {
      providers.value = providers.value.filter((provider) => provider.id !== id);
    },
    setDefaultProvider: async (providerId) => {
      providers.value = providers.value.map((provider) => ({
        ...provider,
        isDefault: provider.id === providerId,
      }));
    },
    testProvider: async () => ({ ok: true, latencyMs: 0 }),
    composerDefaults: {
      readNewSessionDefault: () => composerDefault,
      writeNewSessionDefault: (value: typeof composerDefault) => {
        composerDefault = value;
      },
      readStickySelection: () => null,
    },
  });

  onBeforeUnmount(() => {
    settingHost.useAiFacade = originalAi;
  });

  let startup: DesktopStartupSnapshot = {
    autoLaunch: { available: true, enabled: true },
    startHidden: false,
    closeToTray: true,
  };
  provide(settingHost.DESKTOP_STARTUP_SERVICE_KEY, {
    get: async () => ok(structuredClone(startup)),
    update: async (patch: DesktopStartupPatch) => {
      startup = {
        ...startup,
        ...patch,
        autoLaunch: {
          ...startup.autoLaunch,
          enabled: patch.autoLaunch ?? startup.autoLaunch.enabled,
        },
      };
      return ok({ success: true, snapshot: structuredClone(startup) });
    },
    subscribe: () => () => undefined,
  });
  const updates: DesktopUpdateSnapshotDTO = {
    state: { type: 'idle', currentVersion: '0.23.0', lastCheckedAt: null, lastOutcome: null },
    currentVersion: '0.23.0',
    channel: 'stable',
    owner: 'memoflow-direct',
    capabilities: {
      canCheck: true,
      canBackgroundCheck: true,
      canDownload: true,
      canSelfInstall: true,
      canAutoDownload: true,
      installAuthority: 'memoflow',
    },
  };
  provide(settingHost.DESKTOP_UPDATE_SERVICE_KEY, {
    getSnapshot: async () => ok(updates),
    getDiagnostics: async () =>
      ok({
        currentVersion: updates.currentVersion,
        targetVersion: null,
        owner: updates.owner,
        capabilities: updates.capabilities,
        feedClass: 'github',
        lastCheckedAt: null,
        lastCheckResult: null,
        state: 'idle',
        failure: null,
        installReceipt: { status: 'none', requestedAt: null },
      }),
    check: async () => ok(updates),
    restartAndInstall: async () => ok(updates),
    subscribe: () => () => undefined,
  });
  let mobilePairingStatus = {
    profileId: 'local-demo',
    remoteAccessEnabled: false,
    lanBaseUrls: [] as string[],
  };
  provide(MOBILE_PAIRING_SERVICE_KEY, {
    getStatus: async () => ok(structuredClone(mobilePairingStatus)),
    setRemoteAccess: async (_profileId: string, enabled: boolean) => {
      mobilePairingStatus = {
        ...mobilePairingStatus,
        remoteAccessEnabled: enabled,
        lanBaseUrls: enabled ? ['http://192.168.1.20:4001'] : [],
      };
      return ok(structuredClone(mobilePairingStatus));
    },
    createInvite: async () =>
      ok({
        code: 'MFPAIR1:demo',
        qrUri: 'memoflow://pair?code=MFPAIR1%3Ademo',
        baseUrl: 'http://192.168.1.20:4001',
        expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      }),
    listGrants: async () => ok([]),
    revokeGrant: async () => ok({ revoked: true }),
    revokeAll: async () => ok({ revoked: 0, failed: 0 }),
    subscribe: () => () => undefined,
  });
  provide(DATA_PORTABILITY_SERVICE_KEY, {
    exportPortableDataV3: async () =>
      ok({
        fileName: 'memoflow-backup.json',
        content: '{}',
        summary: { entityCounts: {}, capabilityKeys: ['tasks', 'goals'], warnings: [] },
      }),
    exportServerHeldDataDisclosure: async () =>
      ok({
        fileName: 'memoflow-server-data.json',
        content: '{}',
        summary: { entityCounts: {}, cachedAttachmentBytes: 0 },
      }),
    dryRunPortableDataV3: async () => ok({ created: {}, updated: {} }),
    applyPortableDataV3: async () => ok({ created: {}, updated: {}, warnings: [] }),
  } as never);

  const now = Date.UTC(2026, 10, 26, 8);
  const instances: AgentInstance[] = [
    {
      instanceId: 'codex-work',
      driver: 'codex',
      name: 'Codex',
      accentColor: '#6469da',
      enabled: true,
      legacyConnectionId: 'codex-demo',
      revision: 1,
      createdAt: now,
      updatedAt: now,
    },
    {
      instanceId: 'claude-work',
      driver: 'claude',
      name: 'Claude Code',
      accentColor: '#d97757',
      enabled: false,
      legacyConnectionId: 'claude-demo',
      revision: 1,
      createdAt: now,
      updatedAt: now,
    },
  ] as AgentInstance[];
  const connections: LocalAgentConnection[] = instances.map((instance) => ({
    id: instance.legacyConnectionId!,
    driver: instance.driver,
    instanceSlug: instance.instanceId,
    name: instance.name,
    accentColor: instance.accentColor,
    enabled: instance.enabled,
    executablePath: instance.driver,
    homePath: '/demo/profile',
    writeScopes: [],
    nativePermissionMode: 'supervised',
    revision: 1,
    createdAt: now,
    updatedAt: now,
  })) as LocalAgentConnection[];
  const ready: LocalAgentStatus = {
    status: 'ready',
    version: '1.0.0',
    account: { type: 'chatgpt', email: 'demo@example.com' },
    models: [{ id: 'demo-model', name: 'Demo model' }],
  };
  provide(settingHost.AI_AGENT_REGISTRY_KEY, {
    list: async () => ({ instances: structuredClone(instances), bindings: [] }),
    execute: async (command) => {
      if (command.action === 'update') {
        const instance = instances.find((item) => item.instanceId === command.instanceId);
        if (instance) Object.assign(instance, command.patch);
        return instance ?? null;
      }
      return null;
    },
  });
  let permissions: PermissionSnapshot = {
    settings: { preset: 'confirm_each', agentPresets: {}, revision: 1, bulkThreshold: 25 },
    rules: [],
    audit: [],
  };
  provide(settingHost.AI_LOCAL_AGENT_KEY, {
    listConnections: async () => structuredClone(connections),
    cachedCatalogConnection: async () => structuredClone(ready),
    probeConnection: async () => structuredClone(ready),
    probeDefaultDriver: async () => structuredClone(ready),
    permissions: async (command: PermissionCommand) => {
      if (command.action === 'settings')
        permissions = { ...permissions, settings: command.settings };
      return structuredClone(permissions);
    },
    getMcpEndpoint: async () => ({
      url: 'http://127.0.0.1:4123/mcp',
      discoveryPath: '/demo/local-mcp.json',
    }),
    listMcpClients: async () => [],
    listGatewayAudit: async () => [],
  } as never);
}
