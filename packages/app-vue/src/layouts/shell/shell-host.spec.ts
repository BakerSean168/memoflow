/** @vitest-environment happy-dom */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { config, mount, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createI18n } from 'vue-i18n';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import { defineComponent, h, nextTick } from 'vue';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthenticationStore } from '@memoflow/account-ui';
import { installShellTestCleanup } from '../../test/shell-cleanup';
import { createAccountUiHost } from '../../di/account-ui-host';
import { ACCOUNT_UI_HOST_KEY } from '@memoflow/account-ui/host';
import { createSettingUiHost } from '../../di/setting-ui-host';
import { SETTING_UI_HOST_KEY } from '@memoflow/setting-ui/host';
import ShellHost from './ShellHost.vue';
import {
  MOBILE_SECTION_QUERY_KEY,
  MOBILE_SHELL_SECTIONS,
  isMobileKeyboardOpen,
  isTextEntryElement,
  resolveMobileSection,
  shouldNavigateMobileSection,
  withoutMobileSectionQuery,
} from './shell-fork';
import {
  formatMobileCapsuleCount,
  isMobileBusinessRoot,
  resolveMobileCapsuleActiveId,
  resolveMobileCapsuleNavigation,
} from './mobile-business-home';
import { MODULE_TITLE_KEYS, useAppShellStore } from './useAppShellStore';
import {
  ACCOUNT_SERVICE_KEY,
  DESKTOP_SYNC_STATUS_SERVICE_KEY,
  DESKTOP_UPDATE_SERVICE_KEY,
  LOGOUT_HANDLER_KEY,
  MOBILE_PAIRING_HANDSHAKE_KEY,
  MOBILE_PAIRING_PARSER_KEY,
  MOBILE_PAIRING_STORE_KEY,
  MOBILE_T3_SESSION_PORT_KEY,
  MOBILE_T3_WEBVIEW_PORT_KEY,
} from '../../di/keys';
import type {
  MobilePairingHandshakeOutcome,
  MobilePairingHandshakePort,
  MobilePairingSessionStore,
  MobileT3ReadOnlySessionPort,
  MobileT3SessionAvailability,
  MobileT3WebViewLifecycleSnapshot,
  MobileT3WebViewPort,
  PairingScope,
  PairingSecretRecord,
} from '../../di/keys';

const hostState = vi.hoisted(() => ({ desktop: false }));
/** Host seam for the account surfaces mounted on 「我」 (profile editor dialog). */
const accountServiceStub = {
  getMyProfile: vi.fn().mockResolvedValue({
    ok: true,
    data: {
      account: {
        id: 'account-1',
        status: 'Active',
        profile: {
          nickname: 'Mobile User',
          realName: null,
          avatarUrl: null,
          bio: null,
          gender: 'Unspecified',
          birthday: null,
        },
        version: 1,
        createdAt: 1,
        updatedAt: 1,
        closedAt: null,
      },
      cloudIdentity: null,
    },
  }),
  updateMyProfile: vi.fn(),
  closeAccount: vi.fn(),
};
const confirmState = vi.hoisted(() => ({
  calls: [] as unknown[],
  answer: false,
  call(options: unknown): Promise<boolean> {
    confirmState.calls.push(options);
    return Promise.resolve(confirmState.answer);
  },
}));
/** 胶囊计数的可编排来源（切片 3：0 / 9 / 99 / 99+ 形态）。 */
const badgeState = vi.hoisted(() => ({
  goal: 0,
  task: 0,
  routine: 0,
  schedule: 0,
  knowledge: 0,
  notification: 0,
}));

vi.mock('../../shared/utils/desktop-auth-recovery', () => ({
  hasDesktopAuthApi: () => hostState.desktop,
  getDesktopAuthApi: () => (hostState.desktop ? {} : null),
}));

// The leave protocol asks for confirmation through the shared `useConfirm`
// singleton; the refusal test drives that answer directly.
vi.mock('@memoflow/ui-vue-shadcn', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@memoflow/ui-vue-shadcn')>();
  return {
    ...actual,
    useConfirm: (options: unknown) => confirmState.call(options),
  };
});

vi.mock('vue-sonner', () => ({
  toast: { info: vi.fn() },
}));

// The fork decision is what this spec owns; the desktop shell has its own spec.
vi.mock('./AppShell.vue', async () => {
  const { defineComponent: define, h: render } = await import('vue');
  return {
    default: define({
      name: 'AppShell',
      render: () => render('div', { 'data-testid': 'desktop-shell-probe' }),
    }),
  };
});

// The business Home root renders the real TodayOverviewPanel; the shell spec
// owns the capsule bar and the routing, not the overview widgets.
vi.mock('./TodayOverviewPanel.vue', async () => {
  const { defineComponent: define, h: render } = await import('vue');
  return {
    default: define({
      name: 'TodayOverviewPanel',
      props: { active: { type: Boolean, default: false } },
      emits: ['open-route'],
      render: () => render('div', { 'data-testid': 'today-overview-probe' }),
    }),
  };
});

// Capsule counts come from the module data sources; the shell spec drives them
// explicitly so the 0 / 9 / 99 / 99+ shapes are deterministic.
vi.mock('./useCapsuleBadgeCounts', async () => {
  const { computed } = await import('vue');
  return {
    useCapsuleBadgeCounts: () => ({
      goal: computed(() => badgeState.goal),
      task: computed(() => badgeState.task),
      routine: computed(() => badgeState.routine),
      schedule: computed(() => badgeState.schedule),
      knowledge: computed(() => badgeState.knowledge),
    }),
  };
});

vi.mock('@memoflow/notification-ui', async (importOriginal) => {
  const { computed } = await import('vue');
  const actual = await importOriginal<typeof import('@memoflow/notification-ui')>();
  return {
    ...actual,
    useNotificationAttentionQuery: () => ({
      attentionCount: computed(() => badgeState.notification),
    }),
  };
});

installShellTestCleanup();
const accountHost = createAccountUiHost();
config.global.provide = {
  ...(config.global.provide ?? {}),
  [SETTING_UI_HOST_KEY as symbol]: createSettingUiHost(),
};

const GoalProbe = defineComponent({
  name: 'GoalProbe',
  render: () =>
    h('div', [
      h('div', { 'data-testid': 'goal-route-probe' }),
      h('input', { 'data-testid': 'text-entry-probe', type: 'text' }),
    ]),
});

/**
 * A text-entry probe inside the business route: the keyboard-collapse test
 * focuses its input and shrinks the visual viewport, mirroring a soft keyboard
 * with `adjustResize`.
 */
const TextEntryProbe = defineComponent({
  name: 'TextEntryProbe',
  render: () =>
    h('div', [
      h('div', { 'data-testid': 'root-route-probe' }),
      h('input', { 'data-testid': 'text-entry-probe', type: 'text' }),
    ]),
});

const TaskProbe = defineComponent({
  name: 'TaskProbe',
  render: () => h('div', { 'data-testid': 'task-route-probe' }),
});

const TaskDetailProbe = defineComponent({
  name: 'TaskDetailProbe',
  render: () => h('div', { 'data-testid': 'task-detail-probe' }),
});

/**
 * 既有登录入口的替身：AI 引导页的「连接服务器」必须进入这条既有路由，
 * 而不是另起一套地址输入或第二套登录流程。
 */
const AuthProbe = defineComponent({
  name: 'AuthProbe',
  render: () => h('div', { 'data-testid': 'auth-route-probe' }),
});

/**
 * 「我」页的设置入口复用既有 UserSettingsView（own header row + close event），
 * 这里用与 AppShell.spec 相同的 seam 替身，由 close 事件驱动关闭。
 */
const UserSettingsViewStub = defineComponent({
  name: 'UserSettingsView',
  props: {
    initialTab: { type: String, default: undefined },
  },
  emits: ['close'],
  setup(_props, { emit }) {
    return () =>
      h('div', { 'data-testid': 'user-settings-view-stub' }, [
        h(
          'button',
          {
            type: 'button',
            'data-testid': 'user-settings-view-return',
            onClick: () => emit('close'),
          },
          'Back',
        ),
      ]);
  },
});

const AccountProfileEditorDialogStub = defineComponent({
  name: 'AccountProfileEditorDialog',
  props: { open: { type: Boolean, default: false } },
  emits: ['update:open'],
  setup(props, { emit }) {
    return () =>
      props.open
        ? h('div', { 'data-testid': 'account-profile-editor-probe' }, [
            h(
              'button',
              {
                type: 'button',
                'data-testid': 'account-profile-editor-close',
                onClick: () => emit('update:open', false),
              },
              'Close',
            ),
          ])
        : null;
  },
});

function setViewport(width: number): void {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  window.dispatchEvent(new Event('resize'));
}

/** happy-dom 的窗口地址控制（打包壳 origin 场景用）。 */
function setHappyDomUrl(url: string): void {
  (window as unknown as { happyDOM: { setURL(value: string): void } }).happyDOM.setURL(url);
}

function installVisualViewport(initial: { height: number; offsetTop?: number }): {
  set: (height: number, offsetTop?: number) => void;
  restore: () => void;
} {
  const target = new EventTarget();
  const state = { height: initial.height, offsetTop: initial.offsetTop ?? 0 };
  const viewport = {
    get height() {
      return state.height;
    },
    get offsetTop() {
      return state.offsetTop;
    },
    width: 360,
    scale: 1,
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
  };
  const descriptor = Object.getOwnPropertyDescriptor(window, 'visualViewport');
  Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
  return {
    set(height: number, offsetTop = 0) {
      state.height = height;
      state.offsetTop = offsetTop;
      target.dispatchEvent(new Event('resize'));
    },
    restore() {
      if (descriptor) Object.defineProperty(window, 'visualViewport', descriptor);
      else Reflect.deleteProperty(window, 'visualViewport');
    },
  };
}

function createTestPairingStore() {
  const values = new Map<string, PairingSecretRecord>();
  const key = (scope: PairingScope) => `${scope.serverOrigin}|${scope.identityId}`;
  const store: MobilePairingSessionStore = {
    async load(scope) {
      return values.get(key(scope)) ?? null;
    },
    async replace(scope, record) {
      values.set(key(scope), record);
    },
    async clear(scope) {
      values.delete(key(scope));
    },
  };
  return { store, values };
}

