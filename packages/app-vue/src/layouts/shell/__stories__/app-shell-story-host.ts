/**
 * Story-only isolated application host for the AppShell panorama.
 *
 * Storybook's preview already installs UI hosts, Pinia, i18n and a global
 * memory router, but those are host bindings only: business services, identity,
 * Desktop capability and module routes are still absent. Mounting AppShell on
 * that application would either crash on a strict inject or silently fall back
 * to an empty catch-all.
 *
 * This host owns a separate Vue application for the story subtree: one router
 * (the real Shell parent/child depth with lightweight children), one Pinia, one
 * QueryClient/runtime, one memory identity and one controlled Electron bridge.
 * The global Storybook application stays untouched, so `app.use(router)` is
 * installed exactly once per story.
 */
import {
  createApp,
  defineComponent,
  h,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
  type App as VueApp,
  type Component,
  type Ref,
} from 'vue';
import { createI18n, useI18n } from 'vue-i18n';
import { createPinia, setActivePinia } from 'pinia';
import {
  RouterView,
  createMemoryHistory,
  createRouter,
  type RouteRecordRaw,
  type Router,
} from 'vue-router';
import {
  WindowChannels,
  KeyboardChannels,
  ProfileAccessChannels,
  DesktopProfileImportChannels,
  AIChannels,
  type DesktopAccessSnapshot,
} from '@memoflow/desktop-contracts';
import type { ElectronBridge } from '@memoflow/desktop-contracts';
import { ok } from '@memoflow/transport-contracts/result';
import { useAccountStore } from '@memoflow/account-ui';
import { createGoalDraftCheckpointStore } from '@memoflow/goal-ui';
import type {
  AccountAvatarStore,
  CloudAvatarSyncState,
  CloudAvatarSyncStateStore,
} from '@memoflow/account-ui';
import AppShell from '../AppShell.vue';
import { useAppShellStore } from '../useAppShellStore';
import { defaultModuleCapsules } from '../../../di/navigation';
import {
  ACCOUNT_AVATAR_STORE_KEY,
  CLOUD_AVATAR_SYNC_STORE_KEY,
  ACCOUNT_SERVICE_KEY,
  AI_ASSISTANT_RUNTIME_KEY,
  AI_CLIENT_KEY,
  AI_CONFIGURATION_REVISION_KEY,
  AI_RUNTIME_USAGE_KEY,
  AI_WORKFLOW_RUNTIME_KEY,
  ASSISTANT_SURFACE_KEY,
  AUTH_SERVICE_KEY,
  DATA_PORTABILITY_SERVICE_KEY,
  DESKTOP_ACCESS_SNAPSHOT_KEY,
  DESKTOP_AUTH_API_KEY,
  DESKTOP_BRIDGE_KEY,
  DESKTOP_CLOUD_AUTH_SERVICE_KEY,
  EXTERNAL_AGENT_SERVICE_KEY,
  GOAL_DRAFT_CHECKPOINT_KEY,
  GOAL_KNOWLEDGE_SERVICE_KEY,
  GOAL_SERVICE_KEY,
  LABEL_SERVICE_KEY,
  LOGOUT_HANDLER_KEY,
  MODULE_CAPSULES_KEY,
  NOTIFICATION_SERVICE_KEY,
  REPOSITORY_SERVICE_KEY,
  ROUTINE_SERVICE_KEY,
  SCHEDULE_SERVICE_KEY,
  SETTING_SERVICE_KEY,
  TASK_SERVICE_KEY,
} from '../../../di/keys';
import { installAccountUiHost } from '../../../di/account-ui-host';
import { installAiUiHost } from '../../../di/ai-ui-host';
import { installGoalUiHost } from '../../../di/goal-ui-host';
import { installNotificationUiHost } from '../../../di/notification-ui-host';
import { installRepositoryUiHost } from '../../../di/repository-ui-host';
import { installRoutineUiHost } from '../../../di/routine-ui-host';
import { installScheduleUiHost } from '../../../di/schedule-ui-host';
import { installSettingUiHost } from '../../../di/setting-ui-host';
import { installTaskUiHost } from '../../../di/task-ui-host';
import { installServerStateRuntime } from '../../../platform/server-state';
import { productionLocaleMessages } from '../../../locales/production-messages';
import { useKeyboardRuntime } from '../../../shared/keyboard/runtime';
import {
  createPanoramaFacts,
  createPanoramaPorts,
  type PanoramaDensity,
  type PanoramaSurface,
} from './capsule-panorama-fixtures';

