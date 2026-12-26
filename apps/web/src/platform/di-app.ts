import { CLOUD_ACCOUNT_SECURITY_KEY } from '@memoflow/account-ui/host';
import {
  installAccountUiHost,
  installGoalUiHost,
  installNotificationUiHost,
  installRepositoryUiHost,
  installRoutineUiHost,
  installScheduleUiHost,
  installTaskUiHost,
} from '@memoflow/app-vue/di';
/**
 * Web Platform - full app DI container.
 *
 * Feature services are created via each package's public client seam.
 * Feature services are created via each package's public `client` seam.
 * Heavy feature services are loaded on demand so the post-login app shell
 * does not pay for every module up front.
 */

import { watch, type App } from 'vue';
import { toast } from 'vue-sonner';
import { translateMessageKey } from '@memoflow/app-vue/web-i18n';
import type { ExecuteNotificationActionReq } from '@memoflow/notification-contracts';
import { createCloudAuthHttpClient, createExternalAgentHttpClient } from '@memoflow/cloud-auth';
import { EXTERNAL_AGENT_SERVICE_KEY } from '@memoflow/app-vue/di';
import {
  ACCOUNT_SERVICE_KEY,
  AUTH_SERVICE_KEY,
  GOAL_SERVICE_KEY,
  GOAL_DRAFT_CHECKPOINT_KEY,
  createGoalDraftCheckpointStore,
  type GoalDraftCheckpointStore,
  GOAL_KNOWLEDGE_SERVICE_KEY,
  LABEL_SERVICE_KEY,
  NOTIFICATION_SERVICE_KEY,
  REPOSITORY_SERVICE_KEY,
  ROUTINE_SERVICE_KEY,
  SCHEDULE_SERVICE_KEY,
  SETTING_SERVICE_KEY,
  DATA_PORTABILITY_SERVICE_KEY,
  TASK_SERVICE_KEY,
  MODULE_CAPSULES_KEY,
  LOGOUT_HANDLER_KEY,
  RUNTIME_SERVER_ADDRESS_KEY,
  MOBILE_PAIRING_STORE_KEY,
  MOBILE_PAIRING_PARSER_KEY,
  MOBILE_PAIRING_DEEPLINK_KEY,
  MOBILE_PAIRING_HANDSHAKE_KEY,
  MOBILE_T3_WEBVIEW_PORT_KEY,
  MOBILE_T3_SESSION_PORT_KEY,
  MOBILE_T3_WRITE_CHANNEL_KEY,
  MOBILE_T3_CHANNEL_KEY,
  MOBILE_NOTIFICATION_PORT_KEY,
  type MobileNotificationPort,
  MOBILE_GUEST_MERGE_PORT_KEY,
  type MobilePairingSessionStore,
  type MobileT3ReadOnlySessionPort,
  type MobileT3ChannelView,
  type MobileT3WriteChannelPort,
  type MobileT3SessionPort,
  type MobileT3RpcTicket,
  type MobileT3RpcTicketRequest,
  type MobileT3SessionAvailability,
  type MobileT3SessionBinding,
  type MobileT3SessionValidationResult,
  type PairingScope,
  type PairingBinding,
  defaultModuleCapsules,
  useAuthenticationStore,
  ACCOUNT_AVATAR_STORE_KEY,
  CLOUD_AVATAR_SYNC_STORE_KEY,
  createWebAccountAvatarStore,
  createWebCloudAvatarSyncStore,
} from '@memoflow/app-vue/web-core';
import {
  cleanupWebSession,
  completeWebLogout,
  getResultHttpClient,
  handleWebSessionInvalid,
  registerWebSessionCleanupCallback,
  webExpectedIdentity,
} from './http';
import { getWebRuntime, isGuestRuntime } from './mobile/runtime';
import { readGuestProfile } from './mobile/guest-profile';
import { createGoalDraftScopeGuard, resolveGoalDraftScope } from './mobile/goal-draft-scope';
import { createOfflineService } from './mobile/offline/offline-service';
import { createWebPairingCredentialStore } from './mobile/pairing-credential-store';
import { createPairingInviteParser } from './mobile/pairing-invite';
import { createPairingHttpTransport, type PairingHttpTransport } from './mobile/pairing-http';
import { createMobilePairingHandshake } from './mobile/pairing-handshake';
import { resolvePairingScope } from './mobile/pairing-session';
import { isCapacitorNative } from './mobile/capacitor';
import { createMobileT3SessionAdapter } from './mobile/t3/session-adapter';
import { createMobileT3WebViewRuntime } from './mobile/t3/webview-runtime';
import { createMobileT3Channel, type MobileT3Channel } from './mobile/t3/channel';
import { createMobileT3RpcSessionFactory } from './mobile/t3/rpc-session-factory';
import { getCapacitorGlobal } from './mobile/capacitor';
import { createCapacitorSocketBridge } from './mobile/t3/socket-bridge';
import { createNativeWebSocketConstructor } from './mobile/t3/native-websocket';
import {
  PAIRING_AI_GUIDE_LOCATION,
  createPairingDeepLinkPort,
  startCapacitorPairingDeepLink,
} from './mobile/pairing-deeplink';
import {
  resolveNativeNotificationBridgeFromCapacitor,
  type NativeNotificationBridge,
  type NotificationClickPayload,
} from './mobile/notifications/native';
import { createNotificationPermissionController } from './mobile/notifications/permission';
import { createMobileNotificationPresentation } from './mobile/notifications/presentation';
import { readGuestProfile as readNotificationGuest } from './mobile/guest-profile';
import { setMobileNotificationHost } from './mobile/notifications/delivery';
import {
  createSecureApprovalTargetStorage,
  createT3ApprovalNotificationTargetRegistry,
  type T3ApprovalNotificationTargetRegistry,
} from './mobile/t3/notification-target';
import {
  APPROVAL_NAVIGATION_NOTICE_FALLBACKS,
  APPROVAL_NAVIGATION_NOTICE_I18N_KEYS,
  createNotificationNavigationCoordinator,
} from './mobile/t3/notification-navigation';
import { getMobileTaskOfflineRuntime, shutdownMobileTaskOffline } from './mobile/offline/runtime';
import {
  createMobileGuestMergeController,
  type MobileGuestMergeController,
} from './mobile/guest-merge';
import { createLazyService } from './lazy-service';
import { clearWebServerStateIdentity } from './server-state';