function readyHandshakeOutcome(
  overrides: Partial<{
    baseUrl: string;
    environmentId: string;
    label: string;
  }> = {},
): MobilePairingHandshakeOutcome {
  return {
    status: 'ready',
    session: {
      baseUrl: overrides.baseUrl ?? 'http://192.168.1.20:4001',
      environmentId: overrides.environmentId ?? 'environment-a',
      identityId: 'desktop-identity-a',
      profileId: 'profile-a',
      grantId: 'grant-a',
      label: overrides.label ?? 'My Desktop',
      scopes: ['orchestration:read'],
      sessionExpiresAt: futureIso(60 * 60 * 1000),
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function createTestPairingHandshake(
  options: {
    connect?: (scope: PairingScope) => Promise<MobilePairingHandshakeOutcome>;
    retry?: (scope: PairingScope) => Promise<MobilePairingHandshakeOutcome>;
    forget?: (scope: PairingScope) => Promise<void>;
  } = {},
) {
  const calls = {
    connect: [] as PairingScope[],
    retry: [] as PairingScope[],
    forget: [] as PairingScope[],
    disconnect: 0,
  };
  const handshake: MobilePairingHandshakePort = {
    async connect(scope) {
      calls.connect.push(scope);
      return options.connect ? options.connect(scope) : readyHandshakeOutcome();
    },
    async retry(scope) {
      calls.retry.push(scope);
      return options.retry ? options.retry(scope) : readyHandshakeOutcome();
    },
    disconnect() {
      calls.disconnect += 1;
    },
    async forget(scope) {
      calls.forget.push(scope);
      if (options.forget) await options.forget(scope);
    },
  };
  return { handshake, calls };
}

function createTestPairingParser() {
  return {
    parse(raw: string) {
      const trimmed = raw.trim();
      let code = trimmed;
      const linkPrefix = 'memoflow://pair?code=';
      if (trimmed.startsWith(linkPrefix)) {
        try {
          code = decodeURIComponent(trimmed.slice(linkPrefix.length));
        } catch {
          return { ok: false as const, failure: { kind: 'format' as const } };
        }
      }
      if (!code.startsWith('MFPAIR1:')) {
        return { ok: false as const, failure: { kind: 'format' as const } };
      }
      const encoded = code.slice('MFPAIR1:'.length);
      try {
        const padded =
          encoded.replace(/-/gu, '+').replace(/_/gu, '/') +
          '='.repeat((4 - (encoded.length % 4)) % 4);
        const binary = atob(padded);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        const payload = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
        if (payload.version !== 1)
          return { ok: false as const, failure: { kind: 'format' as const } };
        for (const field of [
          'baseUrl',
          'environmentId',
          'identityId',
          'profileId',
          'grantId',
          'credential',
          'label',
          'expiresAt',
        ] as const) {
          if (payload[field] === undefined || payload[field] === null) {
            return { ok: false as const, failure: { kind: 'missing-fields' as const, field } };
          }
        }
        const url = new URL(payload.baseUrl as string);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') {
          return { ok: false as const, failure: { kind: 'format' as const, field: 'baseUrl' } };
        }
        if (Date.parse(payload.expiresAt as string) <= Date.now()) {
          return { ok: false as const, failure: { kind: 'expired' as const } };
        }
        return {
          ok: true as const,
          invite: {
            version: 1 as const,
            baseUrl: url.origin,
            environmentId: payload.environmentId as string,
            identityId: payload.identityId as string,
            profileId: payload.profileId as string,
            grantId: payload.grantId as string,
            credential: payload.credential as string,
            label: payload.label as string,
            expiresAt: payload.expiresAt as string,
          },
        };
      } catch {
        return { ok: false as const, failure: { kind: 'format' as const } };
      }
    },
  };
}

function signedInSession() {
  return {
    account: {
      id: 'account-1',
      email: 'mobile@example.com',
      name: 'Mobile User',
      emailVerified: true,
    },
    session: { id: 'session-1', expiresAt: '2099-01-01T00:00:00.000Z' },
  };
}

function futureIso(offsetMs = 5 * 60 * 1000): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

function b64url(value: string): string {
  const binary = Array.from(new TextEncoder().encode(value))
    .map((byte) => String.fromCharCode(byte))
    .join('');
  return btoa(binary).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}

/** Encode through the B2-a1-compatible shape used by pairing-invite fixtures. */
function pairCode(overrides: Record<string, unknown> = {}): string {
  const payload: Record<string, unknown> = {
    version: 1,
    baseUrl: 'http://192.168.1.20:4001/',
    environmentId: 'environment-a',
    identityId: 'identity-a',
    profileId: 'profile-a',
    grantId: 'grant-a',
    credential: 'pairing-credential-a',
    label: 'My Desktop',
    expiresAt: futureIso(),
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete payload[key];
    else payload[key] = value;
  }
  return `MFPAIR1:${b64url(JSON.stringify(payload))}`;
}

async function setTextarea(
  wrapper: ReturnType<typeof mountHost> extends Promise<infer T> ? any : never,
  value: string,
) {
  await wrapper.setValue(value);
}

/** 窄屏壳用到的文案；其余键缺失时 vue-i18n 回退到键名，不影响断言。 */
const i18n = createI18n({
  legacy: false,
  locale: 'zh-CN',
  messages: {
    'zh-CN': {
      common: { confirm: '确认', cancel: '取消' },
      nav: {
        capsule: {
          goal: '目标',
          task: '任务',
          routine: '例行',
          note: '知识库',
          notification: '通知',
        },
        schedule: '日程',
      },
      shell: {
        moduleNav: '模块导航',
        moduleWithCount: '{name}，{count} 项',
        mobile: {
          nav: { label: '主导航', me: '我', ai: 'AI 对话', business: '业务' },
          ai: {
            serverSection: '账号与同步',
            serverLabel: '当前服务器',
            serverUnknown: '尚未确认服务器',
            connectTitle: '登录 MemoFlow',
            connectDescription: '登录后，可配对你自己的电脑，通过电脑上已配置的 AI 进行对话。',
            connectAction: '登录 MemoFlow',
            connectedTitle: '连接你的电脑',
            notReadyDescription:
              '手机 AI 需要连接已配对的电脑。当前版本尚未开放配对，暂时无法对话。',
            unavailableDescription:
              '手机 AI 需要连接已配对的电脑。当前版本尚未开放配对，暂时无法对话。',
            prepareTitle: '准备连接',
            prepareSteps:
              '在电脑上登录同一账号并配置好 AI，保持桌面端运行，让手机和电脑连接同一局域网。',
            pairTitle: '配对电脑',
            pairDescription:
              '在电脑上开启远程配对并生成配对码后，把配对码或配对链接粘贴到下方，与这台手机建立连接。',
            pairInputLabel: '配对码',
            pairInputPlaceholder:
              '粘贴电脑端生成的配对码（MFPAIR1:...）或 memoflow://pair?code=... 链接',
            pairInputHintDeepLink: '已识别为配对链接，将从中提取配对码。',
            pairManualHint: '配对码仅保存在本机安全存储中，不会出现在日志或普通存储里。',
            pairAction: '配对',
            pairClearAction: '清空',
            pairManualTitle: '如何获取配对码',
            connectingTitle: '连接你的电脑',
            connectingDescription: '配对信息已保存，正在与电脑建立连接。',
            pairingPendingDescription: '正在与电脑兑换配对邀请并建立连接，请稍候。',
            pairingPendingProgress: '正在建立连接…',
            pairingPendingCancelAction: '取消等待',
            pairingEnvironmentLabel: '电脑环境',
            pairingReadyTitle: '已配对电脑',
            pairingReadyDescription: '这台手机已与电脑完成配对，当前配对会话有效。',
            pairingConnectionStatusLabel: '连接状态',
            pairingStatusConnected: '已连接',
            pairingStatusVerifying: '正在验证连接',
            pairingStatusDisconnected: '已断开',
            pairingReconnectAction: '重新连接',
            pairingDisconnectAction: '断开连接',
            pairingForgetAction: '忘记配对',
            pairingUnpairConfirmTitle: '解除配对？',
            pairingUnpairConfirmDescription:
              '解除配对后，本机保存的配对授权会被清除，旧授权将不可再用；如需继续使用，请重新配对。',
            pairingUnpairConfirmAction: '解除配对',
            pairingUnpairConfirmCancel: '取消',
            pairingUnpairErrorStorage:
              '解除配对失败：无法清除本机保存的配对记录。请检查本机安全存储后重试。',
            pairingUnpairErrorNativeUnavailable:
              '解除配对失败：当前设备不支持本地配对服务。请稍后在手机应用中重试。',
            pairingUnpairNoticeTitle: '已解除配对',
            pairingUnpairNoticeDescription:
              '旧的配对授权已失效，无法继续调用；如需再次使用，请重新配对。',
            pairingRetryAction: '重试',
            pairingRepairAction: '重新配对',
            pairingInvalidTitle: '配对已失效',
            pairingUncertainTitle: '需要新的配对邀请',
            pairingIssuePermissionDenied:
              '未获得本地网络访问权限。请在系统设置中允许访问本地网络后重试。',
            pairingIssueEnvironmentMismatch:
              '电脑环境与配对邀请不匹配。请在目标电脑上重新生成配对码后再配对。',
            pairingIssueExpired: '配对邀请已过期。请在电脑上重新生成配对码后再配对。',
            pairingIssueNetworkUnreachable:
              '无法连接到电脑。请确认手机与电脑在同一局域网、桌面端正在运行，然后重试。',
            pairingIssueDesktopRejected:
              '电脑端拒绝了这次配对请求。请在电脑上确认配对状态后重新生成配对码。',
            pairingIssueProtocolMismatch: '电脑端协议版本不兼容。请在电脑上更新后重新生成配对码。',
            pairingIssueExchangeUnknown:
              '配对请求已发出，但结果未知。为避免重复使用一次性邀请，请向电脑重新获取配对码。',
            pairingIssueNativeUnavailable: '当前设备不支持本地网络配对。请在手机应用中重试。',
            pairingIssueStorageError: '无法保存配对状态。请检查本机安全存储后重试。',
            pairingUnnamedLabel: '已配对的电脑',
            pairingExpired: '配对凭据已过期，请重新向电脑获取配对码。',
            unpairAction: '解除配对',
            pairingUnavailableHint: '当前宿主未提供安全配对存储，配对码只能临时使用。',
            pairingErrorFormat: '配对码格式无效，请确认粘贴的是完整的 MFPAIR1: 配对码或配对链接。',
            pairingErrorExpired: '配对码已过期，请在电脑上重新生成后再试。',
            pairingErrorMissing: '配对码缺少必填字段，请在电脑上重新生成完整配对码。',
            pairingField: {
              version: '配对码缺少版本号（version）。',
              baseUrl: '配对码缺少电脑地址（baseUrl）。',
              environmentId: '配对码缺少环境标识（environmentId）。',
              identityId: '配对码缺少身份标识（identityId）。',
              profileId: '配对码缺少配置标识（profileId）。',
              grantId: '配对码缺少授权标识（grantId）。',
              credential: '配对码缺少配对凭据（credential）。',
              label: '配对码缺少电脑名称（label）。',
              expiresAt: '配对码缺少过期时间（expiresAt）。',
            },
            t3ReadonlyReadyLabel: '只读会话已就绪',
            t3ReadonlyReadyReason: '已配对电脑的会话包含 orchestration:read 权限，可以连接。',
            t3ReadonlyReadyNextStep: '当前仅支持只读查看；发送消息、审批与命令分发尚未开放。',
            t3ReadonlyUnpairedLabel: '尚未配对电脑',
            t3ReadonlyUnpairedReason: '当前账号还没有已配对电脑的会话记录。',
            t3ReadonlyUnpairedNextStep: '请先在电脑上生成配对码，并在此页面完成配对。',
            t3ReadonlyPendingLabel: '配对兑换中',
            t3ReadonlyPendingReason: '配对邀请尚未与电脑完成兑换，暂时无法建立只读会话。',
            t3ReadonlyPendingNextStep: '请等待兑换完成；如长时间无响应可取消等待后重新获取配对码。',
            t3ReadonlyExpiredLabel: '配对会话已过期',
            t3ReadonlyExpiredReason: '配对会话已超过有效期，无法继续使用。',
            t3ReadonlyExpiredNextStep: '请在电脑上重新生成配对码并重新配对。',
            t3ReadonlyInvalidLabel: '配对会话已失效',
            t3ReadonlyInvalidReason: '配对会话已被标记为无效，无法继续使用。',
            t3ReadonlyInvalidNextStep: '请在电脑上重新生成配对码并重新配对。',
            t3ReadonlyScopeMissingLabel: '配对权限不足',
            t3ReadonlyScopeMissingReason: '当前配对会话缺少 orchestration:read 只读权限。',
            t3ReadonlyScopeMissingNextStep: '请在电脑上重新完成配对以授予只读权限。',
            t3ReadonlyAccountMismatchLabel: '配对账号不匹配',
            t3ReadonlyAccountMismatchReason: '当前配对会话属于其他账号，不能用于当前登录账号。',
            t3ReadonlyAccountMismatchNextStep: '请使用当前账号在电脑上重新配对。',
            t3ReadonlyHostUnavailableLabel: '当前宿主不支持只读会话',
            t3ReadonlyHostUnavailableReason: '当前宿主未装配只读会话端口，无法连接已配对的电脑。',
            t3ReadonlyHostUnavailableNextStep:
              '请在手机应用的移动端打开此页面；浏览器与桌面端仅提供配对入口。',
            t3ReadonlyPortErrorLabel: '无法读取配对会话状态',
            t3ReadonlyPortErrorReason: '读取本机配对会话时发生错误，无法确认会话是否可用。',
            t3ReadonlyPortErrorNextStep: '请检查本机安全存储后重试，或重新配对。',
          },
        },
        panel: {
          busyTransitionHint: '正在处理，请稍候',
          dirtyTransitionConfirmTitle: '确认离开？',
          dirtyTransitionConfirm: '当前有未保存的修改。',
        },
      },
    },
  },
});

async function mountHost(
  initialPath = '/',
  seed?: () => void,
  options?: {
    attachTo?: Element;
    logoutHandler?: () => Promise<void>;
    pairingStore?: MobilePairingSessionStore | null;
    pairingParser?: ReturnType<typeof createPairingInviteParser> | null;
    pairingHandshake?: MobilePairingHandshakePort | null;
    t3SessionPort?: MobileT3ReadOnlySessionPort | null;
    t3WebViewPort?: MobileT3WebViewPort | null;
  },
) {
  const pinia = createPinia();
  setActivePinia(pinia);
  seed?.();
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: TextEntryProbe },
      { path: '/auth', component: AuthProbe },
      { path: '/goals', component: GoalProbe },
      { path: '/tasks', component: TaskProbe },
      { path: '/tasks/:id', component: TaskDetailProbe },
    ],
  });
  await router.push(initialPath);
  await router.isReady();
  const wrapper = mount(ShellHost, {
    attachTo: options?.attachTo,
    global: {
      plugins: [pinia, router, i18n],
      provide: {
        [ACCOUNT_UI_HOST_KEY as symbol]: accountHost,
        [ACCOUNT_SERVICE_KEY as symbol]: accountServiceStub,
        ...(options?.logoutHandler
          ? { [LOGOUT_HANDLER_KEY as symbol]: options.logoutHandler }
          : {}),
        ...(options?.pairingStore
          ? { [MOBILE_PAIRING_STORE_KEY as symbol]: options.pairingStore }
          : {}),
        ...(options?.pairingParser
          ? { [MOBILE_PAIRING_PARSER_KEY as symbol]: options.pairingParser }
          : {}),
        ...(options?.pairingHandshake
          ? { [MOBILE_PAIRING_HANDSHAKE_KEY as symbol]: options.pairingHandshake }
          : {}),
        ...(options?.t3SessionPort
          ? { [MOBILE_T3_SESSION_PORT_KEY as symbol]: options.t3SessionPort }
          : {}),
        ...(options?.t3WebViewPort
          ? { [MOBILE_T3_WEBVIEW_PORT_KEY as symbol]: options.t3WebViewPort }
          : {}),
      },
      stubs: {
        UserSettingsView: UserSettingsViewStub,
        AccountProfileEditorDialog: AccountProfileEditorDialogStub,
      },
    },
  });
  await flushPromises();
  return { wrapper, router, store: useAppShellStore() };
}

/**
 * Mount the shell the way the app does: the root `<router-view>` renders the
 * shell route, whose children are the module routes. This keeps the nested
 * `<router-view>` depth identical to production (the business home renders the
 * *child* route, never the shell route again).
 */
async function mountAppShaped(initialPath = '/') {
  const pinia = createPinia();
  setActivePinia(pinia);
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      {
        path: '/',
        component: ShellHost,
        children: [
          { path: '', component: TextEntryProbe },
          { path: 'goals', component: GoalProbe },
          { path: 'tasks', component: TaskProbe },
          { path: 'tasks/:id', component: TaskDetailProbe },
        ],
      },
    ],
  });
  await router.push(initialPath);
  await router.isReady();
  const wrapper = mount(
    defineComponent({
      name: 'AppRoot',
      render: () => h(RouterView),
    }),
    {
      global: {
        plugins: [pinia, router, i18n],
        provide: {
          [ACCOUNT_UI_HOST_KEY as symbol]: accountHost,
          [ACCOUNT_SERVICE_KEY as symbol]: accountServiceStub,
        },
        stubs: {
          UserSettingsView: UserSettingsViewStub,
          AccountProfileEditorDialog: AccountProfileEditorDialogStub,
        },
      },
    },
  );
  await flushPromises();
  return { wrapper, router, store: useAppShellStore() };
}

beforeEach(() => {
  confirmState.calls.length = 0;
  confirmState.answer = false;
  hostState.desktop = false;
  badgeState.goal = 0;
  badgeState.task = 0;
  badgeState.routine = 0;
  badgeState.schedule = 0;
  badgeState.knowledge = 0;
  badgeState.notification = 0;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
});

describe('ShellHost narrow-screen fork', () => {
  it.each([
    [767, 'mobile'],
    [768, 'desktop'],
    [800, 'desktop'],
    [1024, 'desktop'],
    [1280, 'desktop'],
  ])('selects %ipx web viewport → %s shell', async (width, expected) => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    const { wrapper } = await mountHost('/');
    expect(wrapper.find('[data-testid="mobile-shell"]').exists()).toBe(expected === 'mobile');
    expect(wrapper.find('[data-testid="desktop-shell-probe"]').exists()).toBe(
      expected === 'desktop',
    );
  });

  it('keeps the desktop shell at every width in Electron', async () => {
    hostState.desktop = true;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const { wrapper } = await mountHost('/');
    expect(wrapper.find('[data-testid="desktop-shell-probe"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="mobile-shell"]').exists()).toBe(false);
  });

  it('never mounts desktop controls or restores persisted tabs on the mobile shell', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 375 });
    const { wrapper, router, store } = await mountHost('/', () => {
      const seeded = useAppShellStore();
      seeded.openTab({
        module: 'goal',
        route: '/goals',
        title: 'Goals',
        titleKey: MODULE_TITLE_KEYS.goal,
        intent: 'deeplink',
      });
    });
    // The URL keeps the business deep link instead of being rewritten to the tab.
    await router.push('/goals');
    await flushPromises();
    expect(router.currentRoute.value.fullPath).toBe('/goals');
    expect(store.tabs).toHaveLength(1);
    expect(store.activeTab?.route).toBe('/goals');
    expect(wrapper.find('[data-testid="desktop-shell-probe"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="mobile-shell"]').attributes('data-mobile-section')).toBe(
      'business',
    );
    expect(wrapper.find('[data-testid="goal-route-probe"]').exists()).toBe(true);

    // Regression lock: no desktop chrome may leak into the mobile shell.
    for (const testId of [
      'window-header',
      'window-header-drag-surface',
      'shell-primary-capsules',
      'shell-utility-capsules',
      'shell-right-panel-toggle',
      'shell-account-card',
      'business-panel',
      'business-panel-focus-toggle',
    ]) {
      expect(wrapper.find(`[data-testid="${testId}"]`).exists()).toBe(false);
    }
    expect(wrapper.find('[data-testid="mobile-bottom-nav"]').exists()).toBe(true);
  });

  it('derives the selected section from the committed URL', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const me = await mountHost(`/?${MOBILE_SECTION_QUERY_KEY}=me`);
    expect(me.wrapper.get('[data-testid="mobile-shell"]').attributes('data-mobile-section')).toBe(
      'me',
    );
    const ai = await mountHost(`/?${MOBILE_SECTION_QUERY_KEY}=ai`);
    expect(ai.wrapper.get('[data-testid="mobile-shell"]').attributes('data-mobile-section')).toBe(
      'ai',
    );
    const home = await mountHost('/');
    expect(home.wrapper.get('[data-testid="mobile-shell"]').attributes('data-mobile-section')).toBe(
      'business',
    );
  });

  it('keeps the business URL when the viewport narrows into the mobile shell', async () => {
    const { wrapper, router } = await mountHost('/goals');
    expect(wrapper.find('[data-testid="desktop-shell-probe"]').exists()).toBe(true);
    setViewport(390);
    await nextTick();
    await flushPromises();
    expect(wrapper.find('[data-testid="mobile-shell"]').exists()).toBe(true);
    expect(router.currentRoute.value.fullPath).toBe('/goals');
  });

  it('strips the mobile section query when the viewport widens back to desktop', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const { wrapper, router } = await mountHost(`/?${MOBILE_SECTION_QUERY_KEY}=ai`);
    expect(wrapper.find('[data-testid="mobile-shell"]').exists()).toBe(true);
    expect(router.currentRoute.value.query[MOBILE_SECTION_QUERY_KEY]).toBe('ai');

    setViewport(1280);
    await nextTick();
    await flushPromises();

    expect(wrapper.find('[data-testid="desktop-shell-probe"]').exists()).toBe(true);
    expect(router.currentRoute.value.path).toBe('/');
    expect(router.currentRoute.value.query[MOBILE_SECTION_QUERY_KEY]).toBeUndefined();
  });

  it('defers the shell swap while an edit is still dirty', async () => {
    const { wrapper, store } = await mountHost('/goals');
    store.setSurfaceStatus('dirty');
    setViewport(390);
    await nextTick();
    await flushPromises();
    expect(wrapper.find('[data-testid="desktop-shell-probe"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="mobile-shell"]').exists()).toBe(false);

    store.setSurfaceStatus('clean');
    await nextTick();
    expect(wrapper.find('[data-testid="mobile-shell"]').exists()).toBe(true);
  });
});