const STAND_IN_PATHS = [
  '/goals',
  '/tasks',
  '/routines',
  '/repository',
  '/schedule',
  '/notifications',
];

function installRendererHosts(): void {
  // Setting and Task hosts still use the module binder; the Goal host is
  // provided explicitly once the Vue app exists (#1677 决策 2).
  installSettingUiHost();
  installTaskUiHost();
}

function standIn(module: string, detail: string): Component {
  return defineComponent({
    name: `Panorama${module}StandIn`,
    setup() {
      return () =>
        h(
          'section',
          {
            'data-testid': `panorama-route-${module.toLowerCase()}`,
            class: 'flex h-full min-h-0 flex-col gap-2 overflow-auto p-6 text-sm',
          },
          [
            h('h2', { class: 'text-base font-semibold' }, module),
            h('p', { class: 'text-muted-foreground' }, detail),
            h(
              'div',
              { class: 'mt-2 rounded-lg border border-border-subtle bg-surface-raised/60 p-4' },
              [
                h('p', { class: 'font-medium' }, '业务路由替身'),
                h(
                  'p',
                  { class: 'mt-1 text-xs text-muted-foreground' },
                  '只呈现当前模块与对象名，不加载完整业务页面及其编辑器。',
                ),
              ],
            ),
          ],
        );
    },
  });
}

function createPanoramaRouter(): Router {
  const children: RouteRecordRaw[] = [
    { path: '', name: 'panorama-home', component: { render: () => null } },
    {
      path: 'goals/:id?',
      name: 'panorama-goals',
      component: standIn('Goal', '目标列表或目标详情'),
    },
    {
      path: 'tasks/:id?',
      name: 'panorama-tasks',
      component: standIn('Task', '任务计划列表或计划详情'),
    },
    {
      path: 'routines',
      name: 'panorama-routines',
      component: standIn('Routine', '例程概览与单条例程'),
    },
    {
      path: 'repository',
      name: 'panorama-repository',
      component: standIn('Knowledge', '知识工作区与笔记'),
    },
    { path: 'schedule', name: 'panorama-schedule', component: standIn('Schedule', '日程页面') },
    {
      path: 'notifications',
      name: 'panorama-notifications',
      component: standIn('Notification', '通知中心'),
    },
  ];
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      {
        path: '/',
        component: AppShell,
        children,
      },
      { path: '/:pathMatch(.*)*', redirect: '/' },
    ],
  });
}

function memoryAvatarStore(): AccountAvatarStore {
  return {
    async load() {
      return null;
    },
    async save(_accountKey, image) {
      return URL.createObjectURL(image);
    },
  };
}

function memoryCloudAvatarSyncStore(): CloudAvatarSyncStateStore {
  const states = new Map<string, CloudAvatarSyncState>();
  return {
    async read({ accountKey }) {
      return states.get(accountKey) ?? null;
    },
    async write({ accountKey }, state) {
      states.set(accountKey, state);
    },
  };
}

interface ViewportRestore {
  (): void;
}