export interface MobileT3DiSessionPortOptions {
  readonly store: MobilePairingSessionStore;
  readonly rpcTransport: Pick<PairingHttpTransport, 'issueRpcTicket'> | null;
  readonly scope: () => PairingScope | null;
  readonly now?: () => number;
}

/**
 * Wire the existing pairing-session store into the read-only session adapter
 * for the mobile platform (#1690 C-a-4b). The wrapper keeps one monotonic
 * exposure generation across account switch, logout and forget: the adapter
 * is recreated on scope changes or when a binding is lost, and late responses
 * from a superseded epoch are rejected instead of being handed out.
 */
type MobileT3OperateSessionPort = MobileT3ReadOnlySessionPort & {
  requireOperateSession(input: {
    readonly binding: PairingBinding;
    readonly generation: number;
  }): Promise<MobileT3SessionValidationResult>;
  invalidate(reason?: string): void;
};

export function createMobileT3DiSessionPort(
  options: MobileT3DiSessionPortOptions,
): MobileT3OperateSessionPort {
  const buildAdapter = () =>
    createMobileT3SessionAdapter({
      scope: options.scope,
      store: options.store,
      rpcTransport: options.rpcTransport,
      ...(options.now ? { now: options.now } : {}),
    });
  let adapter = buildAdapter();
  let lastScopeKey: string | null | undefined;
  let epoch = 0;
  let generationOffset = 0;
  let lastExposedGeneration = -1;
  let hadBinding = false;

  const currentScopeKey = (): string | null => {
    const scope = options.scope();
    return scope ? `${scope.serverOrigin}\u0000${scope.identityId}` : null;
  };

  const supersedeGeneration = (): void => {
    generationOffset = Math.max(generationOffset, lastExposedGeneration + 1);
    hadBinding = false;
  };

  const rebuild = (): void => {
    adapter = buildAdapter();
    epoch += 1;
  };

  const syncScope = (): string | null => {
    const key = currentScopeKey();
    if (key === lastScopeKey) return key;
    lastScopeKey = key;
    if (hadBinding) supersedeGeneration();
    rebuild();
    return key;
  };

  const presentAvailability = (
    availability: MobileT3SessionAvailability,
  ): MobileT3SessionAvailability => {
    if (availability.binding !== null) {
      const generation = availability.binding.generation + generationOffset;
      lastExposedGeneration = Math.max(lastExposedGeneration, generation);
      hadBinding = true;
      return {
        binding: { binding: availability.binding.binding, generation },
        unavailable: null,
      };
    }
    if (hadBinding) {
      supersedeGeneration();
      rebuild();
    }
    return availability;
  };

  const port: MobileT3OperateSessionPort = {
    async resolveSession(): Promise<MobileT3SessionAvailability> {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const key = syncScope();
        const epochAtStart = epoch;
        const availability = await adapter.resolveSession();
        if (epoch !== epochAtStart || currentScopeKey() !== key) continue;
        return presentAvailability(availability);
      }
      return { binding: null, unavailable: 'unpaired' };
    },
    async getBinding(): Promise<MobileT3SessionBinding | null> {
      const key = syncScope();
      const epochAtStart = epoch;
      const binding = await adapter.getBinding();
      if (epoch !== epochAtStart || currentScopeKey() !== key) return null;
      if (binding === null) {
        if (hadBinding) {
          supersedeGeneration();
          rebuild();
        }
        return null;
      }
      const generation = binding.generation + generationOffset;
      lastExposedGeneration = Math.max(lastExposedGeneration, generation);
      hadBinding = true;
      return { binding: binding.binding, generation };
    },
    async getScopes(input: {
      readonly binding: PairingBinding;
      readonly generation: number;
    }): Promise<readonly string[]> {
      const key = syncScope();
      const epochAtStart = epoch;
      const scopes = await adapter.getScopes({
        binding: input.binding,
        generation: input.generation - generationOffset,
      });
      if (epoch !== epochAtStart || currentScopeKey() !== key) {
        throw new Error('stale-generation');
      }
      return scopes;
    },
    async validateSession(input: {
      readonly binding: PairingBinding;
      readonly generation: number;
      readonly scopes: readonly string[];
    }): Promise<MobileT3SessionValidationResult> {
      const key = syncScope();
      const epochAtStart = epoch;
      const result = await adapter.validateSession({
        binding: input.binding,
        generation: input.generation - generationOffset,
        scopes: input.scopes,
      });
      if (epoch !== epochAtStart || currentScopeKey() !== key) {
        return {
          valid: false,
          hasReadScope: false,
          hasOperateScope: false,
          reason: 'missing-session',
        };
      }
      return result;
    },
    async requestRpcTicket(input: MobileT3RpcTicketRequest): Promise<MobileT3RpcTicket> {
      const key = syncScope();
      const epochAtStart = epoch;
      const ticket = await adapter.requestRpcTicket({
        binding: input.binding,
        generation: input.generation - generationOffset,
        use: input.use,
      });
      if (epoch !== epochAtStart || currentScopeKey() !== key) {
        throw new Error('stale-generation');
      }
      return ticket;
    },
    async getRpcSocketUrl(input: { readonly binding: PairingBinding }): Promise<string> {
      const key = syncScope();
      const epochAtStart = epoch;
      const url = await adapter.getRpcSocketUrl(input);
      if (epoch !== epochAtStart || currentScopeKey() !== key) {
        throw new Error('stale-generation');
      }
      return url;
    },
    async requireOperateSession(input: {
      readonly binding: PairingBinding;
      readonly generation: number;
    }): Promise<MobileT3SessionValidationResult> {
      const key = syncScope();
      const epochAtStart = epoch;
      const result = await adapter.requireOperateSession({
        binding: input.binding,
        generation: input.generation - generationOffset,
      });
      if (epoch !== epochAtStart || currentScopeKey() !== key) {
        return {
          valid: false,
          hasReadScope: false,
          hasOperateScope: false,
          reason: 'missing-session',
        };
      }
      // A legacy read-only pairing stays readable: `valid` reflects the
      // session binding and `hasOperateScope: false` lets the caller show the
      // fixed unpair-and-reconnect message. Only a missing/expired/revoked
      // session is invalid.
      return result;
    },
    invalidate(): void {
      // Unified invalidation: bump the exposure epoch so every older
      // generation, ticket, socket and in-flight write is rejected, then
      // invalidate the underlying adapter's generation too.
      supersedeGeneration();
      epoch += 1;
      adapter.invalidate();
    },
  };
  return port;
}