/** Wait for the shell's rAF-throttled keyboard sync to run. */
async function settleKeyboard(): Promise<void> {
  await flushPromises();
  await new Promise((resolve) => setTimeout(resolve, 40));
  await nextTick();
  await flushPromises();
}

describe('MobileShell slice 2 — three-entry bottom bar', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 360 });
  });

  it('renders the fixed 我 / AI 对话 / 业务 order, equal thirds, with the selected tab marked', async () => {
    const { wrapper } = await mountHost(`/?${MOBILE_SECTION_QUERY_KEY}=me`);
    const nav = wrapper.get('[data-testid="mobile-bottom-nav"]');
    expect(nav.classes()).toContain('grid');
    expect(nav.classes()).toContain('grid-cols-3');
    // 56px bar; the bottom safe-area inset is added to this element exactly once.
    expect(nav.classes()).toContain('shrink-0');
    expect(nav.classes()).toContain('bg-background');
    // happy-dom drops `env()` declarations from inline styles, so the safe-area
    // contract is asserted on the component source itself.
    const shellSource = readFileSync(resolve(__dirname, '../shell/MobileShell.vue'), 'utf8');
    expect(shellSource.match(/env\(safe-area-inset-top/g)).toHaveLength(1);
    expect(shellSource.match(/env\(safe-area-inset-bottom/g)).toHaveLength(1);
    expect(shellSource).toContain("paddingTop: 'env(safe-area-inset-top, 0px)'");
    expect(shellSource).toContain("paddingBottom: 'env(safe-area-inset-bottom, 0px)'");
    expect(shellSource).not.toContain('env(safe-area-inset-left');
    expect(shellSource).not.toContain('env(safe-area-inset-right');

    const tabs = nav.findAll('button');
    expect(tabs).toHaveLength(3);
    expect(MOBILE_SHELL_SECTIONS).toEqual(['me', 'ai', 'business']);
    expect(tabs.map((tab) => tab.attributes('data-testid'))).toEqual([
      'mobile-tab-me',
      'mobile-tab-ai',
      'mobile-tab-business',
    ]);
    for (const tab of tabs) {
      // 120×56 cell at 360px, 22px icon above a 12px label.
      expect(tab.classes()).toContain('h-14');
      expect(tab.classes()).toContain('min-w-0');
      expect(tab.classes()).toContain('text-xs');
      expect(tab.classes()).toContain('flex-col');
      expect(tab.find('svg').classes()).toContain('h-[22px]');
      expect(tab.find('svg').classes()).toContain('w-[22px]');
    }

    // Only the committed section carries aria-current and the active styling.
    expect(tabs[0]?.attributes('aria-current')).toBe('page');
    expect(tabs[0]?.attributes('data-mobile-tab-active')).toBe('true');
    expect(tabs[0]?.classes()).toContain('bg-accent');
    expect(tabs[0]?.classes()).toContain('font-semibold');
    expect(tabs[0]?.classes()).toContain('text-primary');
    expect(tabs[1]?.attributes('aria-current')).toBeUndefined();
    expect(tabs[2]?.attributes('aria-current')).toBeUndefined();
  });

  it('follows the committed URL for every section and falls back to business on module deep links', async () => {
    const { wrapper, router } = await mountHost('/');
    const selectedTestId = (): string | undefined =>
      wrapper
        .findAll('[data-testid^="mobile-tab-"]')
        .find((tab) => tab.attributes('aria-current') === 'page')
        ?.attributes('data-testid');

    expect(selectedTestId()).toBe('mobile-tab-business');

    await router.push(`/?${MOBILE_SECTION_QUERY_KEY}=ai`);
    await flushPromises();
    expect(selectedTestId()).toBe('mobile-tab-ai');
    expect(wrapper.get('[data-testid="mobile-shell"]').attributes('data-mobile-section')).toBe(
      'ai',
    );

    await router.push('/goals');
    await flushPromises();
    expect(selectedTestId()).toBe('mobile-tab-business');
    expect(wrapper.find('[data-testid="goal-route-probe"]').exists()).toBe(true);
  });

  it('asks once for an approved dirty section switch', async () => {
    confirmState.answer = true;
    const { wrapper, router, store } = await mountHost('/goals');
    store.setSurfaceStatus('dirty');
    await wrapper.get('[data-testid="mobile-tab-me"]').trigger('click');
    await flushPromises();
    expect(confirmState.calls).toHaveLength(1);
    expect(router.currentRoute.value.fullPath).toBe(`/?${MOBILE_SECTION_QUERY_KEY}=me`);
  });

  it('replaces history on a first-level switch so repeated taps never stack entries', async () => {
    const { wrapper, router } = await mountHost('/');
    const history = router.options.history;
    const push = vi.spyOn(history, 'push');
    const replace = vi.spyOn(history, 'replace');

    // trigger() only waits for Vue's next tick. During a burst earlier
    // navigations can be cancelled, so wait for the successful commit.
    async function switchTabs(...tabs: string[]): Promise<void> {
      const committed = new Promise<void>((resolve) => {
        const stop = router.afterEach((_to, _from, failure) => {
          if (failure) return;
          stop();
          resolve();
        });
      });
      for (const tab of tabs) {
        await wrapper.get(`[data-testid="mobile-tab-${tab}"]`).trigger('click');
      }
      await committed;
      await nextTick();
    }

    await switchTabs('me');
    expect(router.currentRoute.value.fullPath).toBe(`/?${MOBILE_SECTION_QUERY_KEY}=me`);
    expect(wrapper.get('[data-testid="mobile-shell"]').attributes('data-mobile-section')).toBe(
      'me',
    );

    await switchTabs('ai');
    expect(router.currentRoute.value.fullPath).toBe(`/?${MOBILE_SECTION_QUERY_KEY}=ai`);

    await switchTabs('me', 'ai', 'business');
    expect(router.currentRoute.value.fullPath).toBe('/');
    expect(push).not.toHaveBeenCalled();
    expect(replace).toHaveBeenCalled();

    // Re-tapping the selected root is a no-op.
    const navigate = vi.spyOn(router, 'replace');
    const businessTab = wrapper.get('[data-testid="mobile-tab-business"]');
    await businessTab.trigger('click');
    await businessTab.trigger('click');
    await flushPromises();
    expect(navigate).not.toHaveBeenCalled();
    expect(router.currentRoute.value.fullPath).toBe('/');
  });

  it('keeps one mounted page at a time — the previous route is swapped, not cached', async () => {
    const { wrapper, router } = await mountHost('/');
    // The business root mounts the Home root panel, not the route component.
    expect(wrapper.find('[data-testid="mobile-business-home"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="today-overview-probe"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="text-entry-probe"]').exists()).toBe(false);

    await router.push(`/?${MOBILE_SECTION_QUERY_KEY}=ai`);
    await flushPromises();
    // Same root route, different section: the AI section mounts exactly one
    // content view (the whole-page connection guide, slice 5), and no KeepAlive
    // copies exist in the shell.
    expect(wrapper.findAll('[data-testid="mobile-shell-content"]')).toHaveLength(1);
    expect(wrapper.findAll('[data-testid="mobile-ai-guide"]')).toHaveLength(1);
    expect(wrapper.find('[data-testid="goal-route-probe"]').exists()).toBe(false);
  });

  it('does not change URL, selection or the in-progress edit when the leave check refuses', async () => {
    confirmState.calls.length = 0;
    confirmState.answer = false;
    // The narrow business shell declares its own business surface, so the leave
    // protocol gates a dirty module page even without a desktop BusinessTab.
    const { wrapper, router, store } = await mountHost('/goals');
    const input = wrapper.get('[data-testid="text-entry-probe"]');
    (input.element as HTMLInputElement).value = 'draft in progress';
    store.setSurfaceStatus('dirty');

    // A dirty surface refuses to leave unless the user confirms; declining the
    // confirmation must leave the committed URL, the selection and the draft
    // exactly as they were.
    const before = router.currentRoute.value.fullPath;
    await wrapper.get('[data-testid="mobile-tab-me"]').trigger('click');
    await flushPromises();

    expect(confirmState.calls).toHaveLength(1);
    expect(router.currentRoute.value.fullPath).toBe(before);
    expect(wrapper.get('[data-testid="mobile-shell"]').attributes('data-mobile-section')).toBe(
      'business',
    );
    expect(wrapper.get('[data-testid="mobile-tab-business"]').attributes('aria-current')).toBe(
      'page',
    );
    expect(
      (wrapper.get('[data-testid="text-entry-probe"]').element as HTMLInputElement).value,
    ).toBe('draft in progress');
    expect(store.surfaceStatus).toBe('dirty');
    expect(store.businessControl).toBeNull();

    // A busy surface is refused outright (no confirmation dialog), and the
    // committed URL still does not move.
    confirmState.calls.length = 0;
    store.setSurfaceStatus('busy');
    await wrapper.get('[data-testid="mobile-tab-ai"]').trigger('click');
    await flushPromises();
    expect(confirmState.calls).toHaveLength(0);
    expect(router.currentRoute.value.fullPath).toBe(before);
    expect(wrapper.get('[data-testid="mobile-tab-business"]').attributes('aria-current')).toBe(
      'page',
    );
  });

  it('collapses the bottom bar while a soft keyboard is open and restores it when it closes', async () => {
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });
    const viewport = installVisualViewport({ height: 800 });
    try {
      const { wrapper } = await mountHost('/goals', undefined, { attachTo: document.body });
      const nav = wrapper.get('[data-testid="mobile-bottom-nav"]');
      const shell = wrapper.get('[data-testid="mobile-shell"]');
      expect(shell.attributes('data-mobile-keyboard-open')).toBe('false');

      const input = wrapper.get('[data-testid="text-entry-probe"]');
      (input.element as HTMLInputElement).focus();
      expect(document.activeElement).toBe(input.element);
      viewport.set(480);
      await settleKeyboard();
      expect(shell.attributes('data-mobile-keyboard-open')).toBe('true');
      // v-show hides the bar in place, restoring it on blur without remounting.
      expect(nav.attributes('style')).toContain('display: none');

      viewport.set(800);
      await settleKeyboard();
      expect(shell.attributes('data-mobile-keyboard-open')).toBe('false');
      expect(nav.attributes('style') ?? '').not.toContain('display: none');

      // Focusing a non-text control or a viewport that did not shrink never
      // collapses the bar.
      (input.element as HTMLInputElement).blur();
      const button = document.createElement('button');
      document.body.appendChild(button);
      button.focus();
      await settleKeyboard();
      expect(shell.attributes('data-mobile-keyboard-open')).toBe('false');
      button.remove();
    } finally {
      viewport.restore();
    }
  });
});