function applyViewport(width: number, height: number): ViewportRestore {
  const frame = window.frameElement as HTMLElement | null;
  const frameStyle = frame
    ? {
        width: frame.style.width,
        height: frame.style.height,
        minWidth: frame.style.minWidth,
        minHeight: frame.style.minHeight,
        maxWidth: frame.style.maxWidth,
        maxHeight: frame.style.maxHeight,
        flex: frame.style.flex,
      }
    : null;
  if (frame) {
    frame.style.width = `${width}px`;
    frame.style.height = `${height}px`;
    frame.style.minWidth = `${width}px`;
    frame.style.minHeight = `${height}px`;
    frame.style.maxWidth = `${width}px`;
    frame.style.maxHeight = `${height}px`;
    frame.style.flex = `0 0 ${width}px`;
  }

  const widthDescriptor = Object.getOwnPropertyDescriptor(window, 'innerWidth');
  const heightDescriptor = Object.getOwnPropertyDescriptor(window, 'innerHeight');
  if (window.innerWidth !== width) {
    Object.defineProperty(window, 'innerWidth', { configurable: true, get: () => width });
  }
  if (window.innerHeight !== height) {
    Object.defineProperty(window, 'innerHeight', { configurable: true, get: () => height });
  }

  const body = document.body;
  const bodyMargin = body.style.margin;
  const bodyOverflow = body.style.overflow;
  body.style.margin = '0';
  body.style.overflow = 'hidden';

  return () => {
    if (frame && frameStyle) {
      frame.style.width = frameStyle.width;
      frame.style.height = frameStyle.height;
      frame.style.minWidth = frameStyle.minWidth;
      frame.style.minHeight = frameStyle.minHeight;
      frame.style.maxWidth = frameStyle.maxWidth;
      frame.style.maxHeight = frameStyle.maxHeight;
      frame.style.flex = frameStyle.flex;
    }
    if (widthDescriptor) Object.defineProperty(window, 'innerWidth', widthDescriptor);
    else Reflect.deleteProperty(window, 'innerWidth');
    if (heightDescriptor) Object.defineProperty(window, 'innerHeight', heightDescriptor);
    else Reflect.deleteProperty(window, 'innerHeight');
    body.style.margin = bodyMargin;
    body.style.overflow = bodyOverflow;
  };
}

interface DesktopBridgeInstall {
  bridge: ElectronBridge;
  restore: () => void;
}

function installDesktopBridge(profileId: string, now: number): DesktopBridgeInstall {
  const original = Object.getOwnPropertyDescriptor(window, 'electronAPI');
  const snapshot: DesktopAccessSnapshot = {
    profile: {
      profileId,
      profileKind: 'local',
      displayName: '林舟',
      avatarSeed: 'panorama-local',
      avatarUrl: null,
      identifierHint: '本地账户',
      cloudAccountId: null,
      lastActiveAt: now,
      hasCredential: true,
      remembered: true,
    },
    unlockState: 'UNLOCKED',
    cloudState: 'UNBOUND',
    capabilities: { local: true, sync: false, cloudAi: false, repositoryConnection: true },
  };

  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const bridge: ElectronBridge = {
    async invoke(channel, ...args) {
      switch (channel) {
        case WindowChannels.GET_CONTROLS_STATE:
          return ok({
            isMaximized: false,
            isMinimizable: true,
            isMaximizable: true,
            isClosable: true,
          });
        case WindowChannels.GET_TYPE:
          return ok('main');
        case WindowChannels.MINIMIZE:
        case WindowChannels.TOGGLE_MAXIMIZE:
        case WindowChannels.CLOSE:
        case WindowChannels.FOCUS_MAIN_WINDOW:
          return ok(null);
        case ProfileAccessChannels.LIST:
          return ok([snapshot.profile]);
        case ProfileAccessChannels.GET_SNAPSHOT:
          return ok(snapshot);
        case DesktopProfileImportChannels.CONSUME_PROMPT:
          return ok({ sourceProfileId: null });
        case KeyboardChannels.KEYMAP_GET:
          return ok({ profileId, keymap: { version: 1, overrides: {} } });
        case KeyboardChannels.KEYMAP_SET:
          return ok({ profileId, keymap: args[0] ?? { version: 1, overrides: {} } });
        case AIChannels.LOCAL_AGENT_PANEL_RESPONSE:
          return ok(null);
        default:
          throw new Error(
            `[AppShell panorama] Desktop channel "${channel}" is not part of the story bridge`,
          );
      }
    },
    on(channel, callback) {
      const bucket = listeners.get(channel) ?? new Set();
      bucket.add(callback);
      listeners.set(channel, bucket);
    },
    off(channel, callback) {
      listeners.get(channel)?.delete(callback);
    },
  };

  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    writable: true,
    value: bridge,
  });
  return {
    bridge,
    restore: () => {
      if (original) Object.defineProperty(window, 'electronAPI', original);
      else Reflect.deleteProperty(window, 'electronAPI');
    },
  };
}