/** Install the read-only session port only on the Capacitor mobile platform. */
export interface InstallMobileT3SessionPortOptions extends MobileT3DiSessionPortOptions {
  readonly isNative?: () => boolean;
  /** Optional prebuilt port so the host can hold the same instance for invalidation. */
  readonly port?: MobileT3ReadOnlySessionPort;
}

export function installMobileT3SessionPort(
  app: Pick<App, 'provide'>,
  options: InstallMobileT3SessionPortOptions,
): boolean {
  if (!(options.isNative ?? isCapacitorNative)()) return false;
  app.provide(MOBILE_T3_SESSION_PORT_KEY, options.port ?? createMobileT3DiSessionPort(options));
  return true;
}

/**
 * Build the production native WebSocket constructor for the mobile T3 client
 * (#1690 C-a-3b): the Capacitor `MobileT3Socket` plugin wrapped by
 * `createCapacitorSocketBridge` -> `createNativeWebSocketConstructor`. Returns
 * `undefined` outside a native shell or when the plugin is absent, so the
 * factory reports the fixed `client-unavailable` state instead of a fake socket.
 */
export function createMobileT3NativeWebSocketConstructor() {
  const capacitor = getCapacitorGlobal();
  const bridge = createCapacitorSocketBridge(
    capacitor?.Plugins?.MobileT3Socket as Parameters<typeof createCapacitorSocketBridge>[0],
  );
  if (!bridge) return undefined;
  return createNativeWebSocketConstructor({ bridge });
}

/**
 * Install the mobile T3 write channel (#1690 C-a-3b) on the native platform
 * only. The session port stays authentication/authorization only; the channel
 * builds and validates the two whitelisted commands (`message.dispatch`,
 * `runtime-request.respond`) and publishes the single projection snapshot.
 * Pages get the narrow `MobileT3WriteChannelPort` + `MobileT3ChannelView`;
 * a generic RPC client is never provided.
 */
