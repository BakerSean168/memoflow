/**
 * 窄屏账号面（「我」页与顶部头像弹窗共用的逻辑）。
 *
 * 顶部头像弹窗取代底部切换栏后，「编辑资料 / 设置 / 退出登录」两个入口必须
 * 走完全相同的既有流程，所以把「我」页原有的账号身份、个人资料编辑意图、
 * 全屏设置对话框与统一退出确认门原样抽到这里，由 MobileMePage 与
 * MobileAccountPopover 各自挂载一份。没有新业务逻辑：
 * - 身份：`useAccountStore` / `useAuthenticationStore` + `useAccountAvatar`；
 * - 编辑资料：`PROFILE_EDITOR_INTENT_KEY`（壳内同一个 intent）+ 既有
 *   `AccountProfileEditorDialog`；
 * - 设置：既有 `UserSettingsView` 占满可用区，关闭回来源页；
 * - 退出：既有 `useAccountSignOut` 确认门 + 既有执行流程（取消保留会话）；
 * - 本机访客：持久化的 `memoflow.mobile.guest-profile` 指针 + 未登录状态。
 */
import { computed, inject, ref, type ComputedRef, type Ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import {
  useAccountAvatar,
  useAccountSignOut,
  useAccountStore,
  useAuthenticationStore,
} from '@memoflow/account-ui';
import { createProfileEditorIntent } from '@memoflow/account-ui/host';
import { PROFILE_EDITOR_INTENT_KEY } from '../../di/keys';
import { resolveMobileSettingsReturn } from './mobile-me-page';

export interface UseMobileAccountSurface {
  /** 真实登录身份（本机访客时显示访客标题）。 */
  displayName: ComputedRef<string>;
  accountEmail: ComputedRef<string | null>;
  accountAvatarUrl: ComputedRef<string | null>;
  /** 是否本机访客（未登录且存在持久化的访客指针）。 */
  isGuestMode: ComputedRef<boolean>;
  /** 个人资料编辑意图（壳内同一 intent；独立挂载时兜底本地一份）。 */
  profileEditorIntent: ReturnType<typeof createProfileEditorIntent>;
  profileEditorOpen: ComputedRef<boolean>;
  openProfileEditor: () => void;
  settingsOpen: Ref<boolean>;
  settingsSession: Ref<number>;
  openSettings: () => void;
  closeSettings: () => void;
  /** 打开设置并把来源记为当前路由（关闭时回到这里）。 */
  openSettingsFromOrigin: (origin: { path: string; query: Record<string, string> }) => void;
  signingOut: Ref<boolean>;
  lastSignOutError: Ref<string | null>;
  handleSignOut: () => Promise<void>;
  handleGuestLogin: () => void;
}

export function useMobileAccountSurface(): UseMobileAccountSurface {
  const { t } = useI18n();
  const route = useRoute();
  const router = useRouter();

  const accountStore = useAccountStore();
  const authStore = useAuthenticationStore();
  const { avatarUrl: accountAvatarUrl } = useAccountAvatar(
    () => accountStore.currentAccount?.profile?.avatarUrl ?? null,
  );
  const userName = computed<string | undefined>(
    () => accountStore.currentAccount?.profile?.nickname ?? authStore.currentIdentity?.name,
  );
  const accountEmail = computed<string | null>(() => authStore.currentIdentity?.email ?? null);

  // ── 本机访客：持久化的本机访客资料 + 未登录状态（不伪造 isAuthenticated） ──
  function readStoredGuestProfile(): { identityId: string; profile: string } | null {
    try {
      const raw = localStorage.getItem('memoflow.mobile.guest-profile');
      if (!raw) return null;
      const parsed = JSON.parse(raw) as { identityId?: unknown; profile?: unknown };
      if (
        typeof parsed.identityId !== 'string' ||
        !parsed.identityId.startsWith('local-guest:') ||
        typeof parsed.profile !== 'string' ||
        !parsed.profile.startsWith('guest-')
      ) {
        return null;
      }
      return { identityId: parsed.identityId, profile: parsed.profile };
    } catch {
      return null;
    }
  }
  const storedGuestProfile = readStoredGuestProfile();
  const isGuestMode = computed(() => storedGuestProfile !== null && !authStore.isAuthenticated);
  const displayName = computed(() =>
    isGuestMode.value ? t('auth.guest.title') : userName.value || t('shell.guest'),
  );

  function recordGuestLoginPointer(): void {
    try {
      localStorage.setItem(
        'memoflow.mobile.guest-login-origin',
        JSON.stringify({
          source: 'guest',
          ...(storedGuestProfile
            ? {
                guestIdentityId: storedGuestProfile.identityId,
                guestProfile: storedGuestProfile.profile,
              }
            : {}),
          recordedAt: new Date().toISOString(),
        }),
      );
    } catch {
      // Best-effort pointer persistence for the post-login merge prompt.
    }
  }
  function handleGuestLogin(): void {
    recordGuestLoginPointer();
    void router.push('/auth').catch(() => {});
  }

  // ── 账号资料：复用既有 intent 与对话框 ──
  const profileEditorIntent =
    inject(PROFILE_EDITOR_INTENT_KEY, null) ?? createProfileEditorIntent();
  const profileEditorOpen = computed({
    get: () => profileEditorIntent.open.value,
    set: (open: boolean) => {
      profileEditorIntent.open.value = open;
    },
  });
  function openProfileEditor(): void {
    profileEditorIntent.request();
  }

  // ── 设置：既有 UserSettingsView 占满可用区，关闭回来源页 ──
  const settingsOpen = ref(false);
  const settingsSession = ref(0);
  const settingsOrigin = ref<{ path: string; query: Record<string, string> } | null>(null);
  function openSettingsFromOrigin(origin: { path: string; query: Record<string, string> }): void {
    settingsSession.value += 1;
    settingsOrigin.value = origin;
    settingsOpen.value = true;
  }
  function openSettings(): void {
    // 「我」页入口：关闭设置回到「我」（沿用原 MobileMePage 的来源记录）。
    openSettingsFromOrigin({ path: '/', query: { section: 'me' } });
  }
  function closeSettings(): void {
    if (!settingsOpen.value) return;
    settingsOpen.value = false;
    // 关闭设置回原处：从来源页打开即回来源；若地址另有站内来源则回来源，
    // 无来源（直接深链）回「我」，不盲退到壳外地址。
    const target = settingsOrigin.value ?? resolveMobileSettingsReturn(route.query);
    settingsOrigin.value = null;
    if (route.fullPath !== router.resolve(target).fullPath) {
      void router.replace(target).catch(() => {});
    }
  }

  // ── 退出登录：既有确认门 + 既有执行流程；取消保留会话 ──
  const { confirmSignOut, executeSignOut } = useAccountSignOut();
  const signingOut = ref(false);
  const lastSignOutError = ref<string | null>(null);
  async function handleSignOut(): Promise<void> {
    if (signingOut.value) return;
    lastSignOutError.value = null;
    if (!(await confirmSignOut())) return;
    signingOut.value = true;
    try {
      await executeSignOut();
    } catch (error) {
      // 宿主执行失败时界面与身份保留，由用户重试；这里只展示失败提示。
      lastSignOutError.value =
        error instanceof Error && error.message
          ? error.message
          : t('account.logoutHandlerUnavailable');
    } finally {
      signingOut.value = false;
    }
  }

  return {
    displayName,
    accountEmail,
    accountAvatarUrl,
    isGuestMode,
    profileEditorIntent,
    profileEditorOpen,
    openProfileEditor,
    settingsOpen,
    settingsSession,
    openSettings,
    closeSettings,
    openSettingsFromOrigin,
    signingOut,
    lastSignOutError,
    handleSignOut,
    handleGuestLogin,
  };
}