export interface PanoramaMountOptions {
  container: HTMLElement;
  density: PanoramaDensity;
  surface: PanoramaSurface;
  locale?: string;
  viewport?: { width: number; height: number };
}

export interface PanoramaHandle {
  app: VueApp;
  router: Router;
  store: ReturnType<typeof useAppShellStore>;
  facts: ReturnType<typeof createPanoramaFacts>;
  setLocale(locale: string): void;
  unmount(): Promise<void>;
}

const PanoramaRoot = defineComponent({
  name: 'PanoramaRoot',
  setup() {
    useKeyboardRuntime();
    return () => h(RouterView);
  },
});

export async function mountPanoramaShell(options: PanoramaMountOptions): Promise<PanoramaHandle> {
  installRendererHosts();

  const now = Date.now();
  const facts = createPanoramaFacts(options.density, now);
  const viewport = options.viewport ?? { width: 1440, height: 900 };
  const restoreViewport = applyViewport(viewport.width, viewport.height);
  const desktop = options.surface === 'desktop';
  const desktopInstall = desktop
    ? installDesktopBridge(facts.identityId, now)
    : { bridge: null, restore: () => {} };

  const app = createApp(PanoramaRoot);
  installGoalUiHost(app);
  installAccountUiHost(app);
  installAiUiHost(app);
  installRoutineUiHost(app);
  installNotificationUiHost(app);
  installRepositoryUiHost(app);
  installScheduleUiHost(app);
  const pinia = createPinia();
  const i18n = createI18n({
    legacy: false,
    locale: options.locale ?? 'zh-CN',
    fallbackLocale: 'en-US',
    messages: productionLocaleMessages,
  });
  const router = createPanoramaRouter();
  const serverState = installServerStateRuntime(app, desktop ? 'desktop' : 'web', {
    identityScope: () => facts.identityId,
  });
  const ports = createPanoramaPorts(facts, {
    onOwnerFactChanged: () => {
      void serverState.queryClient.invalidateQueries();
    },
  });

  app.use(pinia);
  setActivePinia(pinia);
  app.use(i18n);
  app.use(router);

  const store = useAppShellStore();
  store.$reset();
  store.tabs = [
    {
      id: 'panorama-goal-tab',
      module: 'goal',
      route: '/goals',
      title: 'nav.capsule.goal',
      titleKey: 'nav.capsule.goal',
      titleSource: 'module',
      lastActiveAt: now,
    },
  ];
  store.activeTabId = 'panorama-goal-tab';
  store.rightPanelOpen = true;
  store.panelSurface = 'home';
  store.layout = 'split';
  store.layoutReason = 'default';
  store.sidebarCollapsed = false;

  useAccountStore().reset();
  useAccountStore().setCurrentAccount({
    id: facts.identityId as never,
    status: 'Active',
    profile: {
      nickname: '林舟',
      realName: 'Lin Zhou',
      avatarUrl: null,
      bio: '用 MemoFlow 整理工作与知识。',
      gender: 'PreferNotToSay',
      birthday: null,
    },
    createdAt: now - 90 * 24 * 60 * 60 * 1000,
    updatedAt: now,
    closedAt: null,
  } as never);
  useAccountStore().setInitialized(true);

  const accessSnapshot = ref<DesktopAccessSnapshot | null>(null);
  if (desktop) {
    accessSnapshot.value = {
      profile: {
        profileId: facts.identityId,
        profileKind: 'local',
        displayName: '林舟',
        avatarSeed: 'panorama-local',
        avatarUrl: null,
        identifierHint: '本地账户',
        cloudAccountId: null,
        lastActiveAt: now,
        hasCredential: true,
        remembered: true,
      },
      unlockState: 'UNLOCKED',
      cloudState: 'UNBOUND',
      capabilities: { local: true, sync: false, cloudAi: false, repositoryConnection: true },
    };
  }

  app.provide(ACCOUNT_SERVICE_KEY, ports.account);
  app.provide(AUTH_SERVICE_KEY, ports.auth);
  app.provide(EXTERNAL_AGENT_SERVICE_KEY, ports.externalAgent);
  app.provide(DESKTOP_CLOUD_AUTH_SERVICE_KEY, ports.cloudAuth);
  app.provide(GOAL_SERVICE_KEY, ports.goal);
  app.provide(GOAL_KNOWLEDGE_SERVICE_KEY, ports.goalKnowledge);
  app.provide(LABEL_SERVICE_KEY, ports.label);
  app.provide(TASK_SERVICE_KEY, ports.task);
  app.provide(SCHEDULE_SERVICE_KEY, ports.schedule);
  app.provide(REPOSITORY_SERVICE_KEY, ports.repository);
  app.provide(ROUTINE_SERVICE_KEY, ports.routine);
  app.provide(NOTIFICATION_SERVICE_KEY, ports.notification);
  app.provide(SETTING_SERVICE_KEY, ports.setting);
  app.provide(DATA_PORTABILITY_SERVICE_KEY, ports.dataPortability);
  app.provide(AI_CLIENT_KEY, ports.ai);
  app.provide(AI_ASSISTANT_RUNTIME_KEY, ports.assistantRuntime);
  app.provide(AI_RUNTIME_USAGE_KEY, ports.runtimeUsage);
  app.provide(AI_WORKFLOW_RUNTIME_KEY, ports.workflowRuntime);
  app.provide(AI_CONFIGURATION_REVISION_KEY, ref(0));
  app.provide(ASSISTANT_SURFACE_KEY, desktop ? 'desktop' : 'web');
  app.provide(MODULE_CAPSULES_KEY, defaultModuleCapsules);
  app.provide(DESKTOP_ACCESS_SNAPSHOT_KEY, accessSnapshot);
  app.provide(ACCOUNT_AVATAR_STORE_KEY, memoryAvatarStore());
  app.provide(CLOUD_AVATAR_SYNC_STORE_KEY, memoryCloudAvatarSyncStore());
  app.provide(LOGOUT_HANDLER_KEY, async () => {});
  app.provide(
    GOAL_DRAFT_CHECKPOINT_KEY,
    createGoalDraftCheckpointStore(() => null),
  );
  if (desktop && desktopInstall.bridge) {
    app.provide(DESKTOP_BRIDGE_KEY, desktopInstall.bridge);
    app.provide(DESKTOP_AUTH_API_KEY, desktopInstall.bridge);
  }

  await router.push('/');
  await router.isReady();
  app.mount(options.container);

  let disposed = false;
  async function unmount() {
    if (disposed) return;
    disposed = true;
    app.unmount();
    serverState.dispose();
    desktopInstall.restore();
    restoreViewport();
    options.container.replaceChildren();
  }

  return {
    app,
    router,
    store,
    facts,
    setLocale(locale: string) {
      i18n.global.locale.value = locale as never;
    },
    unmount,
  };
}

/**
 * Story component wrapper. It reads the toolbar locale from Storybook's global
 * i18n instance and forwards it to the isolated application, so language
 * switching does not need a product-owned switcher.
 */
export function createPanoramaStoryHost(
  options: Omit<PanoramaMountOptions, 'container' | 'locale'>,
): Component {
  return defineComponent({
    name: 'PanoramaStoryHost',
    setup() {
      const { locale } = useI18n();
      const host = ref<HTMLElement | null>(null);
      let handle: PanoramaHandle | null = null;
      let active = true;

      onMounted(async () => {
        if (!host.value) return;
        const mounted = await mountPanoramaShell({
          ...options,
          container: host.value,
          locale: locale.value,
        });
        if (!active) {
          await mounted.unmount();
          return;
        }
        handle = mounted;
      });
      watch(locale, (value) => handle?.setLocale(value));
      onBeforeUnmount(() => {
        active = false;
        void handle?.unmount();
        handle = null;
      });
      return () =>
        h('div', {
          ref: host,
          'data-testid': 'panorama-story-host',
          style: {
            position: 'fixed',
            inset: '0',
            width: '100vw',
            height: '100vh',
            overflow: 'hidden',
          },
        });
    },
  });
}