export function installMobileT3WriteChannel(
  app: Pick<App, 'provide'>,
  options: {
    readonly sessionPort: MobileT3SessionPort;
    readonly isNative?: () => boolean;
    readonly channel?: MobileT3Channel;
    readonly createWebSocketConstructor?: () => ReturnType<
      typeof createMobileT3NativeWebSocketConstructor
    >;
    readonly label?: string;
    readonly artifactBaseUrl?: string;
  },
): boolean {
  if (!(options.isNative ?? isCapacitorNative)()) return false;
  const createWebSocketConstructor =
    options.createWebSocketConstructor ?? createMobileT3NativeWebSocketConstructor;
  const sessionFactory = createMobileT3RpcSessionFactory({
    createWebSocketConstructor: () => createWebSocketConstructor() ?? (undefined as never),
    ...(options.artifactBaseUrl ? { artifactBaseUrl: options.artifactBaseUrl } : {}),
  });
  const channel =
    options.channel ??
    createMobileT3Channel({
      sessionPort: options.sessionPort,
      sessionFactory,
      createWebSocketConstructor: () => createWebSocketConstructor() ?? (undefined as never),
      ...(options.label ? { label: options.label } : {}),
    });
  const writePort: MobileT3WriteChannelPort = {
    sendMessage: (threadId, text, sendOptions) => channel.sendMessage(threadId, text, sendOptions),
    respondToApproval: (threadId, requestId, decision) =>
      channel.respondToApproval(threadId, requestId, decision),
  };
  const view: MobileT3ChannelView = {
    getSnapshot: () => channel.getSnapshot(),
    subscribe: (listener) => channel.subscribe(listener as never),
  };
  app.provide(MOBILE_T3_WRITE_CHANNEL_KEY, writePort);
  app.provide(MOBILE_T3_CHANNEL_KEY, view);
  return true;
}

export interface InstallMobileNotificationPortOptions {
  readonly getIdentityId: () => string | null;
  readonly onOpenNotification?: (payload?: NotificationClickPayload) => void;
  readonly bridge?: NativeNotificationBridge;
  readonly approvalTargetRegistry?: Pick<T3ApprovalNotificationTargetRegistry, 'register'>;
}

export interface InstalledMobileNotificationHandle {
  readonly port: MobileNotificationPort;
  syncIdentity(nextIdentityId?: string | null): void;
  reset(): void;
  dispose(): void;
}

/**
 * Install the mobile notification port (#1690 E3-b). Standalone factory kept
 * separate from E2-b pairing/T3 wiring so merge ordering stays conflict-free.
 * Outside Capacitor native hosts, the permission state resolves to `unavailable`
 * and reminders degrade cleanly to in-app banners.
 */
export function installMobileNotificationPort(
  app: Pick<App, 'provide'>,
  options: InstallMobileNotificationPortOptions,
): InstalledMobileNotificationHandle {
  const runtime = getWebRuntime();
  if (runtime.mode === 'bundled' && runtime.selection.kind === 'guest') {
    const guest = readNotificationGuest();
    options = { ...options, getIdentityId: () => guest?.identityId ?? null };
  }
  const bridge =
    options.bridge ?? resolveNativeNotificationBridgeFromCapacitor(getCapacitorGlobal());
  const permissionController = createNotificationPermissionController({ bridge });
  const presentation = createMobileNotificationPresentation({
    permissionController,
    getIdentityId: options.getIdentityId,
    onOpenNotification: (payload) => options.onOpenNotification?.(payload),
  });
  const unsubscribeNativeClick = bridge?.subscribe((payload) => {
    presentation.handleNativeClick(payload);
  });
  setMobileNotificationHost({
    presentation,
    permissionController,
    bridge,
    ...(options.approvalTargetRegistry
      ? { approvalTargetRegistry: options.approvalTargetRegistry }
      : {}),
  });
  app.provide(MOBILE_NOTIFICATION_PORT_KEY, presentation.port);
  return {
    port: presentation.port,
    syncIdentity(nextIdentityId) {
      presentation.syncIdentity(nextIdentityId);
    },
    reset() {
      presentation.clearForIdentity();
      presentation.syncIdentity(null);
    },
    dispose() {
      unsubscribeNativeClick?.();
      setMobileNotificationHost(null);
      presentation.dispose();
    },
  };
}

function resolveCurrentMobilePairingScope(): PairingScope | null {
  const authStore = useAuthenticationStore();
  if (!authStore.isAuthenticated) return null;
  const identityId = authStore.getIdentityId ?? authStore.currentIdentity?.id ?? null;
  if (!identityId) return null;
  const runtime = getWebRuntime();
  const serverOrigin =
    runtime.mode === 'bundled'
      ? runtime.authBaseUrl
      : typeof window !== 'undefined'
        ? window.location.origin
        : runtime.authBaseUrl;
  return resolvePairingScope({ serverOrigin, identityId });
}

