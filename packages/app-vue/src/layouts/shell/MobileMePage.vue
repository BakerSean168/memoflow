<script setup lang="ts">
/**
 * MobileMePage（Issue #1685 切片 4）— 窄屏「我」页（传统手机用户页面）。
 *
 * - 账号区只显示真实登录身份（头像 / 昵称 / 账号标识）与当前服务器地址；
 *   读不到真实来源时隐藏服务器行，不虚构地址、不显示「已同步」或在线状态。
 * - 入口都放在页面内：「账号与个人资料」打开既有 AccountProfileEditorDialog
 *   （经 PROFILE_EDITOR_INTENT_KEY 同一 intent）、「设置」打开既有
 *   UserSettingsView 全屏占满可用区并关闭回「我」、退出登录独立放末尾。
 *   不提供桌面切号菜单，不恢复顶栏头像弹窗菜单形态。
 * - A2：宿主没注入同步/更新服务时，不渲染「同步状态」「更新」两行——既不是
 *   只读说明，也不是点了没用的假动作；有服务时才显示真实状态与可执行动作
 *   （复用既有 SyncStatusIndicator / DesktopUpdateShellIndicator 的真实展示，
 *   可展开同步详情，更新进更新设置）。
 * - 退出登录统一走既有 useAccountSignOut 确认门（取消保留会话，确认后执行既有
 *   登出流程）。
 */
