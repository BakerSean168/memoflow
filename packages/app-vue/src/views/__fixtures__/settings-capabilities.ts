import { provide } from 'vue';
import { ok } from '@memoflow/transport-contracts/result';
import type { PermissionCommand, PermissionSnapshot } from '@memoflow/ai-contracts';
import {
  resolveMemoryPolicyTimings,
  type DesktopPerformanceSnapshot,
  type DesktopStartupPatch,
  type DesktopStartupSnapshot,
  type DesktopUpdateSnapshotDTO,
  type MemoryPolicy,
} from '@memoflow/desktop-contracts';
import { useSettingUiHost } from '@memoflow/setting-ui/host';
import { DATA_PORTABILITY_SERVICE_KEY, MOBILE_PAIRING_SERVICE_KEY } from '../../di/keys';

/** In-memory capabilities for the full settings stories. No live service is contacted. */
export function provideSettingsCapabilities(): void {
  const settingHost = useSettingUiHost();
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
  let performance: DesktopPerformanceSnapshot = {
    memoryPolicy: 'balanced',
    timings: resolveMemoryPolicyTimings('balanced'),
  };
  provide(settingHost.DESKTOP_PERFORMANCE_SERVICE_KEY, {
    get: async () => ok(structuredClone(performance)),
    update: async (patch: { memoryPolicy?: MemoryPolicy }) => {
      const memoryPolicy = patch.memoryPolicy ?? performance.memoryPolicy;
      performance = { memoryPolicy, timings: resolveMemoryPolicyTimings(memoryPolicy) };
      return ok({ success: true, snapshot: structuredClone(performance) });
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

  let permissions: PermissionSnapshot = {
    settings: { preset: 'confirm_each', agentPresets: {}, revision: 1, bulkThreshold: 25 },
    rules: [],
    audit: [],
  };
  provide(settingHost.AI_LOCAL_AGENT_KEY, {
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