function createAuthService() {
  const runtime = getWebRuntime();
  return createCloudAuthHttpClient({
    baseUrl: runtime.authBaseUrl,
    // Mobile switches servers after discovery; resolve per request.
    baseUrlProvider: () => getWebRuntime().authBaseUrl,
    tokenProvider: getWebRuntime().tokenProvider,
    onTokenReceived: (token) => getWebRuntime().persistToken(token),
    credentials: runtime.withCredentials ? 'include' : 'omit',
    expectedIdentityProvider: webExpectedIdentity,
    onUnauthorized: handleWebSessionInvalid,
  });
}

const accountService = createLazyService(async () => {
  const { createAccountHttpClient } = await import('@memoflow/account-client');
  return createAccountHttpClient(getResultHttpClient());
});

const goalService = createOfflineService(
  async () => {
    const { createGoalHttpClient } = await import('@memoflow/goal-client');
    return createGoalHttpClient(getResultHttpClient());
  },
  () => getMobileTaskOfflineRuntime()?.goalClient,
);

const labelService = createOfflineService(
  async () => {
    const { createLabelHttpClient } = await import('@memoflow/label/client');
    return createLabelHttpClient(getResultHttpClient());
  },
  () => getMobileTaskOfflineRuntime()?.labelClient,
);

const goalKnowledgeService = createLazyService(async () => {
  const { createGoalKnowledgeHttpClient } = await import('@memoflow/relation/client');
  return createGoalKnowledgeHttpClient(getResultHttpClient());
});

const notificationService = createOfflineService(
  async () => {
    const { createNotificationHttpClient } = await import('@memoflow/notification-client');
    return createNotificationHttpClient(getResultHttpClient());
  },
  () => getMobileTaskOfflineRuntime()?.notificationClient,
);

export function executeWebNotificationAction(request: ExecuteNotificationActionReq) {
  return notificationService.executeAction(request);
}

const repositoryService = createLazyService(async () => {
  const { createRepositoryHttpClient } = await import('@memoflow/repository-client');
  return createRepositoryHttpClient(getResultHttpClient());
});

const routineService = createOfflineService(
  async () => {
    const { createRoutineHttpClient } = await import('@memoflow/routine-client');
    return createRoutineHttpClient(getResultHttpClient());
  },
  () => getMobileTaskOfflineRuntime()?.routineClient,
);

const scheduleService = createOfflineService(
  async () => {
    const { createScheduleHttpClient } = await import('@memoflow/schedule-client');
    return createScheduleHttpClient(getResultHttpClient());
  },
  () => getMobileTaskOfflineRuntime()?.scheduleClient,
);

const settingService = createOfflineService(
  async () => {
    const { createSettingHttpClient } = await import('@memoflow/setting-client');
    return createSettingHttpClient(getResultHttpClient());
  },
  () => undefined,
);

const dataPortabilityService = createLazyService(async () => {
  const { createDataPortabilityHttpClient } = await import('@memoflow/data-portability/client');
  return createDataPortabilityHttpClient(getResultHttpClient());
});

const taskService = createOfflineService(
  async () => {
    const { createTaskHttpClient } = await import('@memoflow/task-client');
    return createTaskHttpClient(getResultHttpClient());
  },
  () => getMobileTaskOfflineRuntime()?.taskClient,
);

let activeMobileGuestMergeController: MobileGuestMergeController | null = null;

/** Independent DI factory for mobile guest-to-account merge (#1689 / #1690 E2-b). */
export function installMobileGuestMerge(app: Pick<App, 'provide'>): MobileGuestMergeController {
  const controller = createMobileGuestMergeController({
    getTargetDatabase: () => getMobileTaskOfflineRuntime()?.dbFilename,
    isBundled: () => getWebRuntime().mode === 'bundled',
    isGuestMode: () => getWebRuntime().selection.kind === 'guest',
    isAuthenticated: () => useAuthenticationStore().isAuthenticated,
    getTargetIdentityId: () => useAuthenticationStore().getIdentityId ?? null,
    getTargetAccountLabel: () => {
      const auth = useAuthenticationStore();
      const name = auth.currentIdentity?.name?.trim();
      if (name) return name;
      const email = auth.currentIdentity?.email?.trim();
      if (email) return email.split('@')[0] || email;
      return '';
    },
    getTargetDb: () => {
      const offline = getMobileTaskOfflineRuntime();
      if (!offline) return null;
      return offline.electronDb;
    },
    getSyncState: async () => {
      const offline = getMobileTaskOfflineRuntime();
      if (!offline) return { connected: false, pendingUploadCount: 0 };
      const pendingUploadCount = await offline.getPendingUploadCount();
      return {
        connected: offline.isConnected(),
        pendingUploadCount,
      };
    },
    requestSync: (reason) => getMobileTaskOfflineRuntime()?.requestSync(reason),
  });
  activeMobileGuestMergeController = controller;
  app.provide(MOBILE_GUEST_MERGE_PORT_KEY, controller);
  return controller;
}

export function getMobileGuestMergeController(): MobileGuestMergeController | null {
  return activeMobileGuestMergeController;
}