describe('MobileBusinessHome slice 3 — six capsules, counts and module routing', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 360 });
  });

  it('renders the six registered capsules in navigation order with the shared count basis', async () => {
    badgeState.goal = 0;
    badgeState.task = 9;
    badgeState.routine = 99;
    badgeState.schedule = 100;
    badgeState.knowledge = 3;
    badgeState.notification = 7;
    const { wrapper } = await mountHost('/');
    const capsules = wrapper.findAll('[data-testid^="mobile-capsule-"]');
    expect(capsules.map((entry) => entry.attributes('data-testid'))).toEqual([
      'mobile-capsule-goal',
      'mobile-capsule-task',
      'mobile-capsule-routine',
      'mobile-capsule-note',
      'mobile-capsule-schedule',
      'mobile-capsule-notification',
    ]);

    // Count shapes: 0 stays visible (weakened), 9 / 99 keep their digits and
    // 100 overflows to 99+.
    expect(capsules[0]?.find('span').text()).toBe('0');
    expect(capsules[0]?.find('span').classes()).toContain('text-muted-foreground');
    expect(capsules[1]?.find('span').text()).toBe('9');
    expect(capsules[2]?.find('span').text()).toBe('99');
    expect(capsules[3]?.find('span').text()).toBe('3');
    expect(capsules[4]?.find('span').text()).toBe('99+');
    expect(capsules[5]?.find('span').text()).toBe('7');

    // The screen reader hears the module name and the real count.
    expect(capsules[1]?.attributes('aria-label')).toBe('任务，9 项');
    expect(capsules[0]?.attributes('aria-label')).toBe('目标，0 项');
  });

  it('keeps the 360px budget: 54×44 hit area, 18px icon, 24px count slot', async () => {
    const { wrapper } = await mountHost('/');
    const header = wrapper.get('[data-testid="mobile-business-header"]');
    const nav = wrapper.get('[data-testid="mobile-business-capsules"]');
    // Header row: horizontal padding 8 on each side, 4 between capsules.
    expect(nav.classes()).toContain('overflow-x-auto');
    expect(nav.classes()).toContain('px-2');
    expect(nav.classes()).toContain('py-1');
    expect(nav.classes()).toContain('gap-1');
    expect(header.exists()).toBe(true);

    for (const capsule of wrapper.findAll('[data-testid^="mobile-capsule-"]')) {
      // 44px tall hit area that grows with its content instead of shrinking.
      expect(capsule.classes()).toContain('h-11');
      expect(capsule.classes()).toContain('flex-1');
      expect(capsule.classes()).toContain('min-w-max');
      expect(capsule.classes()).toContain('px-1');
      expect(capsule.classes()).toContain('gap-1');
      expect(capsule.find('svg').classes()).toContain('size-[18px]');
      const slot = capsule.find('span');
      expect(slot.classes()).toContain('min-w-6');
      expect(slot.classes()).toContain('text-xs');
      expect(slot.classes()).toContain('tabular-nums');
    }
  });

  it('swaps the Home root for a single module router view in the same position', async () => {
    const { wrapper, router } = await mountAppShaped('/');
    // The business root shows the overview panel, not the route component.
    expect(wrapper.find('[data-testid="today-overview-probe"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="root-route-probe"]').exists()).toBe(false);
    // #1690: the mobile knowledge entry is hidden from the business home.
    expect(wrapper.find('[data-testid="mobile-knowledge-entry"]').exists()).toBe(false);

    await router.push('/goals');
    await flushPromises();
    // Inside a module the same position holds exactly one router view.
    expect(wrapper.find('[data-testid="today-overview-probe"]').exists()).toBe(false);
    expect(wrapper.findAll('[data-testid="goal-route-probe"]')).toHaveLength(1);
  });

  it('pushes from Home, replaces between modules and never stacks the same route twice', async () => {
    const { wrapper, router } = await mountHost('/');
    const push = vi.spyOn(router, 'push');
    const replace = vi.spyOn(router, 'replace');

    // Home → module is a push.
    await wrapper.get('[data-testid="mobile-capsule-goal"]').trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.path).toBe('/goals');
    expect(push).toHaveBeenCalledTimes(1);
    expect(replace).not.toHaveBeenCalled();

    // Module → module is a replace: the previous module is not kept in history.
    push.mockClear();
    await wrapper.get('[data-testid="mobile-capsule-task"]').trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.path).toBe('/tasks');
    expect(replace).toHaveBeenCalledTimes(1);
    expect(push).not.toHaveBeenCalled();

    // The same route again never pushes a duplicate entry.
    push.mockClear();
    replace.mockClear();
    await wrapper.get('[data-testid="mobile-capsule-task"]').trigger('click');
    await flushPromises();
    expect(push).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    expect(router.currentRoute.value.path).toBe('/tasks');
  });

  it('keeps the back path correct: 目标 → 任务 → 详情 → 返回', async () => {
    const { wrapper, router } = await mountHost('/');
    await wrapper.get('[data-testid="mobile-capsule-goal"]').trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.path).toBe('/goals');

    await wrapper.get('[data-testid="mobile-capsule-task"]').trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.path).toBe('/tasks');

    // A module detail is pushed by the module itself.
    await router.push('/tasks/7');
    await flushPromises();
    expect(wrapper.find('[data-testid="task-detail-probe"]').exists()).toBe(true);

    router.back();
    await flushPromises();
    expect(router.currentRoute.value.path).toBe('/tasks');

    router.back();
    await flushPromises();
    expect(router.currentRoute.value.path).toBe('/');
    expect(wrapper.find('[data-testid="today-overview-probe"]').exists()).toBe(true);
  });

  it('highlights the current module including details and never mis-selects Home', async () => {
    const { wrapper, router } = await mountHost('/');
    const activeIds = (): string[] =>
      wrapper
        .findAll('[data-mobile-capsule-active="true"]')
        .map((entry) => entry.attributes('data-testid'));
    expect(activeIds()).toEqual([]);

    await router.push('/goals');
    await flushPromises();
    expect(activeIds()).toEqual(['mobile-capsule-goal']);

    await router.push('/goals/7');
    await flushPromises();
    expect(activeIds()).toEqual(['mobile-capsule-goal']);
    expect(wrapper.get('[data-testid="mobile-capsule-goal"]').attributes('aria-current')).toBe(
      'page',
    );
  });

  it('returns to the business Home when 业务 is pressed again on a module page', async () => {
    const { wrapper, router } = await mountHost('/goals');
    const replace = vi.spyOn(router, 'replace');
    await wrapper.get('[data-testid="mobile-tab-business"]').trigger('click');
    await flushPromises();
    expect(replace).toHaveBeenCalledTimes(1);
    expect(router.currentRoute.value.path).toBe('/');
    expect(wrapper.find('[data-testid="today-overview-probe"]').exists()).toBe(true);

    // Already at the business root: pressing it again changes nothing.
    replace.mockClear();
    await wrapper.get('[data-testid="mobile-tab-business"]').trigger('click');
    await flushPromises();
    expect(replace).not.toHaveBeenCalled();
    expect(router.currentRoute.value.path).toBe('/');
  });

  it('keeps no tab state across leaving and re-entering the business section', async () => {
    const { wrapper, router, store } = await mountHost('/');
    await wrapper.get('[data-testid="mobile-capsule-goal"]').trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.path).toBe('/goals');
    expect(store.tabs).toHaveLength(0);
    expect(store.activeTabId).toBeNull();

    await wrapper.get('[data-testid="mobile-tab-me"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid="mobile-tab-business"]').trigger('click');
    await flushPromises();

    // Re-entering the business section starts from the Home root, with no
    // restored tab and no restored module page.
    expect(router.currentRoute.value.path).toBe('/');
    expect(store.tabs).toHaveLength(0);
    expect(wrapper.find('[data-testid="today-overview-probe"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="goal-route-probe"]').exists()).toBe(false);
  });
});

describe('mobile business home logic', () => {
  it('formats the count shapes: 0 weakened, 99+, unknown dash', () => {
    expect(formatMobileCapsuleCount(0)).toEqual({
      text: '0',
      unknown: false,
      zero: true,
      overflow: false,
    });
    expect(formatMobileCapsuleCount(9)).toEqual({
      text: '9',
      unknown: false,
      zero: false,
      overflow: false,
    });
    expect(formatMobileCapsuleCount(99)).toEqual({
      text: '99',
      unknown: false,
      zero: false,
      overflow: false,
    });
    expect(formatMobileCapsuleCount(100)).toEqual({
      text: '99+',
      unknown: false,
      zero: false,
      overflow: true,
    });
    expect(formatMobileCapsuleCount(null)).toEqual({
      text: '—',
      unknown: true,
      zero: false,
      overflow: false,
    });
  });

  it('selects the owning module for details and nothing on the Home root', () => {
    const entries = [
      { id: 'goal', label: '目标', route: '/goals', icon: (() => null) as never, count: 0 },
      { id: 'task', label: '任务', route: '/tasks', icon: (() => null) as never, count: 0 },
    ];
    expect(resolveMobileCapsuleActiveId(entries, '/')).toBeNull();
    expect(resolveMobileCapsuleActiveId(entries, '/goals')).toBe('goal');
    expect(resolveMobileCapsuleActiveId(entries, '/goals/7')).toBe('goal');
    expect(resolveMobileCapsuleActiveId(entries, '/tasks/7')).toBe('task');
    expect(resolveMobileCapsuleActiveId(entries, '/settings')).toBeNull();
  });

  it('resolves the navigation kind for the capsule bar', () => {
    expect(isMobileBusinessRoot('/')).toBe(true);
    expect(isMobileBusinessRoot('/goals')).toBe(false);
    expect(resolveMobileCapsuleNavigation('/', '/goals')).toBe('push');
    expect(resolveMobileCapsuleNavigation('/goals', '/tasks')).toBe('replace');
    expect(resolveMobileCapsuleNavigation('/goals/7', '/goals')).toBe('replace');
    expect(resolveMobileCapsuleNavigation('/goals', '/goals')).toBe('none');
  });

  it('navigates a first-level tab only when the section is not at its root', () => {
    expect(shouldNavigateMobileSection('business', 'me')).toBe(true);
    expect(shouldNavigateMobileSection('business', 'business', { atSectionRoot: true })).toBe(
      false,
    );
    expect(shouldNavigateMobileSection('business', 'business', { atSectionRoot: false })).toBe(
      true,
    );
    expect(shouldNavigateMobileSection('me', 'me')).toBe(false);
  });
});

describe('shell fork keyboard helpers', () => {
  it('detects a soft keyboard only when the visual viewport is meaningfully inset', () => {
    expect(isMobileKeyboardOpen({ layoutHeight: 800, visualHeight: 800, visualOffsetTop: 0 })).toBe(
      false,
    );
    expect(isMobileKeyboardOpen({ layoutHeight: 800, visualHeight: 780, visualOffsetTop: 0 })).toBe(
      false,
    );
    expect(isMobileKeyboardOpen({ layoutHeight: 800, visualHeight: 480, visualOffsetTop: 0 })).toBe(
      true,
    );
    expect(isMobileKeyboardOpen({ layoutHeight: 800, visualHeight: 480, visualOffsetTop: 0 })).toBe(
      true,
    );
    // Panned visual viewport: the offset counts toward the covered area.
    expect(
      isMobileKeyboardOpen({ layoutHeight: 800, visualHeight: 600, visualOffsetTop: 200 }),
    ).toBe(false);
    expect(
      isMobileKeyboardOpen({ layoutHeight: 800, visualHeight: null, visualOffsetTop: 0 }),
    ).toBe(false);
  });

  it('treats only editable text controls as text entry', () => {
    const text = document.createElement('input');
    text.type = 'text';
    expect(isTextEntryElement(text)).toBe(true);

    const search = document.createElement('input');
    search.type = 'search';
    expect(isTextEntryElement(search)).toBe(true);

    const readOnly = document.createElement('input');
    readOnly.type = 'text';
    readOnly.readOnly = true;
    expect(isTextEntryElement(readOnly)).toBe(false);

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    expect(isTextEntryElement(checkbox)).toBe(false);

    const button = document.createElement('button');
    expect(isTextEntryElement(button)).toBe(false);

    const textarea = document.createElement('textarea');
    expect(isTextEntryElement(textarea)).toBe(true);
    textarea.readOnly = true;
    expect(isTextEntryElement(textarea)).toBe(false);

    const editable = document.createElement('div');
    editable.contentEditable = 'true';
    expect(isTextEntryElement(editable)).toBe(true);

    expect(isTextEntryElement(null)).toBe(false);
  });
});

describe('MobileMePage slice 4 — 我 page, settings, sign-out', () => {
  let logoutCalls: number;

  beforeEach(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 360 });
    confirmState.calls.length = 0;
    confirmState.answer = false;
    logoutCalls = 0;
  });

  it('renders the 我 page as a traditional mobile user page with real identity and no fake actions', async () => {
    const { wrapper } = await mountHost(`/?${MOBILE_SECTION_QUERY_KEY}=me`);

    // No desktop chrome / account popover menu leaks into the mobile 我 page.
    for (const testId of [
      'shell-account-card',
      'shell-account-card-panel',
      'shell-account-identity',
      'shell-settings-dialog',
      'window-header',
    ]) {
      expect(wrapper.find(`[data-testid="${testId}"]`).exists()).toBe(false);
    }

    const page = wrapper.get('[data-testid="mobile-me-page"]');
    expect(page.exists()).toBe(true);
    // Without a host sync/update service the two rows are hidden outright (A2):
    // no read-only note and no dead action.
    expect(wrapper.find('[data-testid="mobile-me-services"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="mobile-me-sync-row"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="mobile-me-update-row"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="sync-status-indicator"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="desktop-update-shell-indicator"]').exists()).toBe(false);

    // Real identity + entry points live inside the page.
    expect(wrapper.find('[data-testid="mobile-me-profile"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="mobile-me-settings"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="mobile-me-sign-out"]').exists()).toBe(true);
  });

  it('shows the current server address only from a real source, never a bundled localhost origin', async () => {
    const { resolveMobileServerAddress } = await import('./mobile-me-page');
    expect(resolveMobileServerAddress({ pageOrigin: 'https://memoflow.example.com' })).toBe(
      'https://memoflow.example.com',
    );
    expect(resolveMobileServerAddress({ runtimeBaseUrl: 'https://self.example.com/api' })).toBe(
      'https://self.example.com',
    );
    expect(
      resolveMobileServerAddress({ pageOrigin: 'https://localhost', runtimeBaseUrl: null }),
    ).toBeNull();
    expect(resolveMobileServerAddress({ pageOrigin: 'not-a-url' })).toBeNull();
  });

  it('uses Android back for the settings dialog before router history and releases the listener', async () => {
    const remove = vi.fn();
    const addListener = vi.fn(
      (_name: string, _callback: (event: { canGoBack: boolean }) => void) => ({ remove }),
    );
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: { App: { addListener } },
    });
    const { wrapper, router } = await mountHost('/?section=me');
    const back = vi.spyOn(router, 'back').mockImplementation(() => {});
    expect(addListener).toHaveBeenCalledWith('backButton', expect.any(Function));
    const onBack = addListener.mock.calls[0]![1];
    await wrapper.get('[data-testid="mobile-me-settings"]').trigger('click');
    await flushPromises();
    const dialog = '[data-testid="mobile-me-settings-dialog"]';
    expect(document.querySelector(dialog)).not.toBeNull();
    onBack({ canGoBack: true });
    await flushPromises();
    expect(document.querySelector(dialog)).toBeNull();
    expect(back).not.toHaveBeenCalled();
    onBack({ canGoBack: false });
    expect(back).not.toHaveBeenCalled();
    onBack({ canGoBack: true });
    expect(back).toHaveBeenCalledTimes(1);
    wrapper.unmount();
    await flushPromises();
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('opens settings full-screen from 我 and closes back into 我 at the same URL', async () => {
    const { wrapper, router } = await mountHost(`/?${MOBILE_SECTION_QUERY_KEY}=me`);
    const before = router.currentRoute.value.fullPath;
    const page = wrapper.get('[data-testid="mobile-me-page"]').element;

    await wrapper.get('[data-testid="mobile-me-settings"]').trigger('click');
    await flushPromises();
    expect(document.querySelector('[data-testid="mobile-me-settings-dialog"]')).not.toBeNull();

    // Closing returns to the exact 我 URL and the page instance survives.
    const closeButton = document.querySelector<HTMLElement>(
      '[data-testid="user-settings-view-return"]',
    );
    expect(closeButton).not.toBeNull();
    closeButton!.click();
    await flushPromises();
    expect(document.querySelector('[data-testid="mobile-me-settings-dialog"]')).toBeNull();
    expect(router.currentRoute.value.fullPath).toBe(before);
    expect(wrapper.get('[data-testid="mobile-me-page"]').element).toBe(page);
  });

  it('keeps the session when sign-out is cancelled and runs the existing handler when confirmed', async () => {
    const { wrapper } = await mountHost(`/?${MOBILE_SECTION_QUERY_KEY}=me`, undefined, {
      logoutHandler: async () => {
        logoutCalls += 1;
      },
    });

    // Cancel: the confirmation gate asks once and the session stays.
    confirmState.answer = false;
    await wrapper.get('[data-testid="mobile-me-sign-out"]').trigger('click');
    await flushPromises();
    expect(confirmState.calls).toHaveLength(1);
    expect(logoutCalls).toBe(0);
    expect(wrapper.find('[data-testid="mobile-me-sign-out-error"]').exists()).toBe(false);

    // Confirm: the same existing execution flow runs once.
    confirmState.answer = true;
    await wrapper.get('[data-testid="mobile-me-sign-out"]').trigger('click');
    await flushPromises();
    expect(confirmState.calls).toHaveLength(2);
    expect(logoutCalls).toBe(1);
  });

  it('renders sync/update rows only when the host provides those services', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: { render: () => h('div') } }],
    });
    await router.push(`/?${MOBILE_SECTION_QUERY_KEY}=me`);
    await router.isReady();
    const wrapper = mount(ShellHost, {
      global: {
        plugins: [pinia, router, i18n],
        provide: {
          [ACCOUNT_UI_HOST_KEY as symbol]: accountHost,
          [ACCOUNT_SERVICE_KEY as symbol]: accountServiceStub,
          [DESKTOP_SYNC_STATUS_SERVICE_KEY as symbol]: {
            subscribe: () => () => {},
            getSnapshot: vi.fn(async () => ({ ok: false })),
            syncNow: vi.fn(async () => ({ ok: false })),
          },
          [DESKTOP_UPDATE_SERVICE_KEY as symbol]: {
            subscribe: () => () => {},
            getSnapshot: vi.fn(async () => ({ ok: false })),
            check: vi.fn(async () => ({ ok: false })),
            restartAndInstall: vi.fn(async () => ({ ok: false })),
            installAndRestart: vi.fn(async () => ({ ok: false })),
          },
        },
        stubs: {
          UserSettingsView: UserSettingsViewStub,
          AccountProfileEditorDialog: AccountProfileEditorDialogStub,
        },
      },
    });
    await flushPromises();
    expect(wrapper.find('[data-testid="mobile-me-services"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="mobile-me-sync-row"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="mobile-me-update-row"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it('resolves the mobile settings return target: in-app origin wins, deep links land on 我', async () => {
    const { resolveMobileSettingsReturn } = await import('./mobile-me-page');
    expect(resolveMobileSettingsReturn({ returnTo: `/?${MOBILE_SECTION_QUERY_KEY}=me` })).toEqual({
      path: '/',
      query: { [MOBILE_SECTION_QUERY_KEY]: 'me' },
    });
    expect(resolveMobileSettingsReturn({ returnTo: '/goals' })).toEqual({
      path: '/goals',
      query: {},
    });
    expect(resolveMobileSettingsReturn({})).toEqual({
      path: '/',
      query: { [MOBILE_SECTION_QUERY_KEY]: 'me' },
    });
    expect(resolveMobileSettingsReturn({ returnTo: 'https://evil.example.com' })).toEqual({
      path: '/',
      query: { [MOBILE_SECTION_QUERY_KEY]: 'me' },
    });
    expect(resolveMobileSettingsReturn({ returnTo: '/auth' })).toEqual({
      path: '/',
      query: { [MOBILE_SECTION_QUERY_KEY]: 'me' },
    });
  });
});

