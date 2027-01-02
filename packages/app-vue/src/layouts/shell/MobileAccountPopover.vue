<script setup lang="ts">
/**
 * MobileAccountPopover — 顶部统计行最右侧的头像弹窗（2027-01 移动端改造）。
 *
 * 底部切换栏（我 / 业务）隐藏后，原「我」页的入口由这个弹窗承接：
 * - 形态参照桌面端账户菜单（ShellAccountMenu 的个人卡片）：基础信息
 *   （头像 / 昵称 / 邮箱）+「编辑资料」「设置」「退出登录」三项；
 * - 三项分别接既有流程（见 mobile-account-surface.ts，与 MobileMePage 完全相同）：
 *   编辑资料 → 既有 AccountProfileEditorDialog；设置 → 既有 UserSettingsView 全屏
 *   对话框（关闭回到打开前的页面）；退出登录 → 既有 useAccountSignOut 确认门；
 * - 点击外部 / 按返回（Escape / Android back）关闭，弹窗层级在顶部栏之上
 *   （PopoverContent 走 z-50 + Portal，和桌面账户菜单同一层级约定）；
 * - 头像复用桌面账户菜单的同一数据来源：`useAccountAvatar`（当前账号资料头像，
 *   无头像时显示显示名首字母占位）。
 */
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { LogIn, LogOut, Settings, UserPen } from '@lucide/vue';
import {
  Button,
  Dialog,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@memoflow/ui-vue-shadcn';
import { AccountProfileEditorDialog } from '@memoflow/account-ui';
import { UserSettingsView } from '@memoflow/setting-ui';
import ProductDialogShell from '../../shared/components/ProductDialogShell.vue';
import { useMobileAccountSurface } from './mobile-account-surface';

const { t } = useI18n();
const {
  displayName,
  accountEmail,
  accountAvatarUrl,
  isGuestMode,
  profileEditorOpen,
  openProfileEditor,
  settingsOpen,
  settingsSession,
  closeSettings,
  openSettingsFromOrigin,
  signingOut,
  lastSignOutError,
  handleSignOut,
  handleGuestLogin,
} = useMobileAccountSurface();

const popoverOpen = ref(false);

function closePopover(): void {
  popoverOpen.value = false;
}

function handleOpenChange(open: boolean): void {
  popoverOpen.value = open;
}

function onEditProfile(): void {
  closePopover();
  openProfileEditor();
}

function onOpenSettings(): void {
  closePopover();
  openSettingsFromOrigin({ path: '/', query: {} });
}

async function onSignOut(): Promise<void> {
  closePopover();
  await handleSignOut();
}

function onGuestLogin(): void {
  closePopover();
  handleGuestLogin();
}

const avatarInitials = computed(() => {
  const name = displayName.value.trim();
  if (!name) return '?';
  return Array.from(name).slice(0, 2).join('').toUpperCase();
});
</script>

<template>
  <Popover :open="popoverOpen" @update:open="handleOpenChange">
    <PopoverTrigger as-child>
      <Button
        variant="ghost"
        size="icon"
        type="button"
        data-testid="mobile-account-trigger"
        :title="t('shell.account.menu')"
        :aria-label="t('shell.account.menu')"
        :aria-expanded="popoverOpen"
        :aria-haspopup="'dialog'"
        class="size-7 shrink-0 rounded-full p-0 text-left transition-colors hover:bg-[hsl(var(--hover))] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
      >
        <span
          class="flex size-6 shrink-0 items-center justify-center overflow-hidden rounded-full bg-primary text-[10px] font-semibold text-primary-foreground ring-1 ring-border/60"
          data-testid="mobile-account-avatar"
          aria-hidden="true"
        >
          <img
            v-if="accountAvatarUrl"
            :src="accountAvatarUrl"
            alt=""
            class="h-full w-full object-cover"
            data-testid="mobile-account-avatar-image"
          />
          <template v-else>{{ avatarInitials }}</template>
        </span>
      </Button>
    </PopoverTrigger>
    <PopoverContent
      align="end"
      :side-offset="8"
      :collision-padding="8"
      class="z-50 w-64 max-w-[calc(100vw-1rem)] rounded-xl border-[hsl(var(--border-subtle))] bg-[hsl(var(--surface-overlay))] p-1.5 shadow-[0_18px_48px_-22px_rgba(0,0,0,0.52),0_4px_14px_-10px_rgba(0,0,0,0.45)]"
      data-testid="mobile-account-popover"
    >
      <div data-testid="mobile-account-card" class="flex min-w-0 flex-col">
        <div
          class="flex min-w-0 items-center gap-2.5 px-1.5 py-1.5"
          data-testid="mobile-account-identity"
        >
          <span
            class="flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-full bg-primary text-sm font-semibold text-primary-foreground"
            data-testid="mobile-account-card-avatar"
            aria-hidden="true"
          >
            <img
              v-if="accountAvatarUrl"
              :src="accountAvatarUrl"
              alt=""
              class="h-full w-full object-cover"
            />
            <template v-else>{{ avatarInitials }}</template>
          </span>
          <div class="min-w-0 flex-1">
            <p
              class="truncate text-[14px] font-semibold leading-5 text-foreground"
              data-testid="mobile-account-name"
            >
              {{ displayName }}
            </p>
            <p
              v-if="accountEmail"
              class="truncate text-[11px] leading-4 text-muted-foreground"
              data-testid="mobile-account-email"
            >
              {{ accountEmail }}
            </p>
            <p
              v-else-if="isGuestMode"
              class="truncate text-[11px] leading-4 text-muted-foreground"
              data-testid="mobile-account-guest-note"
            >
              {{ t('auth.guest.dataOnly') }}
            </p>
          </div>
        </div>
        <div class="my-1 h-px bg-border" role="separator" aria-hidden="true" />
        <template v-if="!isGuestMode">
          <Button
            type="button"
            variant="ghost"
            class="h-9 w-full justify-start gap-2 px-2 text-[13px] font-normal"
            data-testid="mobile-account-edit-profile"
            @click="onEditProfile"
          >
            <UserPen class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span class="min-w-0 flex-1 truncate text-left">
              {{ t('shell.account.editProfile') }}
            </span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            class="h-9 w-full justify-start gap-2 px-2 text-[13px] font-normal"
            data-testid="mobile-account-settings"
            @click="onOpenSettings"
          >
            <Settings class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span class="min-w-0 flex-1 truncate text-left">
              {{ t('shell.account.settings') }}
            </span>
          </Button>
          <div class="my-1 h-px bg-border" role="separator" aria-hidden="true" />
          <Button
            type="button"
            variant="ghost"
            class="h-9 w-full justify-start gap-2 px-2 text-[13px] font-normal text-destructive hover:text-destructive"
            :disabled="signingOut"
            data-testid="mobile-account-sign-out"
            @click="onSignOut"
          >
            <LogOut class="size-4 shrink-0" aria-hidden="true" />
            <span class="min-w-0 flex-1 truncate text-left">{{ t('shell.account.logout') }}</span>
          </Button>
        </template>
        <template v-else>
          <Button
            type="button"
            variant="ghost"
            class="h-9 w-full justify-start gap-2 px-2 text-[13px] font-normal"
            data-testid="mobile-account-guest-login"
            @click="onGuestLogin"
          >
            <LogIn class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span class="min-w-0 flex-1 truncate text-left">{{ t('auth.guest.signIn') }}</span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            class="h-9 w-full justify-start gap-2 px-2 text-[13px] font-normal"
            data-testid="mobile-account-settings"
            @click="onOpenSettings"
          >
            <Settings class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span class="min-w-0 flex-1 truncate text-left">
              {{ t('shell.account.settings') }}
            </span>
          </Button>
        </template>
      </div>
    </PopoverContent>
  </Popover>

  <p
    v-if="lastSignOutError"
    class="sr-only"
    role="alert"
    data-testid="mobile-account-sign-out-error"
  >
    {{ lastSignOutError }}
  </p>

  <!-- 编辑资料：既有 AccountProfileEditorDialog（与「我」页同一 intent） -->
  <AccountProfileEditorDialog v-model:open="profileEditorOpen" />

  <!-- 设置：既有 UserSettingsView 全屏可用区（与「我」页同一流程），关闭回来源页 -->
  <Dialog :open="settingsOpen" @update:open="(open: boolean) => !open && closeSettings()">
    <ProductDialogShell
      :open="settingsOpen"
      test-id="mobile-account-settings-dialog"
      recipe="workspace"
      size="lg"
      headerless
      :content-class="'h-dvh max-h-dvh w-screen max-w-none rounded-none sm:h-dvh sm:max-w-none sm:rounded-none'"
      body-class="overflow-hidden p-0"
      :close-label="t('common.close')"
      @request-close="closeSettings"
    >
      <template #title>{{ t('setting.title') }}</template>
      <div class="h-full min-h-0 bg-background pt-safe pb-safe">
        <UserSettingsView :key="settingsSession" @close="closeSettings" />
      </div>
    </ProductDialogShell>
  </Dialog>
</template>
