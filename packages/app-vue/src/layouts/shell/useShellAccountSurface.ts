/**
 * AppShell account surface（#1677 AppShell-3 shell-account-surface）
 *
 * 从 AppShell 抽出的账户面协调逻辑：消费 authentication/account store、
 * Desktop 访问快照、头像/云同步状态与 Profile 注册表，派生账户卡（头像、
 * 昵称、邮箱、身份与云状态投影、未验证邮箱提示、云同步指示条）并把账户
 * 相关动作（云连接、加账户、切换/刷新 Profile、编辑资料、退出登录、验证邮箱）
 * 接回 ShellWorkspace / ShellAccountMenu 的既有 props 回调面。
 *
 * 纯结构拆分：组合式不新增弹窗/抽屉/页面流转与文案，不新增 `provide`；
 * `useDeviceKeymap` / `useDesktopProfiles` / `useAccountSignOut` /
 * `useAccountAvatar` 原样调用。Profile 导入邀请与云连接对话框状态留在
 * AppShell，由调用方注入的 `closeOverlaySidebar` / `onOpenCloudConnection`
 * 承接既有「先关 overlay 侧栏再动作 / 写入对话框状态」时序；DOM 结构、
 * 类名与视觉不变。
 */
import { computed, inject, ref, type ComputedRef, type Ref } from 'vue';
import { useRouter } from 'vue-router';
import { storeToRefs } from 'pinia';
import {
  WindowChannels,
  type DesktopAccessSnapshot,
  type ProfileSummary,
} from '@memoflow/desktop-contracts';
import { DESKTOP_ACCESS_SNAPSHOT_KEY, DESKTOP_BRIDGE_KEY } from '../../di/keys';
import {
  useAccountAvatar,
  useAccountSignOut,
  useAccountStore,
  useAuthenticationStore,
} from '@memoflow/account-ui';
import { createProfileEditorIntent, type ProfileEditorIntent } from '@memoflow/account-ui/host';
import { useDesktopProfiles } from '../../shared/composables/useDesktopProfiles';
import { useDeviceKeymap } from '../../shared/keyboard/device-keymap';

export type ShellIdentityKind = 'local' | 'registered-local' | 'cloud';
export type CloudConnectionIntent = 'add_account' | 'reauthenticate';

export interface UseShellAccountSurfaceOptions {
  /** Desktop 宿主判定（AppShell 的 `isDesktop`）。 */
  isDesktop: boolean;
  /** 关闭 AI overlay 侧栏（AppShell 既有 `closeOverlaySidebar`）。 */
  closeOverlaySidebar: () => void;
  /** 打开云连接对话框；Web 分支直接路由 `/auth`，不调用。 */
  onOpenCloudConnection: (intent: CloudConnectionIntent) => void;
}

export interface ShellAccountSurface {
  // ── 账户 / 身份投影 ──
  desktopAccess: Ref<DesktopAccessSnapshot | null>;
  desktopProfiles: Ref<ProfileSummary[]>;
  userName: ComputedRef<string | undefined>;
  accountEmail: ComputedRef<string | null>;
  shellIdentityKind: ComputedRef<ShellIdentityKind>;
  shellCloudConnected: ComputedRef<boolean>;
  needsEmailVerification: ComputedRef<boolean>;
  /** 仅云绑定 Profile 显示同步指示条；本地账户保持空白。 */
  syncIndicatorVisible: ComputedRef<boolean>;
  cloudSyncPending: Ref<boolean>;
  cloudAlignedAt: Ref<number | null>;
  // ── 个人资料编辑意图（#856；对话框由 ShellWorkspace 插槽渲染） ──
  profileEditorIntent: ProfileEditorIntent;
  profileEditorOpen: ComputedRef<boolean>;
  // ── 账户动作 ──
  refreshProfiles: () => Promise<void>;
  switchProfile: (profileId: string) => Promise<void>;
  refreshAccountAvatar: () => Promise<void>;
  dismissCloudAlignment: () => Promise<void>;
  openCloudConnection: () => void;
  addMenuAccount: () => Promise<void>;
  handleLogout: () => Promise<void>;
  goVerifyEmail: () => void;
}