/**
 * Resolve the active Goal draft isolation scope (#1689 F3).
 * - Web browser keeps the existing `web:<identityId>` scope.
 * - Bundled mobile reuses the opened local database scope when available,
 *   and otherwise derives the guest or cloud scope without cross-lane fallback.
 */
export function resolveCurrentGoalDraftScope(): string | null {
  const runtime = getWebRuntime();
  if (runtime.mode !== 'bundled') {
    return resolveGoalDraftScope({
      mode: 'web',
      identityId: useAuthenticationStore().getIdentityId,
    });
  }
  const offline = getMobileTaskOfflineRuntime();
  if (offline) {
    return offline.getGoalDraftScope();
  }
  if (isGuestRuntime(runtime)) {
    const guest = readGuestProfile();
    return guest
      ? resolveGoalDraftScope({
          mode: 'mobile',
          serverBaseUrl: null,
          profile: guest.profile,
          identityId: guest.identityId,
          guest: true,
        })
      : null;
  }
  return resolveGoalDraftScope({
    mode: 'mobile',
    serverBaseUrl: runtime.selection.baseUrl ?? runtime.authBaseUrl,
    profile: runtime.profile,
    identityId: useAuthenticationStore().getIdentityId,
    guest: false,
  });
}

/**
 * Build the Goal draft checkpoint store guarded by the active scope (#1689 F3).
 * Rejects stale reads/writes and late completions after identity changes.
 */
export function createScopedGoalDraftCheckpointStore(
  getScope: () => string | null = resolveCurrentGoalDraftScope,
): GoalDraftCheckpointStore {
  const guard = createGoalDraftScopeGuard(getScope);
  const store = createGoalDraftCheckpointStore(() => guard.capture());
  return {
    scope: () => guard.capture(),
    load: (expectedScope) => guard.run(expectedScope, () => store.load(expectedScope)),
    write: (expectedScope, expectedVersion, content) =>
      guard.run(expectedScope, () => store.write(expectedScope, expectedVersion, content)),
  };
}