describe('shell fork route mapping', () => {
  it('maps the root and module deep links to sections', () => {
    expect(resolveMobileSection('/', {})).toBe('business');
    expect(resolveMobileSection('/', { section: 'me' })).toBe('me');
    expect(resolveMobileSection('/', { section: 'ai' })).toBe('ai');
    expect(resolveMobileSection('/', { section: ['ai'] })).toBe('ai');
    expect(resolveMobileSection('/', { section: 'unknown' })).toBe('business');
    expect(resolveMobileSection('/goals', { section: 'ai' })).toBe('business');
  });

  it('drops only the mobile section query and leaves ordinary links untouched', () => {
    expect(withoutMobileSectionQuery({ tab: 'general' })).toBeNull();
    expect(withoutMobileSectionQuery({ section: 'ai' })).toEqual({});
    expect(withoutMobileSectionQuery({ tab: 'general', section: 'me' })).toEqual({
      tab: 'general',
    });
  });
});

describe('MobileAiGuidePage slice 5 — AI guide page and current server', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 360 });
  });

  it('renders a whole-page connection guide with the real server and no fake chat surface', async () => {
    const { wrapper } = await mountHost(`/?${MOBILE_SECTION_QUERY_KEY}=ai`);

    const guide = wrapper.get('[data-testid="mobile-ai-guide"]');
    expect(guide.exists()).toBe(true);
    // A whole page, not a dialog or a drawer.
    expect(guide.classes()).toContain('flex-1');
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false);

    // The current server comes from a real source (the page origin here) and the
    // connect guidance states the next step.
    expect(guide.attributes('data-mobile-ai-state')).toBe('unconnected');
    expect(guide.attributes('data-mobile-ai-desktop-state')).toBe('sign-in-required');
    expect(wrapper.get('[data-testid="mobile-ai-server-address"]').text()).toBe(
      window.location.origin,
    );
    expect(wrapper.get('[data-testid="mobile-ai-title"]').text()).toBe('登录 MemoFlow');
    expect(wrapper.get('[data-testid="mobile-ai-description"]').text()).toBe(
      '登录后，可配对你自己的电脑，通过电脑上已配置的 AI 进行对话。',
    );
    expect(wrapper.find('[data-testid="mobile-ai-connect"]').exists()).toBe(true);

    expect(guide.get('[data-testid="mobile-ai-desktop-guide"]').text()).toContain('你自己的电脑');
    expect(guide.text()).not.toContain('服务器提供的 AI');
    expect(guide.findAll('button')).toHaveLength(1);

    // No fake composer, no input at all: the AI section must not look chatty.
    expect(wrapper.find('textarea').exists()).toBe(false);
    expect(wrapper.find('input').exists()).toBe(false);
    expect(wrapper.find('[contenteditable="true"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="mobile-ai-not-ready"]').exists()).toBe(false);
  });

  it('reuses the existing login entry and comes back to the AI section', async () => {
    const { wrapper, router } = await mountHost(`/?${MOBILE_SECTION_QUERY_KEY}=ai`);

    await wrapper.get('[data-testid="mobile-ai-connect"]').trigger('click');
    await flushPromises();

    // The existing login route carries the AI intent back — no second login
    // flow and no independent address input.
    expect(router.currentRoute.value.path).toBe('/auth');
    expect(router.currentRoute.value.query.redirect).toBe(`/?${MOBILE_SECTION_QUERY_KEY}=ai`);
    expect(wrapper.find('[data-testid="auth-route-probe"]').exists()).toBe(true);
  });

  it('shows unpaired with a pairing code entry when the server session has no stored pairing', async () => {
    const store = createTestPairingStore();
    const { wrapper } = await mountHost(
      `/?${MOBILE_SECTION_QUERY_KEY}=ai`,
      () => {
        useAuthenticationStore().hydrateCloudSession(signedInSession());
      },
      { pairingStore: store.store, pairingParser: createTestPairingParser() },
    );

    const guide = wrapper.get('[data-testid="mobile-ai-guide"]');
    expect(guide.attributes('data-mobile-ai-state')).toBe('connected');
    expect(guide.attributes('data-mobile-ai-desktop-state')).toBe('unpaired');
    expect(wrapper.get('[data-testid="mobile-ai-server-address"]').text()).toBe(
      window.location.origin,
    );
    expect(wrapper.find('[data-testid="mobile-ai-pairing"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="mobile-ai-pairing-input"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="mobile-ai-title"]').text()).toBe('配对电脑');
    expect(wrapper.find('[data-testid="mobile-ai-pairing-pending"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="mobile-ai-connect"]').exists()).toBe(false);
    // Only the pairing-code textarea exists; no chat composer.
    expect(wrapper.findAll('textarea')).toHaveLength(1);
    expect(wrapper.find('[contenteditable="true"]').exists()).toBe(false);
    expect(guide.text()).not.toContain('服务器 AI');
    expect(guide.attributes('data-mobile-ai-desktop-state')).not.toBe('ready');
  });

  it('stores a pasted valid invite, shows exchange-pending and disables duplicate connect', async () => {
    const store = createTestPairingStore();
    const pending = deferred<MobilePairingHandshakeOutcome>();
    const { handshake, calls } = createTestPairingHandshake({ connect: () => pending.promise });
    const { wrapper } = await mountHost(
      `/?${MOBILE_SECTION_QUERY_KEY}=ai`,
      () => {
        useAuthenticationStore().hydrateCloudSession(signedInSession());
      },
      {
        pairingStore: store.store,
        pairingParser: createTestPairingParser(),
        pairingHandshake: handshake,
      },
    );

    const code = pairCode({ expiresAt: futureIso() });
    await setTextarea(wrapper.get('[data-testid="mobile-ai-pairing-input"]'), code);
    await wrapper.get('[data-testid="mobile-ai-pairing-submit"]').trigger('click');
    await flushPromises();

    const guide = wrapper.get('[data-testid="mobile-ai-guide"]');
    expect(guide.attributes('data-mobile-ai-desktop-state')).toBe('exchange-pending');
    expect(wrapper.find('[data-testid="mobile-ai-pairing-pending"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="mobile-ai-pairing-progress"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="mobile-ai-pairing-label"]').text()).toBe('My Desktop');
    expect(wrapper.get('[data-testid="mobile-ai-pairing-base-url"]').text()).toBe(
      'http://192.168.1.20:4001',
    );
    expect(wrapper.find('[data-testid="mobile-ai-pairing-cancel"]').exists()).toBe(true);
    // The invite form is gone, so there is no second connect/resend button.
    expect(wrapper.find('[data-testid="mobile-ai-pairing-submit"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="mobile-ai-pairing-reconnect"]').exists()).toBe(false);
    expect(guide.attributes('data-mobile-ai-desktop-state')).not.toBe('ready');
    expect(guide.text()).not.toContain('pairing-credential-a');
    expect(calls.connect).toHaveLength(1);
    expect(calls.connect[0]).toEqual({
      serverOrigin: window.location.origin,
      identityId: 'account-1',
    });
    // Credential lives only in the injected store, never in localStorage.
    expect(localStorage.getItem('memoflow.pairing')).toBeNull();
    const stored = await store.store.load({
      serverOrigin: window.location.origin,
      identityId: 'account-1',
    });
    expect(stored).toMatchObject({ kind: 'invite', credential: 'pairing-credential-a' });

    pending.resolve(readyHandshakeOutcome({ label: 'My Desktop' }));
    await flushPromises();
    expect(guide.attributes('data-mobile-ai-desktop-state')).toBe('ready');
    expect(wrapper.find('[data-testid="mobile-ai-pairing-ready"]').exists()).toBe(true);
    expect(
      wrapper
        .get('[data-testid="mobile-ai-pairing-connection-status"]')
        .attributes('data-connection-status'),
    ).toBe('connected');
    expect(wrapper.find('[data-testid="mobile-ai-pairing-disconnect"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="mobile-ai-pairing-forget"]').exists()).toBe(true);
  });

  it('cancels only the local wait, never resends, and ignores the late response', async () => {
    const store = createTestPairingStore();
    const pending = deferred<MobilePairingHandshakeOutcome>();
    const { handshake, calls } = createTestPairingHandshake({ connect: () => pending.promise });
    const { wrapper } = await mountHost(
      `/?${MOBILE_SECTION_QUERY_KEY}=ai`,
      () => {
        useAuthenticationStore().hydrateCloudSession(signedInSession());
      },
      {
        pairingStore: store.store,
        pairingParser: createTestPairingParser(),
        pairingHandshake: handshake,
      },
    );

    await setTextarea(
      wrapper.get('[data-testid="mobile-ai-pairing-input"]'),
      pairCode({ expiresAt: futureIso() }),
    );
    await wrapper.get('[data-testid="mobile-ai-pairing-submit"]').trigger('click');
    await flushPromises();
    expect(
      wrapper.get('[data-testid="mobile-ai-guide"]').attributes('data-mobile-ai-desktop-state'),
    ).toBe('exchange-pending');

    await wrapper.get('[data-testid="mobile-ai-pairing-cancel"]').trigger('click');
    await flushPromises();
    const guide = wrapper.get('[data-testid="mobile-ai-guide"]');
    expect(guide.attributes('data-mobile-ai-desktop-state')).toBe('uncertain');
    expect(guide.attributes('data-mobile-ai-pairing-issue')).toBe('exchange-unknown');
    expect(wrapper.get('[data-testid="mobile-ai-pairing-issue"]').text()).toContain(
      '配对请求已发出，但结果未知',
    );
    // No resend/retry action and no second connect call.
    expect(wrapper.find('[data-testid="mobile-ai-pairing-retry"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="mobile-ai-pairing-reconnect"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="mobile-ai-pairing-pending"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="mobile-ai-pairing"]').exists()).toBe(true);
    expect(calls.connect).toHaveLength(1);
    expect(calls.disconnect).toBeGreaterThanOrEqual(1);

    // A late ready response from the cancelled wait must not overwrite the state.
    pending.resolve(readyHandshakeOutcome());
    await flushPromises();
    expect(guide.attributes('data-mobile-ai-desktop-state')).toBe('uncertain');
    expect(calls.connect).toHaveLength(1);
  });

  it('accepts a memoflow://pair?code= deep-link string pasted into the input', async () => {
    const store = createTestPairingStore();
    const pending = deferred<MobilePairingHandshakeOutcome>();
    const { handshake } = createTestPairingHandshake({ connect: () => pending.promise });
    const { wrapper } = await mountHost(
      `/?${MOBILE_SECTION_QUERY_KEY}=ai`,
      () => {
        useAuthenticationStore().hydrateCloudSession(signedInSession());
      },
      {
        pairingStore: store.store,
        pairingParser: createTestPairingParser(),
        pairingHandshake: handshake,
      },
    );

    const uri = `memoflow://pair?code=${encodeURIComponent(pairCode({ label: 'Link Desktop' }))}`;
    await setTextarea(wrapper.get('[data-testid="mobile-ai-pairing-input"]'), uri);
    await flushPromises();
    expect(wrapper.find('[data-testid="mobile-ai-pairing-input-hint"]').exists()).toBe(true);
    await wrapper.get('[data-testid="mobile-ai-pairing-submit"]').trigger('click');
    await flushPromises();

    expect(
      wrapper.get('[data-testid="mobile-ai-guide"]').attributes('data-mobile-ai-desktop-state'),
    ).toBe('exchange-pending');
    expect(wrapper.get('[data-testid="mobile-ai-pairing-label"]').text()).toBe('Link Desktop');
  });

  it.each([
    ['format', 'MFPAIR1:not-valid-base64url', 'format'],
    ['expired', pairCode({ expiresAt: '2020-01-01T00:00:00.000Z' }), 'expired'],
    ['missing field', pairCode({ grantId: undefined }), 'missing-fields'],
    ['non-http baseUrl', pairCode({ baseUrl: 'ftp://192.168.1.20:4001' }), 'format'],
  ] as const)(
    'rejects an invalid invite (%s) with an explicit error and stores nothing',
    async (_name, input, expectedKind) => {
      const store = createTestPairingStore();
      const { wrapper } = await mountHost(
        `/?${MOBILE_SECTION_QUERY_KEY}=ai`,
        () => {
          useAuthenticationStore().hydrateCloudSession(signedInSession());
        },
        { pairingStore: store.store, pairingParser: createTestPairingParser() },
      );

      await setTextarea(wrapper.get('[data-testid="mobile-ai-pairing-input"]'), input);
      await wrapper.get('[data-testid="mobile-ai-pairing-submit"]').trigger('click');
      await flushPromises();

      const guide = wrapper.get('[data-testid="mobile-ai-guide"]');
      expect(guide.attributes('data-mobile-ai-desktop-state')).toBe('unpaired');
      const error = wrapper.get('[data-testid="mobile-ai-pairing-error"]');
      expect(error.attributes('data-pairing-error-kind')).toBe(expectedKind);
      expect(error.text().length).toBeGreaterThan(0);
      expect(wrapper.find('[data-testid="mobile-ai-pairing-pending"]').exists()).toBe(false);
      expect(store.values.size).toBe(0);
    },
  );

  it.each([
    [
      'permission denied',
      { status: 'permission-required', code: 'permission-denied' } as const,
      'permission-required',
      'permission-denied',
      '未获得本地网络访问权限',
    ],
    [
      'environment mismatch',
      { status: 'invalid', reason: 'rejected', code: 'environment-mismatch' } as const,
      'invalid',
      'environment-mismatch',
      '电脑环境与配对邀请不匹配',
    ],
    [
      'expired invite',
      { status: 'invalid', reason: 'expired', code: 'expired-invite' } as const,
      'invalid',
      'expired',
      '配对邀请已过期',
    ],
    [
      'network unreachable',
      { status: 'retryable', code: 'environment-unreachable' } as const,
      'retryable',
      'network-unreachable',
      '无法连接到电脑',
    ],
    [
      'desktop rejected',
      { status: 'invalid', reason: 'rejected', code: 'exchange-rejected' } as const,
      'invalid',
      'desktop-rejected',
      '电脑端拒绝了这次配对请求',
    ],
  ] as const)(
    'shows explicit reason and next step for %s',
    async (_name, outcome, state, issue, expectedText) => {
      const store = createTestPairingStore();
      const { handshake } = createTestPairingHandshake({
        connect: async () => outcome as MobilePairingHandshakeOutcome,
      });
      const { wrapper } = await mountHost(
        `/?${MOBILE_SECTION_QUERY_KEY}=ai`,
        () => {
          useAuthenticationStore().hydrateCloudSession(signedInSession());
        },
        {
          pairingStore: store.store,
          pairingParser: createTestPairingParser(),
          pairingHandshake: handshake,
        },
      );

      await setTextarea(
        wrapper.get('[data-testid="mobile-ai-pairing-input"]'),
        pairCode({ expiresAt: futureIso() }),
      );
      await wrapper.get('[data-testid="mobile-ai-pairing-submit"]').trigger('click');
      await flushPromises();

      const guide = wrapper.get('[data-testid="mobile-ai-guide"]');
      expect(guide.attributes('data-mobile-ai-desktop-state')).toBe(state);
      expect(guide.attributes('data-mobile-ai-pairing-issue')).toBe(issue);
      const issueNode = wrapper.get('[data-testid="mobile-ai-pairing-issue"]');
      expect(issueNode.text()).toContain(expectedText);
      if (state === 'retryable' || state === 'permission-required') {
        expect(wrapper.find('[data-testid="mobile-ai-pairing-retry"]').exists()).toBe(true);
        expect(wrapper.find('[data-testid="mobile-ai-pairing-repair"]').exists()).toBe(false);
      } else {
        expect(wrapper.find('[data-testid="mobile-ai-pairing-retry"]').exists()).toBe(false);
        // Invalid/rejected states keep the invite entry as the re-pair path.
        expect(wrapper.find('[data-testid="mobile-ai-pairing-submit"]').exists()).toBe(true);
      }
      expect(guide.text()).not.toContain('pairing-credential-a');
    },
  );

  it('shows a stored session, disconnects, reconnects, and returns to unpaired after forgetting', async () => {
    const store = createTestPairingStore();
    const scope: PairingScope = {
      serverOrigin: window.location.origin,
      identityId: 'account-1',
    };
    await store.store.replace(scope, {
      version: 2,
      kind: 'session',
      baseUrl: 'http://192.168.1.20:4001',
      environmentId: 'environment-a',
      identityId: 'desktop-identity-a',
      profileId: 'profile-a',
      grantId: 'grant-a',
      accessToken: 'access-token-secret-a',
      tokenType: 'Bearer',
      scopes: ['orchestration:read'],
      sessionExpiresAt: futureIso(60 * 60 * 1000),
      label: 'Stored Desktop',
    });
    const { handshake, calls } = createTestPairingHandshake({
      retry: async () => readyHandshakeOutcome({ label: 'Stored Desktop' }),
      forget: async (target) => {
        await store.store.clear(target);
      },
    });
    const { wrapper } = await mountHost(
      `/?${MOBILE_SECTION_QUERY_KEY}=ai`,
      () => {
        useAuthenticationStore().hydrateCloudSession(signedInSession());
      },
      {
        pairingStore: store.store,
        pairingParser: createTestPairingParser(),
        pairingHandshake: handshake,
      },
    );

    const guide = wrapper.get('[data-testid="mobile-ai-guide"]');
    expect(guide.attributes('data-mobile-ai-desktop-state')).toBe('ready');
    expect(wrapper.get('[data-testid="mobile-ai-pairing-label"]').text()).toBe('Stored Desktop');
    expect(wrapper.get('[data-testid="mobile-ai-pairing-base-url"]').text()).toBe(
      'http://192.168.1.20:4001',
    );
    expect(wrapper.get('[data-testid="mobile-ai-pairing-environment"]').text()).toContain(
      'environment-a',
    );
    expect(calls.retry).toHaveLength(1);
    expect(guide.text()).not.toContain('access-token-secret-a');

    await wrapper.get('[data-testid="mobile-ai-pairing-disconnect"]').trigger('click');
    await flushPromises();
    expect(
      wrapper
        .get('[data-testid="mobile-ai-pairing-connection-status"]')
        .attributes('data-connection-status'),
    ).toBe('disconnected');
    expect(wrapper.find('[data-testid="mobile-ai-pairing-reconnect"]').exists()).toBe(true);
    expect(calls.disconnect).toBeGreaterThanOrEqual(1);

    await wrapper.get('[data-testid="mobile-ai-pairing-reconnect"]').trigger('click');
    await flushPromises();
    expect(
      wrapper
        .get('[data-testid="mobile-ai-pairing-connection-status"]')
        .attributes('data-connection-status'),
    ).toBe('connected');
    expect(calls.retry).toHaveLength(2);

    confirmState.answer = true;
    await wrapper.get('[data-testid="mobile-ai-pairing-forget"]').trigger('click');
    await flushPromises();
    expect(guide.attributes('data-mobile-ai-desktop-state')).toBe('unpaired');
    expect(wrapper.find('[data-testid="mobile-ai-pairing"]').exists()).toBe(true);
    expect(calls.forget).toEqual([scope]);
    expect(await store.store.load(scope)).toBeNull();
    expect(wrapper.find('[data-testid="mobile-ai-pairing-unpair-notice"]').exists()).toBe(true);
  });

  it('clears old state on account switch and ignores late responses', async () => {
    const store = createTestPairingStore();
    const pending = deferred<MobilePairingHandshakeOutcome>();
    const { handshake, calls } = createTestPairingHandshake({ connect: () => pending.promise });
    const { wrapper } = await mountHost(
      `/?${MOBILE_SECTION_QUERY_KEY}=ai`,
      () => {
        useAuthenticationStore().hydrateCloudSession(signedInSession());
      },
      {
        pairingStore: store.store,
        pairingParser: createTestPairingParser(),
        pairingHandshake: handshake,
      },
    );

    await setTextarea(
      wrapper.get('[data-testid="mobile-ai-pairing-input"]'),
      pairCode({ expiresAt: futureIso() }),
    );
    await wrapper.get('[data-testid="mobile-ai-pairing-submit"]').trigger('click');
    await flushPromises();
    expect(
      wrapper.get('[data-testid="mobile-ai-guide"]').attributes('data-mobile-ai-desktop-state'),
    ).toBe('exchange-pending');

    useAuthenticationStore().hydrateCloudSession({
      ...signedInSession(),
      account: { ...signedInSession().account, id: 'account-2' },
      session: { id: 'session-2', expiresAt: '2099-01-01T00:00:00.000Z' },
    });
    await flushPromises();
    const guide = wrapper.get('[data-testid="mobile-ai-guide"]');
    expect(guide.attributes('data-mobile-ai-desktop-state')).toBe('unpaired');
    expect(calls.disconnect).toBeGreaterThanOrEqual(1);

    pending.resolve(readyHandshakeOutcome());
    await flushPromises();
    expect(guide.attributes('data-mobile-ai-desktop-state')).toBe('unpaired');
  });

  it('treats a host without a pairing store as unpaired and reports the format error', async () => {
    const { wrapper } = await mountHost(`/?${MOBILE_SECTION_QUERY_KEY}=ai`, () => {
      useAuthenticationStore().hydrateCloudSession(signedInSession());
    });

    expect(
      wrapper.get('[data-testid="mobile-ai-guide"]').attributes('data-mobile-ai-desktop-state'),
    ).toBe('unpaired');
    expect(wrapper.find('[data-testid="mobile-ai-pairing"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="mobile-ai-pairing-unavailable"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="mobile-ai-pairing-unavailable"]').text()).toContain(
      '当前宿主未提供安全配对存储',
    );

    await setTextarea(wrapper.get('[data-testid="mobile-ai-pairing-input"]'), pairCode());
    await wrapper.get('[data-testid="mobile-ai-pairing-submit"]').trigger('click');
    await flushPromises();
    expect(
      wrapper.get('[data-testid="mobile-ai-pairing-error"]').attributes('data-pairing-error-kind'),
    ).toBe('format');
  });

  it('never invents a server address when no real source is available', async () => {
    const previousUrl = window.location.href;
    // A bundled shell origin is not a real server (slice 4 rule).
    setHappyDomUrl('https://localhost/');
    try {
      const { wrapper } = await mountHost(`/?${MOBILE_SECTION_QUERY_KEY}=ai`);

      const guide = wrapper.get('[data-testid="mobile-ai-guide"]');
      expect(guide.attributes('data-mobile-ai-state')).toBe('empty');
      expect(guide.attributes('data-mobile-ai-desktop-state')).toBe('sign-in-required');
      expect(wrapper.find('[data-testid="mobile-ai-server-address"]').exists()).toBe(false);
      expect(wrapper.get('[data-testid="mobile-ai-server-unknown"]').text()).toBe('尚未确认服务器');
      // The empty state still guides the user to the existing login entry.
      expect(wrapper.find('[data-testid="mobile-ai-connect"]').exists()).toBe(true);
    } finally {
      setHappyDomUrl(previousUrl);
    }
  });

  it('resolves the three connection states and the login target from real sources', async () => {
    const { resolveMobileAiConnectionState, resolveMobileAiLoginTarget } =
      await import('./mobile-ai-guide');

    expect(resolveMobileAiConnectionState({ serverAddress: null, hasSession: false })).toBe(
      'empty',
    );
    expect(
      resolveMobileAiConnectionState({
        serverAddress: 'https://memo.example.com',
        hasSession: false,
      }),
    ).toBe('unconnected');
    expect(
      resolveMobileAiConnectionState({
        serverAddress: 'https://memo.example.com',
        hasSession: true,
      }),
    ).toBe('connected');

    expect(resolveMobileAiLoginTarget(`/?${MOBILE_SECTION_QUERY_KEY}=ai`)).toEqual({
      path: '/auth',
      query: { redirect: `/?${MOBILE_SECTION_QUERY_KEY}=ai` },
    });
    // Off-site and protocol-relative addresses never leave the app.
    expect(resolveMobileAiLoginTarget('https://evil.example.com').query.redirect).toBe(
      `/?${MOBILE_SECTION_QUERY_KEY}=ai`,
    );
    expect(resolveMobileAiLoginTarget('//evil.example.com').query.redirect).toBe(
      `/?${MOBILE_SECTION_QUERY_KEY}=ai`,
    );
  });

  it('leaves the account and sync settings untouched', async () => {
    const { wrapper } = await mountHost(`/?${MOBILE_SECTION_QUERY_KEY}=ai`);

    // The guide page neither renders the sync/update rows nor links to the
    // account or settings scenes — the account surfaces stay on 「我」.
    expect(wrapper.find('[data-testid="mobile-me-page"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="mobile-me-sync-row"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="mobile-me-update-row"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="sync-status-indicator"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="desktop-update-shell-indicator"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="mobile-me-sign-out"]').exists()).toBe(false);
  });
});