export function useShellAccountSurface(
  options: UseShellAccountSurfaceOptions,
): ShellAccountSurface {
  const { isDesktop, closeOverlaySidebar, onOpenCloudConnection } = options;
  const router = useRouter();

  // ── 用户 / 账户入口（顶部账户菜单，§9） ──
  const authStore = useAuthenticationStore();
  const accountStore = useAccountStore();
  const { isAuthenticated } = storeToRefs(authStore);
  const { isDesktopSignOut, confirmSignOut, executeSignOut } = useAccountSignOut();
  const desktopAccess = inject(DESKTOP_ACCESS_SNAPSHOT_KEY, ref(null));
  useDeviceKeymap(() => authStore.getIdentityId, desktopAccess);
  const desktopBridge = inject(DESKTOP_BRIDGE_KEY, null);
  const { profiles: desktopProfiles, refreshProfiles, switchProfile } = useDesktopProfiles();

  const userName = computed<string | undefined>(
    () =>
      desktopProfiles.value.find(
        (profile) => profile.profileId === desktopAccess.value?.profile?.profileId,
      )?.displayName ??
      desktopAccess.value?.profile?.displayName ??
      accountStore.currentAccount?.profile.nickname ??
      authStore.currentIdentity?.name,
  );
  const shellCloudConnected = computed(
    () =>
      isAuthenticated.value &&
      (!isDesktop ||
        (desktopAccess.value?.profile?.profileKind === 'registered' &&
          desktopAccess.value.cloudState !== 'REAUTH_REQUIRED' &&
          desktopAccess.value.cloudState !== 'ACCOUNT_CLOSED')),
  );
  const shellIdentityKind = computed<ShellIdentityKind>(() => {
    if (shellCloudConnected.value) return 'cloud';
    if (desktopAccess.value?.profile) {
      return desktopAccess.value.profile.profileKind === 'local' ? 'local' : 'registered-local';
    }
    return accountStore.currentAccount ? 'registered-local' : 'local';
  });

  const {
    cloudSyncPending,
    cloudAlignedAt,
    dismissCloudAlignment,
    refresh: refreshAccountAvatar,
  } = useAccountAvatar();
  /** Only a cloud-bound Profile has a sync indicator; local accounts stay bare. */
  const syncIndicatorVisible = computed(
    () => isDesktop && Boolean(desktopAccess.value?.profile?.cloudAccountId),
  );

  const needsEmailVerification = computed(
    () => isAuthenticated.value && authStore.currentIdentity?.emailVerified === false,
  );

  /**
   * 个人卡片（#856）：账户块只发出「打开编辑个人资料」意图，对话框由 #857 实现
   * 并消费同一个 intent（`open` 双向绑定）。壳内 provide（AppShell 负责），
   * 侧栏与后续对话框都读这一份。
   */
  const profileEditorIntent = createProfileEditorIntent();
  /** `v-model:open` bridge: the dialog closes through the same intent the sidebar opens. */
  const profileEditorOpen = computed({
    get: () => profileEditorIntent.open.value,
    set: (open: boolean) => {
      profileEditorIntent.open.value = open;
    },
  });

  /** 云账户在账户块与个人卡片里显示邮箱；本地账户没有邮箱。 */
  const accountEmail = computed<string | null>(() => authStore.currentIdentity?.email ?? null);

  function goVerifyEmail() {
    void router.push({ path: '/auth', query: { scene: 'verify-email' } });
  }

  function openCloudConnection() {
    closeOverlaySidebar();
    if (isDesktop) {
      onOpenCloudConnection(
        desktopAccess.value?.profile?.cloudAccountId ? 'reauthenticate' : 'add_account',
      );
      return;
    }
    void router.push('/auth').catch(() => {});
  }

  async function addMenuAccount() {
    closeOverlaySidebar();
    await desktopBridge?.invoke(WindowChannels.TRANSITION_TO_PROFILE_ACCESS, {
      view: 'login',
    });
  }

  async function handleLogout() {
    closeOverlaySidebar();
    // The account menu never confirmed before; only the desktop "退出账号" adds
    // the dialog, and it is the same one the Settings section uses.
    if (isDesktopSignOut.value && !(await confirmSignOut())) return;
    await executeSignOut().catch(() => undefined);
  }

  return {
    desktopAccess,
    desktopProfiles,
    userName,
    accountEmail,
    shellIdentityKind,
    shellCloudConnected,
    needsEmailVerification,
    syncIndicatorVisible,
    cloudSyncPending,
    cloudAlignedAt,
    profileEditorIntent,
    profileEditorOpen,
    refreshProfiles,
    switchProfile,
    refreshAccountAvatar,
    dismissCloudAlignment,
    openCloudConnection,
    addMenuAccount,
    handleLogout,
    goVerifyEmail,
  };
}