export function installAppServices(app: App): void {
  const runtime = getWebRuntime();
  const authService = createAuthService();
  installAccountUiHost(app);
  installGoalUiHost(app);
  installTaskUiHost(app);
  installNotificationUiHost(app);
  installRepositoryUiHost(app);
  installRoutineUiHost(app);
  const scheduleHost = installScheduleUiHost(app);
  if (runtime.mode === 'bundled' && scheduleHost) {
    scheduleHost.localReminder = () => getMobileTaskOfflineRuntime()?.scheduleReminders;
  }
  app.provide(ACCOUNT_SERVICE_KEY, accountService);
  app.provide(AUTH_SERVICE_KEY, authService);
  app.provide(CLOUD_ACCOUNT_SECURITY_KEY, authService);
  app.provide(ACCOUNT_AVATAR_STORE_KEY, createWebAccountAvatarStore());
  app.provide(CLOUD_AVATAR_SYNC_STORE_KEY, createWebCloudAvatarSyncStore());
  app.provide(
    EXTERNAL_AGENT_SERVICE_KEY,
    createExternalAgentHttpClient(runtime.authBaseUrl, {
      baseUrlProvider: () => runtime.authBaseUrl,
      expectedIdentityProvider: webExpectedIdentity,
      tokenProvider: runtime.tokenProvider,
      credentials: runtime.withCredentials ? 'include' : 'omit',
    }),
  );
  app.provide(GOAL_SERVICE_KEY, goalService);
  app.provide(GOAL_DRAFT_CHECKPOINT_KEY, createScopedGoalDraftCheckpointStore());
  app.provide(GOAL_KNOWLEDGE_SERVICE_KEY, goalKnowledgeService);
  app.provide(LABEL_SERVICE_KEY, labelService);
  app.provide(NOTIFICATION_SERVICE_KEY, notificationService);
  app.provide(REPOSITORY_SERVICE_KEY, repositoryService);
  app.provide(ROUTINE_SERVICE_KEY, routineService);
  app.provide(SCHEDULE_SERVICE_KEY, scheduleService);
  app.provide(SETTING_SERVICE_KEY, settingService);
  app.provide(DATA_PORTABILITY_SERVICE_KEY, dataPortabilityService);
  app.provide(TASK_SERVICE_KEY, taskService);

  // V2 shell capsule navigation (UI_REDESIGN_V2_PLAN §2.2 / Brief §12-4)
  app.provide(MODULE_CAPSULES_KEY, defaultModuleCapsules);
  // #1685 切片 4：「我」页账号区展示当前服务器地址。浏览器页即页面同源 origin；
  // 打包壳里是用户选中的服务器地址（`https://localhost` 不算）。
  app.provide(RUNTIME_SERVER_ADDRESS_KEY, {
    baseUrl: getWebRuntime().mode === 'bundled' ? getWebRuntime().authBaseUrl : null,
  });
  // #1690 B2-b：手机 AI 引导页的配对凭据安全存储端口（打包壳走原生安全存储，
  // 浏览器端仅内存、不持久化；credential 不进 localStorage/日志）。
  const pairingCredentialStore = createWebPairingCredentialStore();
  app.provide(MOBILE_PAIRING_STORE_KEY, pairingCredentialStore);
  // #1690 C-a-3a：解除配对、切号、退出时统一失效旧会话（递增代际、拒绝旧
  // ticket/WS/在途操作），失效发生在安全存储清理与原账号作用域仍可读之前。
  const pairingTransport = createPairingHttpTransport();
  // #1690 C-a-4b：只读会话端口只在移动端平台装配（真实配对存储 → 适配器）；
  // Web/桌面不装配，页面明确显示当前宿主不支持只读会话。
  const t3SessionPort = createMobileT3DiSessionPort({
    store: pairingCredentialStore,
    rpcTransport: pairingTransport,
    scope: resolveCurrentMobilePairingScope,
  });
  installMobileT3SessionPort(app, {
    store: pairingCredentialStore,
    rpcTransport: pairingTransport,
    scope: resolveCurrentMobilePairingScope,
    isNative: isCapacitorNative,
    port: t3SessionPort,
  });
  // #1690 C-a-3b：写命令通道只在移动端平台装配（会话端口负责认证授权，
  // 通道负责执行白名单命令）；浏览器宿主不提供，页面显示 client-unavailable。
  installMobileT3WriteChannel(app, {
    sessionPort: t3SessionPort,
    isNative: isCapacitorNative,
  });
  // #1689 / #1690 E2-b：访客登录后合并本机数据的独立控制器（仅在打包壳登录态下触发）。
  installMobileGuestMerge(app);
  // #1690 C-a-3c-4：仅在原生移动端装配独立 T3 WebView 浏览器运行时（缩小共享 DI 改动）。
  const t3WebViewRuntime = isCapacitorNative()
    ? createMobileT3WebViewRuntime({
        legacyStore: pairingCredentialStore,
        onInvalidated: () => t3SessionPort.invalidate?.(),
      })
    : null;
  if (t3WebViewRuntime) {
    app.provide(MOBILE_T3_WEBVIEW_PORT_KEY, t3WebViewRuntime.port);
  }
  // #1690 B2-b2-3：引导页只调用握手服务既有接口；一次性邀请分流给浏览器运行时。
  const pairingHandshake = createMobilePairingHandshake({
    store: pairingCredentialStore,
    transport: pairingTransport,
    ...(t3WebViewRuntime ? { divertInvite: t3WebViewRuntime.divertInvite } : {}),
    onInvalidated: () => t3SessionPort.invalidate?.(),
  });
  app.provide(MOBILE_PAIRING_HANDSHAKE_KEY, pairingHandshake);
  // #1690 B2-b：配对码严格解析端口（格式错误/已过期/字段缺失分类，不静默）。
  app.provide(MOBILE_PAIRING_PARSER_KEY, createPairingInviteParser());
  // #1690 B2-b3：配对深链（memoflow://pair?code=...）结果端口；合法邀请写入同一
  // 安全存储并跳到 AI 引导页显示 connecting，解析失败交给引导页既有错误呈现。
  const pairingDeepLinkPort = createPairingDeepLinkPort();
  app.provide(MOBILE_PAIRING_DEEPLINK_KEY, pairingDeepLinkPort);
  const router = app.config.globalProperties.$router;
  if (router) {
    startCapacitorPairingDeepLink({
      store: pairingCredentialStore,
      notify: (event) => pairingDeepLinkPort.notify(event),
      navigate: () => {
        void router.replace(PAIRING_AI_GUIDE_LOCATION).catch(() => undefined);
      },
      getProfile: () => {
        const authStore = useAuthenticationStore();
        return authStore.getIdentityId ?? authStore.currentIdentity?.id ?? 'default';
      },
    });
  }
  const getCurrentIdentityId = (): string | null => {
    const authStore = useAuthenticationStore();
    return authStore.getIdentityId ?? authStore.currentIdentity?.id ?? null;
  };
  const approvalTargetRegistry = t3WebViewRuntime
    ? createT3ApprovalNotificationTargetRegistry({
        storage: createSecureApprovalTargetStorage(),
      })
    : null;
  const notificationNavigation =
    t3WebViewRuntime && approvalTargetRegistry
      ? createNotificationNavigationCoordinator({
          getIdentityId: getCurrentIdentityId,
          getScope: resolveCurrentMobilePairingScope,
          webviewPort: t3WebViewRuntime.port,
          registry: approvalTargetRegistry,
          isContainerReady: () => t3WebViewRuntime.isContainerReady(),
          loadNotificationDetail: async (_identityId, notificationId) => {
            const res = await notificationService.findNotificationById(notificationId);
            return res.ok ? res.data : null;
          },
          navigateToInbox: () => {
            if (router) {
              void router.push('/notifications').catch(() => undefined);
            }
          },
          navigateToAiSection: async () => {
            if (!router) return false;
            try {
              const current = router.currentRoute.value;
              if (current.path === '/' && current.query?.section === 'ai') return true;
              await router.push({ path: '/', query: { section: 'ai' } });
              const after = router.currentRoute.value;
              return after.path === '/' && after.query?.section === 'ai';
            } catch {
              return false;
            }
          },
          notify: (code) => {
            const key = APPROVAL_NAVIGATION_NOTICE_I18N_KEYS[code];
            const translated = translateMessageKey(key);
            toast.info(
              translated === key ? APPROVAL_NAVIGATION_NOTICE_FALLBACKS[code] : translated,
            );
          },
        })
      : null;
  const mobileNotification = installMobileNotificationPort(app, {
    getIdentityId: getCurrentIdentityId,
    ...(approvalTargetRegistry ? { approvalTargetRegistry } : {}),
    onOpenNotification: (payload) => {
      if (notificationNavigation) {
        void notificationNavigation.handleClick(payload).catch(() => undefined);
        return;
      }
      if (router) {
        void router.push('/notifications').catch(() => undefined);
      }
    },
  });
  const stopIdentitySync = notificationNavigation
    ? watch(
        getCurrentIdentityId,
        (nextId) => {
          mobileNotification.syncIdentity(nextId);
          void notificationNavigation.handleIdentityChange(nextId).catch(() => undefined);
        },
        { immediate: false },
      )
    : null;
  const stopContainerReady =
    t3WebViewRuntime && notificationNavigation
      ? t3WebViewRuntime.subscribeContainerReady((ready) => {
          void notificationNavigation.setContainerReady(ready).catch(() => undefined);
        })
      : null;
  const stopWebViewSnapshot =
    t3WebViewRuntime && notificationNavigation
      ? t3WebViewRuntime.subscribeSnapshot((snapshot) => {
          void notificationNavigation.handleSnapshot(snapshot).catch(() => undefined);
        })
      : null;
  if (t3WebViewRuntime && 'onUnmount' in app && typeof app.onUnmount === 'function') {
    app.onUnmount(() => {
      stopIdentitySync?.();
      stopContainerReady?.();
      stopWebViewSnapshot?.();
      notificationNavigation?.dispose();
      t3WebViewRuntime.dispose();
    });
  }
  // #1689 F2-b：旧身份资源清理回调注册到统一会话清理协调器。主动登出与
  // 被动 401 都按同一 F2-a 顺序释放旧身份资源（离线运行时 → 实时源/通知/
  // 缓存 → 配对状态 → 凭证 → 认证状态 → 导航）。
  registerWebSessionCleanupCallback({
    step: 'dispose-offline-runtime',
    resource: 'offline-runtime',
    run: async () => {
      await shutdownMobileTaskOffline().catch(() => undefined);
    },
  });
  registerWebSessionCleanupCallback({
    step: 'dispose-realtime',
    resource: 'mobile-notification',
    run: (context) => {
      notificationNavigation?.reset();
      approvalTargetRegistry?.clearForIdentity(context.previousIdentity.identityId ?? undefined);
      mobileNotification.reset();
    },
  });
  registerWebSessionCleanupCallback({
    step: 'dispose-realtime',
    resource: 'guest-merge',
    run: () => {
      activeMobileGuestMergeController?.handleIdentityChange();
    },
  });
  registerWebSessionCleanupCallback({
    step: 'dispose-realtime',
    resource: 'server-state',
    run: (context) => {
      clearWebServerStateIdentity(context.previousIdentity.identityId ?? '');
    },
  });
  registerWebSessionCleanupCallback({
    step: 'clear-pairing',
    resource: 'pairing-handshake',
    run: () => {
      pairingHandshake.disconnect();
    },
  });
  registerWebSessionCleanupCallback({
    step: 'clear-pairing',
    resource: 't3-webview-runtime',
    run: async () => {
      await t3WebViewRuntime?.port.handleIdentitySwitch(null).catch(() => undefined);
    },
  });
  registerWebSessionCleanupCallback({
    step: 'clear-pairing',
    resource: 't3-session',
    run: () => {
      t3SessionPort.invalidate?.();
    },
  });
  app.provide(LOGOUT_HANDLER_KEY, async () => {
    const result = await authService.signOut();
    if (!result.ok && result.error.code !== 'UNAUTHORIZED' && result.error.code !== 'CONFLICT') {
      // 撤销失败（非会话已失效）：保留界面与身份，抛错供调用方提示重试，
      // 不再清界面报成功而服务端会话仍有效。
      throw result.error;
    }
    await completeWebLogout();
  });
}

export function bindMobileSessionInvalidation(): void {
  // #1689 F2-b：PowerSync 连接收到服务端明确的 401（而非断网/超时/5xx）时，
  // 通知统一清理协调器；事件携带旧身份时由 runtime 先行过滤，清理入口再按
  // 观测身份比对，A 的迟到事件不会清除 B。
  getMobileTaskOfflineRuntime()?.onSessionInvalid((event) => {
    void cleanupWebSession({
      observedIdentity: { identityId: event.identityId },
      reason: 'unauthorized',
    }).catch(() => undefined);
  });
}