/**
 * Slice 6（Issue #1685）— 启用状态与窄屏四宽度的对照验收锁定。
 *
 * 窄屏壳是已交付的手机形态：三个一级入口全部启用、各自落到自己的根页；
 * 业务 Header 的胶囊行是唯一允许横滑的区域，页面本身永远不被撑宽；胶囊只放
 * 图标与计数，不再有会被截成「任…/日…」的模块文字标签。
 *
 * 真实浏览器（Chromium）里 360/390/412/430 CSS px 的对照测量结果记在 PR 正文；
 * 这里锁定该测量所依赖的契约，避免后续改动把横溢或截断带回来。
 */
describe('MobileShell slice 6 — enablement and narrow-width acceptance', () => {
  const NARROW_WIDTHS = [360, 390, 412, 430];

  beforeEach(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
  });

  it('enables every first-level entry with no leftover switch, placeholder or disabled tab', async () => {
    const business = await mountHost('/');
    const me = await mountHost(`/?${MOBILE_SECTION_QUERY_KEY}=me`);
    const ai = await mountHost(`/?${MOBILE_SECTION_QUERY_KEY}=ai`);

    for (const { wrapper } of [business, me, ai]) {
      const tabs = wrapper.findAll('[data-testid^="mobile-tab-"]');
      expect(tabs.map((tab) => tab.attributes('data-testid'))).toEqual([
        'mobile-tab-me',
        'mobile-tab-ai',
        'mobile-tab-business',
      ]);
      for (const tab of tabs) {
        // 入口不得留成未完成的开关：不禁用、不隐藏、不留空标签。
        expect(tab.attributes('disabled')).toBeUndefined();
        expect(tab.attributes('aria-disabled')).toBeUndefined();
        expect(tab.attributes('aria-hidden')).toBeUndefined();
        expect(tab.attributes('hidden')).toBeUndefined();
        expect(tab.classes()).not.toContain('invisible');
        expect(tab.classes()).not.toContain('hidden');
        expect(tab.text().trim().length).toBeGreaterThan(0);
      }
    }

    // 每个入口各自挂真实页面，没有共用占位页。
    expect(business.wrapper.find('[data-testid="mobile-business-home"]').exists()).toBe(true);
    expect(business.wrapper.find('[data-testid="mobile-me-page"]').exists()).toBe(false);
    expect(business.wrapper.find('[data-testid="mobile-ai-guide"]').exists()).toBe(false);
    expect(me.wrapper.find('[data-testid="mobile-me-page"]').exists()).toBe(true);
    expect(me.wrapper.find('[data-testid="mobile-business-home"]').exists()).toBe(false);
    expect(me.wrapper.find('[data-testid="mobile-ai-guide"]').exists()).toBe(false);
    expect(ai.wrapper.find('[data-testid="mobile-ai-guide"]').exists()).toBe(true);
    expect(ai.wrapper.find('[data-testid="mobile-business-home"]').exists()).toBe(false);
    expect(ai.wrapper.find('[data-testid="mobile-me-page"]').exists()).toBe(false);
  });

  it('keeps the narrow layout contracts at 360 / 390 / 412 / 430 CSS px', async () => {
    for (const width of NARROW_WIDTHS) {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
      const { wrapper } = await mountHost('/');

      // 壳自己吃掉视口：任何内容都撑不宽页面（实测 scrollWidth === clientWidth）。
      const shell = wrapper.get('[data-testid="mobile-shell"]');
      expect(shell.classes()).toContain('w-full');
      expect(shell.classes()).toContain('overflow-hidden');
      expect(shell.classes()).toContain('flex-col');

      // 底栏：三等分、始终在场、不被内容挤掉。
      const nav = wrapper.get('[data-testid="mobile-bottom-nav"]');
      expect(nav.classes()).toContain('grid-cols-3');
      expect(nav.classes()).toContain('shrink-0');
      expect(nav.findAll('[data-testid^="mobile-tab-"]')).toHaveLength(3);

      // 业务 Header 的胶囊行是唯一横滑容器：胶囊变多或变大时在行内横滑，
      // 页面不被撑宽，正文不换行。
      const capsuleRow = wrapper.get('[data-testid="mobile-business-capsules"]');
      expect(capsuleRow.classes()).toContain('overflow-x-auto');

      for (const capsule of wrapper.findAll('[data-testid^="mobile-capsule-"]')) {
        // 按内容增宽（不缩热区），行内横滑兜底。
        expect(capsule.classes()).toContain('min-w-max');
        // 只放图标与计数：这里不再有会被截成「任…/日…」的模块文字标签。
        expect(capsule.findAll('svg')).toHaveLength(1);
        const slots = capsule.findAll('span');
        expect(slots).toHaveLength(1);
        // 计数槽够宽且等宽数字：0 / 9 / 99 / 99+ 都不溢出。
        expect(slots[0]!.classes()).toContain('min-w-6');
        expect(slots[0]!.classes()).toContain('tabular-nums');
        expect(slots[0]!.text()).toMatch(/^(\d+|99\+|—)$/);
      }
    }
  });

  it('keeps the three entries at the 767px narrow edge and the desktop shell from 768px upward', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 767 });
    const narrow = await mountHost('/');
    expect(narrow.wrapper.find('[data-testid="mobile-shell"]').exists()).toBe(true);
    expect(narrow.wrapper.findAll('[data-testid^="mobile-tab-"]')).toHaveLength(3);

    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 768 });
    const wide = await mountHost('/');
    expect(wide.wrapper.find('[data-testid="desktop-shell-probe"]').exists()).toBe(true);
    expect(wide.wrapper.find('[data-testid="mobile-shell"]').exists()).toBe(false);

    // Electron 任意宽度都用桌面壳，窄窗口也不例外。
    hostState.desktop = true;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const electron = await mountHost('/');
    expect(electron.wrapper.find('[data-testid="desktop-shell-probe"]').exists()).toBe(true);
    expect(electron.wrapper.find('[data-testid="mobile-shell"]').exists()).toBe(false);
  });
});