import { computed, inject, onBeforeUnmount, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import {
  ChevronRight,
  Download,
  Info,
  LogIn,
  LogOut,
  RefreshCw,
  Settings,
  UserPen,
} from '@lucide/vue';
import { Button, Dialog } from '@memoflow/ui-vue-shadcn';
import type { DesktopSyncSnapshotDTO, DesktopUpdateSnapshotDTO } from '@memoflow/desktop-contracts';
import {
  AccountProfileEditorDialog,
  useAccountAvatar,
  useAccountSignOut,
  useAccountStore,
  useAuthenticationStore,
} from '@memoflow/account-ui';
import { createProfileEditorIntent } from '@memoflow/account-ui/host';
import { UserSettingsView } from '@memoflow/setting-ui';
import {
  DESKTOP_SYNC_STATUS_SERVICE_KEY,
  DESKTOP_UPDATE_SERVICE_KEY,
  PROFILE_EDITOR_INTENT_KEY,
  RUNTIME_SERVER_ADDRESS_KEY,
} from '../../di/keys';
import {
  MOBILE_GUEST_MERGE_PORT_KEY,
  createIdleMobileGuestMergeSnapshot,
  type MobileGuestMergeSnapshot,
} from '../../di/mobile-guest-merge';
import ProductDialogShell from '../../shared/components/ProductDialogShell.vue';
import SyncStatusIndicator from './SyncStatusIndicator.vue';
import DesktopUpdateShellIndicator from './DesktopUpdateShellIndicator.vue';
import { presentSyncStatusIndicator } from './sync-status-indicator.presentation';
import { presentDesktopUpdateShellIndicator } from './desktop-update-shell-indicator.presentation';
import {
  resolveMobileMeCapabilities,
  resolveMobileServerAddress,
  resolveMobileSettingsReturn,
} from './mobile-me-page';

const { t } = useI18n();
const route = useRoute();
const router = useRouter();

// ── 真实登录身份 ──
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

// ── 当前服务器地址（只投影真实来源，无来源不显示） ──
const runtimeServer = inject(RUNTIME_SERVER_ADDRESS_KEY, null);
const serverAddress = computed<string | null>(() =>
  resolveMobileServerAddress({
    pageOrigin: typeof window === 'undefined' ? null : window.location.origin,
    runtimeBaseUrl: runtimeServer?.baseUrl ?? null,
  }),
);

// ── 宿主能力：无同步/更新服务时两行都不渲染（A2） ──
const syncService = inject(DESKTOP_SYNC_STATUS_SERVICE_KEY, null);
const updateService = inject(DESKTOP_UPDATE_SERVICE_KEY, null);
const capabilities = computed(() =>
  resolveMobileMeCapabilities({
    hasSyncService: syncService !== null,
    hasUpdateService: updateService !== null,
  }),
);

// 同步行的真实状态：与桌面 SyncStatusIndicator 订阅同一个服务、同一份快照，
// 只在宿主确实提供了同步服务时读取，并随组件卸载退订。
const syncSnapshot = ref<DesktopSyncSnapshotDTO | null>(null);
let syncRevision = 0;
let syncActive = true;
let syncUnsubscribe: (() => void) | null = null;
function adoptSyncSnapshot(next: DesktopSyncSnapshotDTO): void {
  syncRevision += 1;
  syncSnapshot.value = next;
}
function readSyncSnapshot(): void {
  if (!syncService) return;
  const requestRevision = syncRevision;
  void syncService.getSnapshot().then((result) => {
    if (!syncActive || !result.ok || syncRevision !== requestRevision) return;
    adoptSyncSnapshot(result.data);
  });
}

const syncPresentation = computed(() =>
  presentSyncStatusIndicator({
    cloudAccountBound: capabilities.value.hasSyncService,
    snapshot: syncSnapshot.value,
    avatarPending: false,
  }),
);
const syncSummary = computed<string>(() => {
  const current = syncPresentation.value;
  if (!current) return '';
  if (current.state === 'error') return t('shell.sync.state.error');
  if (current.state === 'offline') return t('shell.sync.state.offline');
  if (current.state === 'pending') return t('shell.sync.state.pending');
  return t('shell.sync.state.synced');
});
const syncRowTone = computed(() =>
  syncPresentation.value?.state === 'error' ? 'text-destructive' : 'text-muted-foreground',
);
const syncDetailsOpen = ref(false);
function toggleSyncDetails(): void {
  syncDetailsOpen.value = !syncDetailsOpen.value;
  if (syncDetailsOpen.value) readSyncSnapshot();
}

const updateSnapshot = ref<DesktopUpdateSnapshotDTO | null>(null);
let updateRevision = 0;
let updateActive = true;
let updateUnsubscribe: (() => void) | null = null;
function adoptUpdateSnapshot(next: DesktopUpdateSnapshotDTO): void {
  updateRevision += 1;
  updateSnapshot.value = next;
}
function readUpdateSnapshot(): void {
  if (!updateService) return;
  const requestRevision = updateRevision;
  void updateService.getSnapshot().then((result) => {
    if (!updateActive || !result.ok || updateRevision !== requestRevision) return;
    adoptUpdateSnapshot(result.data);
  });
}
const updateSummary = computed<string | null>(() => {
  const presentation = presentDesktopUpdateShellIndicator(updateSnapshot.value);
  if (!presentation) return null;
  return t(presentation.labelKey, { version: presentation.version ?? '' });
});

const guestMergePort = inject(MOBILE_GUEST_MERGE_PORT_KEY, null);
const guestMergeSnapshot = ref<MobileGuestMergeSnapshot>(
  guestMergePort ? guestMergePort.getSnapshot() : createIdleMobileGuestMergeSnapshot(),
);
const guestMergeHint = computed<string>(() => {
  const phase = guestMergeSnapshot.value.phase;
  if (phase === 'waiting_sync') return t('shell.mobile.guestMerge.entryHintWaitingSync');
  if (phase === 'partial') return t('shell.mobile.guestMerge.entryHintPartial');
  if (phase === 'failed' || phase === 'unreadable') {
    return t('shell.mobile.guestMerge.entryHintFailed');
  }
  return t('shell.mobile.guestMerge.entryHintPrompt');
});
let guestMergeUnsubscribe: (() => void) | null = null;
function openGuestMerge(): void {
  void guestMergePort?.open();
}

function connectServices(): void {
  syncActive = true;
  if (capabilities.value.hasSyncService && syncService) {
    syncUnsubscribe = syncService.subscribe(adoptSyncSnapshot);
    readSyncSnapshot();
  }
  updateActive = true;
  if (capabilities.value.hasUpdateService && updateService) {
    updateUnsubscribe = updateService.subscribe(adoptUpdateSnapshot);
    readUpdateSnapshot();
  }
  if (guestMergePort) {
    guestMergeSnapshot.value = guestMergePort.getSnapshot();
    guestMergeUnsubscribe = guestMergePort.subscribe((next) => {
      guestMergeSnapshot.value = next;
    });
  }
}
onMounted(connectServices);
onBeforeUnmount(() => {
  syncActive = false;
  updateActive = false;
  syncUnsubscribe?.();
  syncUnsubscribe = null;
  updateUnsubscribe?.();
  updateUnsubscribe = null;
  guestMergeUnsubscribe?.();
  guestMergeUnsubscribe = null;
});

// ── 账号资料：复用既有 intent 与对话框 ──
const profileEditorIntent = inject(PROFILE_EDITOR_INTENT_KEY, null) ?? createProfileEditorIntent();
const profileEditorOpen = computed({
  get: () => profileEditorIntent.open.value,
  set: (open: boolean) => {
    profileEditorIntent.open.value = open;
  },
});
function openProfileEditor(): void {
  profileEditorIntent.request();
}

// ── 设置：既有 UserSettingsView 占满可用区，关闭回「我」 ──
const settingsOpen = ref(false);
const settingsSession = ref(0);
/** 设置的来源页（打开时记下，关闭时回到这里；「我」页入口即回「我」）。 */
const settingsOrigin = ref<{ path: string; query: Record<string, string> } | null>(null);
function openSettingsFromOrigin(): void {
  settingsSession.value += 1;
  settingsOrigin.value = { path: '/', query: { section: 'me' } };
  settingsOpen.value = true;
}
function openSettings(): void {
  openSettingsFromOrigin();
}
function closeSettings(): void {
  if (!settingsOpen.value) return;
  settingsOpen.value = false;
  // 关闭设置回原处：从「我」页打开即回「我」；若地址另有站内来源则回来源，
  // 无来源（直接深链）回「我」，不盲退到壳外地址。
  const target = settingsOrigin.value ?? resolveMobileSettingsReturn(route.query);
  settingsOrigin.value = null;
  if (route.fullPath !== router.resolve(target).fullPath) {
    void router.replace(target).catch(() => {});
  }
}

// ── 更新：真实状态来自宿主更新服务；入口进更新设置 ──
function openUpdateSettings(): void {
  settingsOrigin.value = { path: '/', query: { section: 'me' } };
  openSettingsFromOrigin();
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
</script>

<template>
  <div
    class="flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
    data-testid="mobile-me-page"
  >
    <div class="min-h-0 flex-1 overflow-y-auto" data-testid="mobile-me-scroll">
      <div class="flex flex-col gap-4 px-4 py-4">
        <!-- 账号区：真实登录身份 + 当前服务器地址（无真实来源不显示） -->
        <section
          class="flex flex-col gap-3 rounded-xl border border-border bg-card p-3"
          data-testid="mobile-me-account"
          :aria-label="t('shell.mobile.me.accountSection')"
        >
          <div class="flex min-w-0 items-center gap-3">
            <span
              class="flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-full bg-primary text-base font-semibold text-primary-foreground"
              data-testid="mobile-me-avatar"
              aria-hidden="true"
            >
              <img
                v-if="accountAvatarUrl"
                :src="accountAvatarUrl"
                alt=""
                class="h-full w-full object-cover"
              />
              <template v-else>{{ displayName.slice(0, 2).toUpperCase() }}</template>
            </span>
            <div class="min-w-0 flex-1">
              <p class="truncate text-base font-semibold" data-testid="mobile-me-name">
                {{ displayName }}
              </p>
              <p
                v-if="accountEmail"
                class="truncate text-xs text-muted-foreground"
                data-testid="mobile-me-email"
              >
                {{ accountEmail }}
              </p>
              <p
                v-if="isGuestMode"
                class="truncate text-xs text-muted-foreground"
                data-testid="mobile-me-guest-note"
              >
                {{ t('auth.guest.dataOnly', '数据仅保存在此设备') }}
              </p>
            </div>
          </div>
          <div
            v-if="serverAddress && !isGuestMode"
            class="flex min-w-0 items-center gap-2 border-t border-border pt-3"
            data-testid="mobile-me-server"
          >
            <span class="shrink-0 text-xs text-muted-foreground">
              {{ t('shell.mobile.me.serverLabel') }}
            </span>
            <span
              class="min-w-0 flex-1 truncate text-xs font-medium"
              data-testid="mobile-me-server-address"
              :title="serverAddress"
            >
              {{ serverAddress }}
            </span>
          </div>
        </section>

        <!-- 访客：提供登录账号入口 -->
        <section
          v-if="isGuestMode"
          class="flex flex-col overflow-hidden rounded-xl border border-border bg-card"
          data-testid="mobile-me-guest-login-section"
        >
          <Button
            type="button"
            variant="ghost"
            class="flex h-12 w-full items-center justify-start gap-3 rounded-none px-3 text-sm font-normal"
            data-testid="mobile-me-guest-login"
            @click="handleGuestLogin"
          >
            <LogIn class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span class="min-w-0 flex-1 truncate text-left">
              {{ t('auth.guest.signIn', '登录账号') }}
            </span>
            <ChevronRight class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          </Button>
        </section>

        <!-- 访客数据合并入口（仅在登录后仍有待处理/待同步本机数据时展示） -->
        <section
          v-if="!isGuestMode && guestMergePort && guestMergeSnapshot.hasEntryPoint"
          class="flex flex-col overflow-hidden rounded-xl border border-border bg-card"
          data-testid="mobile-me-guest-merge-section"
        >
          <Button
            type="button"
            variant="ghost"
            class="flex h-auto min-h-12 w-full items-center justify-start gap-3 rounded-none px-3 py-2 text-sm font-normal"
            data-testid="mobile-me-guest-merge-row"
            @click="openGuestMerge"
          >
            <Download class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span class="min-w-0 flex-1 text-left">
              <span class="block truncate">{{ t('shell.mobile.guestMerge.entryLabel') }}</span>
              <span class="block truncate text-xs text-muted-foreground">
                {{ guestMergeHint }}
              </span>
            </span>
            <ChevronRight class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          </Button>
        </section>

        <!-- 账号与个人资料 -->
        <section
          v-if="!isGuestMode"
          class="flex flex-col overflow-hidden rounded-xl border border-border bg-card"
        >
          <Button
            type="button"
            variant="ghost"
            class="flex h-12 w-full items-center justify-start gap-3 rounded-none px-3 text-sm font-normal"
            data-testid="mobile-me-profile"
            @click="openProfileEditor"
          >
            <UserPen class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span class="min-w-0 flex-1 truncate text-left">
              {{ t('shell.account.editProfile') }}
            </span>
            <ChevronRight class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          </Button>
        </section>

        <!-- 设置 -->
        <section class="flex flex-col overflow-hidden rounded-xl border border-border bg-card">
          <Button
            type="button"
            variant="ghost"
            class="flex h-12 w-full items-center justify-start gap-3 rounded-none px-3 text-sm font-normal"
            data-testid="mobile-me-settings"
            @click="openSettings"
          >
            <Settings class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span class="min-w-0 flex-1 truncate text-left">
              {{ t('shell.account.settings') }}
            </span>
            <ChevronRight class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          </Button>
        </section>

        <!-- 宿主能力区：没有服务时整段不渲染（A2） -->
        <section
          v-if="capabilities.hasSyncService || capabilities.hasUpdateService"
          class="flex flex-col overflow-hidden rounded-xl border border-border bg-card"
          data-testid="mobile-me-services"
        >
          <div
            v-if="capabilities.hasSyncService"
            class="flex items-center gap-3 px-3"
            data-testid="mobile-me-sync-row"
          >
            <RefreshCw class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <div class="min-w-0 flex-1">
              <p class="text-sm font-medium">{{ t('shell.sync.title') }}</p>
              <p class="text-xs" :class="syncRowTone" data-testid="mobile-me-sync-state">
                {{ syncSummary }}
              </p>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              class="size-8 shrink-0"
              :aria-label="t('shell.mobile.me.syncDetails')"
              :aria-expanded="syncDetailsOpen"
              data-testid="mobile-me-sync-details"
              @click="toggleSyncDetails"
            >
              <Info class="size-4" aria-hidden="true" />
            </Button>
          </div>
          <Button
            v-if="capabilities.hasUpdateService"
            type="button"
            variant="ghost"
            class="flex h-12 w-full items-center justify-start gap-3 rounded-none px-3 text-sm font-normal"
            :class="capabilities.hasSyncService ? 'border-t border-border' : ''"
            data-testid="mobile-me-update-row"
            @click="openUpdateSettings"
          >
            <Download class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span class="min-w-0 flex-1 truncate text-left">
              {{ updateSummary ?? t('shell.update.openSettings') }}
            </span>
            <DesktopUpdateShellIndicator
              data-testid="mobile-me-update-indicator"
              @open-updates="openUpdateSettings"
            />
            <ChevronRight class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          </Button>
        </section>

        <!-- 退出登录：独立放末尾 -->
        <section
          v-if="!isGuestMode"
          class="flex flex-col overflow-hidden rounded-xl border border-border bg-card"
        >
          <Button
            type="button"
            variant="ghost"
            class="flex h-12 w-full items-center justify-start gap-3 rounded-none px-3 text-sm font-normal text-destructive hover:text-destructive"
            :disabled="signingOut"
            data-testid="mobile-me-sign-out"
            @click="handleSignOut"
          >
            <LogOut class="size-4 shrink-0" aria-hidden="true" />
            <span class="min-w-0 flex-1 truncate text-left">{{ t('shell.account.logout') }}</span>
          </Button>
        </section>

        <p
          v-if="lastSignOutError"
          class="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive"
          role="alert"
          data-testid="mobile-me-sign-out-error"
        >
          {{ lastSignOutError }}
        </p>

        <!-- 同步详情：真实状态与可执行动作来自既有 SyncStatusIndicator 展示 -->
        <Dialog
          :open="syncDetailsOpen"
          @update:open="
            (open: boolean) => {
              syncDetailsOpen = open;
            }
          "
        >
          <ProductDialogShell
            :open="syncDetailsOpen"
            test-id="mobile-me-sync-dialog"
            recipe="inspect"
            :close-label="t('common.close')"
            @request-close="
              () => {
                syncDetailsOpen = false;
              }
            "
          >
            <template #title>{{ t('shell.sync.title') }}</template>
            <div class="flex flex-col items-start gap-3" data-testid="mobile-me-sync-dialog-body">
              <SyncStatusIndicator
                :cloud-account-bound="true"
                data-testid="mobile-me-sync-dialog-indicator"
              />
              <p class="text-xs text-muted-foreground">
                {{ t('shell.mobile.me.syncDetailsHint') }}
              </p>
            </div>
          </ProductDialogShell>
        </Dialog>

        <!-- 设置：既有 UserSettingsView 占满可用区，关闭回「我」 -->
        <Dialog :open="settingsOpen" @update:open="(open: boolean) => !open && closeSettings()">
          <ProductDialogShell
            :open="settingsOpen"
            test-id="mobile-me-settings-dialog"
            recipe="workspace"
            size="lg"
            headerless
            :content-class="'h-dvh max-h-dvh w-screen max-w-none rounded-none sm:h-dvh sm:max-w-none sm:rounded-none'"
            body-class="overflow-hidden p-0"
            :close-label="t('common.close')"
            @request-close="closeSettings"
          >
            <template #title>{{ t('setting.title') }}</template>
            <!-- 全屏设置对话框在 portal 里渲染，不在 MobileShell 内容区的安全区内：
                 顶部/底部自己补系统 safe-area，标题与内容不顶到状态栏（Issue #1985）。 -->
            <div class="h-full min-h-0 bg-background pt-safe pb-safe">
              <UserSettingsView :key="settingsSession" @close="closeSettings" />
            </div>
          </ProductDialogShell>
        </Dialog>

        <AccountProfileEditorDialog v-model:open="profileEditorOpen" />
      </div>
    </div>
  </div>
</template>