describe('MobileAiGuidePage C-a-4b — read-only T3 session availability', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 360 });
  });

  const READY: MobileT3SessionAvailability = {
    binding: {
      binding: {
        baseUrl: 'http://192.168.1.20:4001',
        environmentId: 'environment-a',
        identityId: 'identity-a',
        profileId: 'profile-a',
        grantId: 'grant-a',
        label: 'Desktop A',
      },
      generation: 2,
    },
    unavailable: null,
  };

  function staticPort(availability: MobileT3SessionAvailability): MobileT3ReadOnlySessionPort {
    return {
      resolveSession: async () => availability,
      getBinding: async () => (availability.binding ? availability.binding : null),
      getScopes: async () => ['orchestration:read'],
      validateSession: async () => ({ valid: true, hasReadScope: true }),
      requestRpcTicket: async () => {
        throw new Error('not used');
      },
      getRpcSocketUrl: async () => 'ws://192.168.1.20:4001/ws',
    };
  }

  async function mountGuide(port?: MobileT3ReadOnlySessionPort | null) {
    return mountHost(
      `/?${MOBILE_SECTION_QUERY_KEY}=ai`,
      () => {
        useAuthenticationStore().hydrateCloudSession(signedInSession());
      },
      {
        pairingStore: createTestPairingStore().store,
        pairingParser: createTestPairingParser(),
        t3SessionPort: port,
      },
    );
  }

  it('shows the ready read-only state without any send, approval or command entry', async () => {
    const { wrapper } = await mountGuide(staticPort(READY));
    const panel = wrapper.get('[data-testid="mobile-ai-t3-readonly"]');
    expect(panel.attributes('data-t3-readonly-state')).toBe('ready');
    expect(panel.attributes('data-t3-readonly-reason')).toBeUndefined();
    expect(wrapper.get('[data-testid="mobile-ai-t3-readonly-label"]').text()).toBe(
      '只读会话已就绪',
    );
    expect(wrapper.get('[data-testid="mobile-ai-t3-readonly-reason"]').text()).toContain(
      'orchestration:read',
    );
    expect(wrapper.get('[data-testid="mobile-ai-t3-readonly-next-step"]').text()).toContain(
      '仅支持只读查看',
    );
    // No write-action surface exists; the read-only panel has no controls/inputs.
    expect(panel.find('textarea').exists()).toBe(false);
    expect(panel.find('input').exists()).toBe(false);
    expect(panel.find('button').exists()).toBe(false);
    expect(panel.find('[contenteditable="true"]').exists()).toBe(false);
    for (const node of wrapper.findAll('[data-testid]')) {
      const id = node.attributes('data-testid') ?? '';
      expect(id).not.toMatch(/send|approve|dispatch|command/i);
    }
  });

  it.each([
    [
      'unpaired',
      { binding: null, unavailable: 'unpaired' } as const,
      'unpaired',
      '尚未配对电脑',
      '还没有已配对电脑的会话记录',
      '请先在电脑上生成配对码',
    ],
    [
      'pending',
      { binding: null, unavailable: 'pending' } as const,
      'pending',
      '配对兑换中',
      '尚未与电脑完成兑换',
      '请等待兑换完成',
    ],
    [
      'expired',
      { binding: null, unavailable: 'expired' } as const,
      'expired',
      '配对会话已过期',
      '已超过有效期',
      '重新生成配对码',
    ],
    [
      'invalid',
      { binding: null, unavailable: 'invalid' } as const,
      'invalid',
      '配对会话已失效',
      '标记为无效',
      '重新生成配对码',
    ],
    [
      'scope-missing',
      { binding: null, unavailable: 'scope-missing' } as const,
      'permission-required',
      '配对权限不足',
      '缺少 orchestration:read 只读权限',
      '重新完成配对',
    ],
    [
      'account-mismatch',
      { binding: null, unavailable: 'account-mismatch' } as const,
      'permission-required',
      '配对账号不匹配',
      '属于其他账号',
      '使用当前账号在电脑上重新配对',
    ],
  ] as const)(
    'shows explicit reason and next step for %s',
    async (_name, availability, state, label, reasonText, nextStepText) => {
      const { wrapper } = await mountGuide(staticPort(availability));
      const panel = wrapper.get('[data-testid="mobile-ai-t3-readonly"]');
      expect(panel.attributes('data-t3-readonly-state')).toBe(state);
      expect(panel.attributes('data-t3-readonly-reason')).toBe(availability.unavailable);
      expect(wrapper.get('[data-testid="mobile-ai-t3-readonly-label"]').text()).toBe(label);
      expect(wrapper.get('[data-testid="mobile-ai-t3-readonly-reason"]').text()).toContain(
        reasonText,
      );
      expect(wrapper.get('[data-testid="mobile-ai-t3-readonly-next-step"]').text()).toContain(
        nextStepText,
      );
    },
  );

  it('reports a missing host port as unavailable without exposing thrown error text', async () => {
    const host = await mountGuide(null);
    expect(
      host.wrapper
        .get('[data-testid="mobile-ai-t3-readonly"]')
        .attributes('data-t3-readonly-state'),
    ).toBe('unavailable');
    expect(
      host.wrapper
        .get('[data-testid="mobile-ai-t3-readonly"]')
        .attributes('data-t3-readonly-reason'),
    ).toBe('host-unavailable');
    expect(host.wrapper.get('[data-testid="mobile-ai-t3-readonly-label"]').text()).toBe(
      '当前宿主不支持只读会话',
    );

    const failing: MobileT3ReadOnlySessionPort = {
      ...staticPort(READY),
      resolveSession: async () => {
        throw new Error('accessToken=late-secret-value&ticket=secret-ticket');
      },
    };
    const failed = await mountGuide(failing);
    const panel = failed.wrapper.get('[data-testid="mobile-ai-t3-readonly"]');
    expect(panel.attributes('data-t3-readonly-state')).toBe('unavailable');
    expect(panel.attributes('data-t3-readonly-reason')).toBe('port-error');
    expect(failed.wrapper.get('[data-testid="mobile-ai-guide"]').text()).not.toContain(
      'late-secret-value',
    );
    expect(failed.wrapper.get('[data-testid="mobile-ai-guide"]').text()).not.toContain(
      'secret-ticket',
    );
  });

  it('clears old availability on account switch and ignores a late response', async () => {
    const first = deferred<MobileT3SessionAvailability>();
    const second = deferred<MobileT3SessionAvailability>();
    const calls: number[] = [];
    const port: MobileT3ReadOnlySessionPort = {
      ...staticPort(READY),
      resolveSession: () => {
        calls.push(calls.length + 1);
        return calls.length === 1 ? first.promise : second.promise;
      },
    };
    const { wrapper } = await mountHost(
      `/?${MOBILE_SECTION_QUERY_KEY}=ai`,
      () => {
        useAuthenticationStore().hydrateCloudSession(signedInSession());
      },
      {
        pairingStore: createTestPairingStore().store,
        pairingParser: createTestPairingParser(),
        t3SessionPort: port,
      },
    );
    expect(calls).toHaveLength(1);

    useAuthenticationStore().hydrateCloudSession({
      ...signedInSession(),
      account: { ...signedInSession().account, id: 'account-2' },
      session: { id: 'session-2', expiresAt: '2099-01-01T00:00:00.000Z' },
    });
    await flushPromises();
    expect(calls).toHaveLength(2);

    second.resolve({ binding: null, unavailable: 'unpaired' });
    await flushPromises();
    const panel = wrapper.get('[data-testid="mobile-ai-t3-readonly"]');
    expect(panel.attributes('data-t3-readonly-state')).toBe('unpaired');
    expect(panel.attributes('data-t3-readonly-reason')).toBe('unpaired');

    // A late response from the old account must not overwrite the new state.
    first.resolve(READY);
    await flushPromises();
    expect(panel.attributes('data-t3-readonly-state')).toBe('unpaired');
    expect(panel.attributes('data-t3-readonly-reason')).toBe('unpaired');
  });

  it('keeps the page and view free of write-action APIs', () => {
    const pageSource = readFileSync(resolve(__dirname, './MobileAiGuidePage.vue'), 'utf8');
    const viewSource = readFileSync(resolve(__dirname, './mobile-ai-pairing-view.ts'), 'utf8');
    for (const source of [pageSource, viewSource]) {
      expect(source).not.toContain('dispatchCommand');
      expect(source).not.toContain('orchestration.dispatchCommand');
    }
  });
});

describe('MobileAiGuidePage D — unpair entry, confirmation and old grant invalidation', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 360 });
    confirmState.calls.length = 0;
    confirmState.answer = false;
  });

  const UNPAIRED_AVAILABILITY: MobileT3SessionAvailability = {
    binding: null,
    unavailable: 'unpaired',
  };
  const READY_AVAILABILITY: MobileT3SessionAvailability = {
    binding: {
      binding: {
        baseUrl: 'http://192.168.1.20:4001',
        environmentId: 'environment-d',
        identityId: 'desktop-identity-d',
        profileId: 'profile-d',
        grantId: 'grant-d',
        label: 'Desktop D',
      },
      generation: 4,
    },
    unavailable: null,
  };

  function storedSessionRecord(): PairingSecretRecord {
    return {
      version: 2,
      kind: 'session',
      baseUrl: 'http://192.168.1.20:4001',
      environmentId: 'environment-d',
      identityId: 'desktop-identity-d',
      profileId: 'profile-d',
      grantId: 'grant-d',
      accessToken: 'access-token-secret-d',
      tokenType: 'Bearer',
      scopes: ['orchestration:read'],
      sessionExpiresAt: futureIso(60 * 60 * 1000),
      label: 'Stored Desktop D',
    };
  }

  function createAvailabilityPort(
    resolve: () => Promise<MobileT3SessionAvailability>,
  ): MobileT3ReadOnlySessionPort {
    return {
      resolveSession: resolve,
      getBinding: async () => (await resolve()).binding,
      getScopes: async () => ['orchestration:read'],
      validateSession: async () => ({ valid: true, hasReadScope: true }),
      requestRpcTicket: async () => {
        throw new Error('not used');
      },
      getRpcSocketUrl: async () => 'ws://192.168.1.20:4001/ws',
    };
  }

  async function mountReadyGuide(
    options: {
      forget?: (scope: PairingScope, clear: () => Promise<void>) => Promise<void>;
      port?: (store: ReturnType<typeof createTestPairingStore>) => MobileT3ReadOnlySessionPort;
    } = {},
  ) {
    const store = createTestPairingStore();
    const scope: PairingScope = {
      serverOrigin: window.location.origin,
      identityId: 'account-1',
    };
    await store.store.replace(scope, storedSessionRecord());
    const { handshake, calls } = createTestPairingHandshake({
      retry: async () => readyHandshakeOutcome({ label: 'Stored Desktop D' }),
      forget: options.forget
        ? (target) => options.forget!(target, async () => store.store.clear(target))
        : async (target) => {
            await store.store.clear(target);
          },
    });
    const mounted = await mountHost(
      `/?${MOBILE_SECTION_QUERY_KEY}=ai`,
      () => {
        useAuthenticationStore().hydrateCloudSession(signedInSession());
      },
      {
        pairingStore: store.store,
        pairingParser: createTestPairingParser(),
        pairingHandshake: handshake,
        ...(options.port ? { t3SessionPort: options.port(store) } : {}),
      },
    );
    return { ...mounted, store, scope, handshake, calls };
  }

  it('shows the unpair entry only in the paired ready state', async () => {
    const unpaired = await mountHost(
      `/?${MOBILE_SECTION_QUERY_KEY}=ai`,
      () => {
        useAuthenticationStore().hydrateCloudSession(signedInSession());
      },
      {
        pairingStore: createTestPairingStore().store,
        pairingParser: createTestPairingParser(),
      },
    );
    expect(
      unpaired.wrapper
        .get('[data-testid="mobile-ai-guide"]')
        .attributes('data-mobile-ai-desktop-state'),
    ).toBe('unpaired');
    expect(unpaired.wrapper.find('[data-testid="mobile-ai-pairing-forget"]').exists()).toBe(false);

    const pendingStore = createTestPairingStore();
    const pendingScope: PairingScope = {
      serverOrigin: window.location.origin,
      identityId: 'account-1',
    };
    await pendingStore.store.replace(pendingScope, {
      version: 2,
      kind: 'invite',
      baseUrl: 'http://192.168.1.20:4001',
      environmentId: 'environment-d',
      identityId: 'desktop-identity-d',
      profileId: 'profile-d',
      grantId: 'grant-d',
      credential: 'pairing-credential-d',
      expiresAt: futureIso(10 * 60 * 1000),
      label: 'Pending Desktop',
    });
    const pendingHandshake = createTestPairingHandshake({
      connect: () => deferred<MobilePairingHandshakeOutcome>().promise,
    });
    const pending = await mountHost(
      `/?${MOBILE_SECTION_QUERY_KEY}=ai`,
      () => {
        useAuthenticationStore().hydrateCloudSession(signedInSession());
      },
      {
        pairingStore: pendingStore.store,
        pairingParser: createTestPairingParser(),
        pairingHandshake: pendingHandshake.handshake,
      },
    );
    expect(
      pending.wrapper
        .get('[data-testid="mobile-ai-guide"]')
        .attributes('data-mobile-ai-desktop-state'),
    ).toBe('exchange-pending');
    expect(pending.wrapper.find('[data-testid="mobile-ai-pairing-forget"]').exists()).toBe(false);

    const invalidStore = createTestPairingStore();
    await invalidStore.store.replace(pendingScope, {
      version: 2,
      kind: 'invalid',
      baseUrl: 'http://192.168.1.20:4001',
      environmentId: 'environment-d',
      identityId: 'desktop-identity-d',
      profileId: 'profile-d',
      grantId: 'grant-d',
      reason: 'expired',
      label: 'Invalid Desktop',
    });
    const invalid = await mountHost(
      `/?${MOBILE_SECTION_QUERY_KEY}=ai`,
      () => {
        useAuthenticationStore().hydrateCloudSession(signedInSession());
      },
      {
        pairingStore: invalidStore.store,
        pairingParser: createTestPairingParser(),
      },
    );
    expect(
      invalid.wrapper
        .get('[data-testid="mobile-ai-guide"]')
        .attributes('data-mobile-ai-desktop-state'),
    ).toBe('invalid');
    expect(invalid.wrapper.find('[data-testid="mobile-ai-pairing-forget"]').exists()).toBe(false);

    const ready = await mountReadyGuide();
    expect(
      ready.wrapper
        .get('[data-testid="mobile-ai-guide"]')
        .attributes('data-mobile-ai-desktop-state'),
    ).toBe('ready');
    const forgetButton = ready.wrapper.get('[data-testid="mobile-ai-pairing-forget"]');
    expect(forgetButton.exists()).toBe(true);
    expect(forgetButton.text()).toContain('解除配对');
  });

  it('asks for confirmation and does not forget when the confirmation is cancelled', async () => {
    const { wrapper, calls } = await mountReadyGuide();
    confirmState.answer = false;
    await wrapper.get('[data-testid="mobile-ai-pairing-forget"]').trigger('click');
    await flushPromises();

    expect(confirmState.calls).toHaveLength(1);
    expect(confirmState.calls[0]).toMatchObject({
      title: '解除配对？',
      description:
        '解除配对后，本机保存的配对授权会被清除，旧授权将不可再用；如需继续使用，请重新配对。',
      confirmText: '解除配对',
      cancelText: '取消',
      variant: 'destructive',
    });
    expect(calls.forget).toHaveLength(0);
    expect(
      wrapper.get('[data-testid="mobile-ai-guide"]').attributes('data-mobile-ai-desktop-state'),
    ).toBe('ready');
    expect(wrapper.find('[data-testid="mobile-ai-pairing-unpair-notice"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="mobile-ai-pairing-unpair-error"]').exists()).toBe(false);
  });

  it('calls forget after confirmation and returns to unpaired with explicit notice and unpaired port', async () => {
    const { wrapper, store, scope, calls } = await mountReadyGuide({
      port: (currentStore) =>
        createAvailabilityPort(async () =>
          currentStore.values.size > 0 ? READY_AVAILABILITY : UNPAIRED_AVAILABILITY,
        ),
    });
    expect(
      wrapper.get('[data-testid="mobile-ai-t3-readonly"]').attributes('data-t3-readonly-state'),
    ).toBe('ready');

    confirmState.answer = true;
    await wrapper.get('[data-testid="mobile-ai-pairing-forget"]').trigger('click');
    await flushPromises();

    expect(confirmState.calls).toHaveLength(1);
    expect(calls.forget).toEqual([scope]);
    expect(await store.store.load(scope)).toBeNull();
    expect(
      wrapper.get('[data-testid="mobile-ai-guide"]').attributes('data-mobile-ai-desktop-state'),
    ).toBe('unpaired');
    expect(wrapper.find('[data-testid="mobile-ai-pairing-forget"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="mobile-ai-pairing-unpair-notice-title"]').text()).toBe(
      '已解除配对',
    );
    const noticeDescription = wrapper
      .get('[data-testid="mobile-ai-pairing-unpair-notice-description"]')
      .text();
    expect(noticeDescription).toContain('旧的配对授权已失效');
    expect(noticeDescription).toContain('重新配对');
    const panel = wrapper.get('[data-testid="mobile-ai-t3-readonly"]');
    expect(panel.attributes('data-t3-readonly-state')).toBe('unpaired');
    expect(panel.attributes('data-t3-readonly-reason')).toBe('unpaired');
    expect(wrapper.get('[data-testid="mobile-ai-guide"]').text()).not.toContain(
      'access-token-secret-d',
    );
  });

  it('shows a fixed reason when forget fails and lets the user retry without leaking secrets', async () => {
    const leakedError = new Error(
      'clear failed credential=leak-credential accessToken=leak-token ticket=leak-ticket url=http://192.168.1.20:4001/?token=leak-query',
    );
    let attempts = 0;
    const { wrapper, store, scope, calls } = await mountReadyGuide({
      forget: async (_scope, clear) => {
        attempts += 1;
        if (attempts === 1) throw leakedError;
        await clear();
      },
    });
    confirmState.answer = true;

    await wrapper.get('[data-testid="mobile-ai-pairing-forget"]').trigger('click');
    await flushPromises();
    expect(calls.forget).toHaveLength(1);
    expect(
      wrapper.get('[data-testid="mobile-ai-guide"]').attributes('data-mobile-ai-desktop-state'),
    ).toBe('ready');
    const errorNode = wrapper.get('[data-testid="mobile-ai-pairing-unpair-error"]');
    expect(errorNode.attributes('data-unpair-error-kind')).toBe('storage-error');
    expect(errorNode.text()).toContain('解除配对失败');
    expect(errorNode.text()).toContain('本机安全存储');
    const textAfterFailure = wrapper.get('[data-testid="mobile-ai-guide"]').text();
    for (const secret of [
      'leak-credential',
      'leak-token',
      'leak-ticket',
      'leak-query',
      'accessToken',
      'ticket=',
      'credential=',
    ]) {
      expect(textAfterFailure).not.toContain(secret);
    }
    expect(wrapper.find('[data-testid="mobile-ai-pairing-unpair-notice"]').exists()).toBe(false);
    expect(await store.store.load(scope)).not.toBeNull();

    await wrapper.get('[data-testid="mobile-ai-pairing-forget"]').trigger('click');
    await flushPromises();
    expect(confirmState.calls).toHaveLength(2);
    expect(calls.forget).toHaveLength(2);
    expect(
      wrapper.get('[data-testid="mobile-ai-guide"]').attributes('data-mobile-ai-desktop-state'),
    ).toBe('unpaired');
    expect(wrapper.find('[data-testid="mobile-ai-pairing-unpair-error"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="mobile-ai-pairing-unpair-notice"]').exists()).toBe(true);
    expect(await store.store.load(scope)).toBeNull();
  });

  it('keeps the read-only port unpaired and ignores a late response from before forget', async () => {
    let holdNext: ReturnType<typeof deferred<MobileT3SessionAvailability>> | null = null;
    const { wrapper, store } = await mountReadyGuide({
      port: (currentStore) =>
        createAvailabilityPort(() => {
          if (holdNext) {
            const held = holdNext;
            holdNext = null;
            return held.promise;
          }
          return Promise.resolve(
            currentStore.values.size > 0 ? READY_AVAILABILITY : UNPAIRED_AVAILABILITY,
          );
        }),
    });
    const panel = wrapper.get('[data-testid="mobile-ai-t3-readonly"]');
    expect(panel.attributes('data-t3-readonly-state')).toBe('ready');

    // Start a read-only refresh whose response will arrive after unpairing.
    await wrapper.get('[data-testid="mobile-ai-pairing-disconnect"]').trigger('click');
    await flushPromises();
    const lateResponse = deferred<MobileT3SessionAvailability>();
    holdNext = lateResponse;
    await wrapper.get('[data-testid="mobile-ai-pairing-reconnect"]').trigger('click');
    await flushPromises();
    expect(holdNext).toBeNull();

    confirmState.answer = true;
    await wrapper.get('[data-testid="mobile-ai-pairing-forget"]').trigger('click');
    await flushPromises();
    expect(
      await store.store.load({ serverOrigin: window.location.origin, identityId: 'account-1' }),
    ).toBeNull();
    expect(
      wrapper.get('[data-testid="mobile-ai-guide"]').attributes('data-mobile-ai-desktop-state'),
    ).toBe('unpaired');
    expect(panel.attributes('data-t3-readonly-state')).toBe('unpaired');
    expect(panel.attributes('data-t3-readonly-reason')).toBe('unpaired');

    // The stale pre-forget generation result (ready) must not overwrite unpaired.
    lateResponse.resolve(READY_AVAILABILITY);
    await flushPromises();
    expect(panel.attributes('data-t3-readonly-state')).toBe('unpaired');
    expect(panel.attributes('data-t3-readonly-reason')).toBe('unpaired');
  });

  it('exposes no write actions and uses the shared dialog instead of native confirm', async () => {
    const { wrapper } = await mountReadyGuide();
    for (const node of wrapper.findAll('[data-testid]')) {
      const id = node.attributes('data-testid') ?? '';
      expect(id).not.toMatch(/send|approve|dispatch|command/i);
    }
    expect(wrapper.find('textarea').exists()).toBe(false);
    const pageSource = readFileSync(resolve(__dirname, './MobileAiGuidePage.vue'), 'utf8');
    expect(pageSource).not.toContain('window.confirm');
    expect(pageSource).not.toContain('window.prompt');
    expect(pageSource).not.toContain('dispatchCommand');
    expect(pageSource).not.toContain('orchestration.dispatchCommand');
  });
});

describe('MobileShell + MobileAiGuidePage C-a-3c-4 — browser WebView workspace integration', () => {
  beforeEach(() => {
    setViewport(390);
  });

  function createFakeWebViewPort(initial: MobileT3WebViewLifecycleSnapshot) {
    let snapshot = initial;
    let openInstance = initial.visible;
    const listeners = new Set<(next: MobileT3WebViewLifecycleSnapshot) => void>();
    const emit = (next: MobileT3WebViewLifecycleSnapshot) => {
      snapshot = next;
      for (const listener of [...listeners]) listener(next);
    };
    const port: MobileT3WebViewPort = {
      getSnapshot: () => snapshot,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      hydrate: vi.fn(async () => snapshot),
      pair: vi.fn(async () => snapshot),
      connect: vi.fn(async (_scope, opts) => {
        openInstance = true;
        emit({ ...snapshot, state: 'connected', visible: opts?.visible ?? true });
        return snapshot;
      }),
      reconnect: vi.fn(async () => snapshot),
      retry: vi.fn(async () => snapshot),
      disconnect: vi.fn(async () => {
        openInstance = false;
        emit({ ...snapshot, visible: false });
        return snapshot;
      }),
      revoke: vi.fn(async () => {
        openInstance = false;
        const next: MobileT3WebViewLifecycleSnapshot = {
          ...snapshot,
          state: 'revoked',
          session: null,
          visible: false,
          requiresRescan: true,
        };
        emit(next);
        return { remote: 'revoked' as const, snapshot: next };
      }),
      flushPendingRevoke: vi.fn(async () => 'none' as const),
      handleIdentitySwitch: vi.fn(async () => {
        openInstance = false;
        const next: MobileT3WebViewLifecycleSnapshot = {
          state: 'unpaired',
          session: null,
          visible: false,
          canGoBack: false,
          keyboard: { visible: false, height: 0, heightPx: 0 },
          requiresRescan: false,
          error: null,
        };
        emit(next);
        return next;
      }),
      show: vi.fn(async () => emit({ ...snapshot, visible: true })),
      hide: vi.fn(async () => emit({ ...snapshot, visible: false })),
      updateBounds: vi.fn(async () => undefined),
      goBack: vi.fn(async () => ({ handled: true, canGoBack: false })),
      clearProfile: vi.fn(async () => ({
        cleared: true,
        profileName: 'memoflow_t3_b-1',
        isolated: true,
        supported: true,
      })),
      hasOpenInstance: () => openInstance,
    };
    return { port, emit };
  }

  const CONNECTED_SNAPSHOT: MobileT3WebViewLifecycleSnapshot = {
    state: 'connected',
    session: {
      mode: 'browser-session',
      baseUrl: 'http://192.168.1.20:4001',
      environmentId: 'env-a',
      identityId: 'desktop-id-a',
      profileId: 'b-1',
      grantId: 'grant-a',
      profileName: 'memoflow_t3_b-1',
      label: 'Desktop A',
      canRecover: true,
    },
    visible: true,
    canGoBack: true,
    keyboard: { visible: false, height: 0, heightPx: 0 },
    requiresRescan: false,
    error: null,
  };

  it('skips the legacy readonly panel, hides on tab switch without disconnecting, and clears native keyboard state', async () => {
    const fake = createFakeWebViewPort(CONNECTED_SNAPSHOT);
    const legacyResolve = vi.fn(async (): Promise<MobileT3SessionAvailability> => ({
      binding: null,
      unavailable: 'unpaired',
    }));
    const { wrapper, router } = await mountHost(
      '/?section=ai',
      () => {
        useAuthenticationStore().hydrateCloudSession(signedInSession());
      },
      {
        t3WebViewPort: fake.port,
        t3SessionPort: {
          resolveSession: legacyResolve,
          getBinding: async () => null,
          getScopes: async () => [],
          validateSession: async () => ({ valid: false, hasReadScope: false }),
          requestRpcTicket: async () => {
            throw new Error('unused');
          },
          getRpcSocketUrl: async () => '',
        },
      },
    );
    expect(wrapper.find('[data-testid="mobile-t3-workspace"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="mobile-ai-t3-readonly"]').exists()).toBe(false);
    expect(legacyResolve).not.toHaveBeenCalled();

    // Native keyboard collapses bottom bar while AI is active.
    fake.emit({
      ...CONNECTED_SNAPSHOT,
      keyboard: { visible: true, height: 280, heightPx: 840 },
    });
    await flushPromises();
    expect(
      wrapper.get('[data-testid="mobile-shell"]').attributes('data-mobile-keyboard-open'),
    ).toBe('true');

    // Leaving AI hides native container (never disconnects/revokes) and restores bottom bar.
    await router.push('/');
    await flushPromises();
    expect(fake.port.hide).toHaveBeenCalled();
    expect(fake.port.disconnect).not.toHaveBeenCalled();
    expect(fake.port.revoke).not.toHaveBeenCalled();
    expect(
      wrapper.get('[data-testid="mobile-shell"]').attributes('data-mobile-keyboard-open'),
    ).toBe('false');
  });

  it('delegates Android back button to native goBack() before router.back() and guards duplicate presses', async () => {
    const fake = createFakeWebViewPort(CONNECTED_SNAPSHOT);
    const goBackDeferred = deferred<{ handled: boolean; canGoBack: boolean }>();
    fake.port.goBack = vi.fn(() => goBackDeferred.promise);

    let backListener: ((event: { canGoBack: boolean }) => void) | undefined;
    const origCapacitor = (window as { Capacitor?: unknown }).Capacitor;
    (window as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: {
        App: {
          addListener: vi.fn((_name: string, fn: (event: { canGoBack: boolean }) => void) => {
            backListener = fn;
            return { remove: vi.fn() };
          }),
        },
      },
    };
    try {
      const { router } = await mountHost(
        '/?section=ai',
        () => {
          useAuthenticationStore().hydrateCloudSession(signedInSession());
        },
        { t3WebViewPort: fake.port },
      );
      const routerBackSpy = vi.spyOn(router, 'back');

      expect(backListener).toBeDefined();
      // Rapid double-press only invokes goBack() once while in flight.
      backListener!({ canGoBack: true });
      backListener!({ canGoBack: true });
      expect(fake.port.goBack).toHaveBeenCalledTimes(1);

      goBackDeferred.resolve({ handled: true, canGoBack: false });
      await flushPromises();
      expect(routerBackSpy).not.toHaveBeenCalled();
    } finally {
      if (origCapacitor === undefined) {
        Reflect.deleteProperty(window as object, 'Capacitor');
      } else {
        (window as { Capacitor?: unknown }).Capacitor = origCapacitor;
      }
    }
  });

  it('opens the connection manager after hiding native WebView when re-tapping the connected AI tab', async () => {
    const fake = createFakeWebViewPort(CONNECTED_SNAPSHOT);
    const { wrapper } = await mountHost(
      '/?section=ai',
      () => {
        useAuthenticationStore().hydrateCloudSession(signedInSession());
      },
      { t3WebViewPort: fake.port },
    );
    await wrapper.get('[data-testid="mobile-tab-ai"]').trigger('click');
    await flushPromises();
    expect(fake.port.hide).toHaveBeenCalled();
    expect(
      document.body.querySelector('[data-testid="mobile-t3-connection-manager"]'),
    ).not.toBeNull();
    wrapper.unmount();
  });
});
