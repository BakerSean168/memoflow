<script setup lang="ts">
import { computed, inject, nextTick, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { ArrowLeftRight, Check, Cloud, LockKeyhole, LogOut, UserPen, UserPlus } from '@lucide/vue';
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
  DropdownMenuTrigger,
} from '@memoflow/ui-vue-shadcn';
import type { ProfileSummary, ProfileCloudState } from '@memoflow/desktop-contracts';
import { useAccountAvatar, useAccountStore } from '@memoflow/account-ui';
import { PROFILE_EDITOR_INTENT_KEY } from '../../di/keys';
const props = defineProps<{
  profiles?: ProfileSummary[];
  activeProfileId?: string;
  cloudState?: ProfileCloudState;
  userName?: string;
  accountEmail?: string | null;
  identityKind?: 'local' | 'registered-local' | 'cloud';
  cloudConnected?: boolean;
  isDesktop?: boolean;
}>();
const emit = defineEmits<{
  (e: 'open-cloud-connection'): void;
  (e: 'logout'): void;
  (e: 'add-account'): void;
  (e: 'switch-profile', id: string): void;
  (e: 'refresh-profiles'): void;
}>();
const { t } = useI18n();
const accountMenuTrigger = ref<InstanceType<typeof Button> | null>(null);
// In a nested dropdown Reka can defer focus restoration until after the
// submenu has unmounted. Own the return-to-trigger on the root close event.
async function restoreAccountMenuFocus(event: Event): Promise<void> {
  if (!accountMenuTrigger.value?.$el?.isConnected) return;
  event.preventDefault();
  await nextTick();
  accountMenuTrigger.value?.$el?.focus({ preventScroll: true });
}

const orderedProfiles = computed(() =>
  [...(props.profiles ?? [])].sort(
    (a, b) =>
      Number(b.profileId === props.activeProfileId) -
        Number(a.profileId === props.activeProfileId) || b.lastActiveAt - a.lastActiveAt,
  ),
);
const displayName = () => props.userName || t('shell.guest');
// Local avatar for the current account; the legacy profile URL is only the
// one-time compatibility fallback (Issue #858).
const accountStore = useAccountStore();
const { avatarUrl: accountAvatarUrl } = useAccountAvatar(
  () => accountStore.currentAccount?.profile?.avatarUrl ?? null,
);

function profileLabel(profile: ProfileSummary): string {
  return [
    profile.displayName,
    profile.identifierHint || profile.profileId,
    t(
      profile.profileKind === 'local'
        ? 'auth.profileAccess.local'
        : 'auth.profileAccess.registered',
    ),
    profile.hasCredential ? t('auth.profileAccess.unlock') : '',
    profile.profileId === props.activeProfileId ? t('shell.account.currentProfile') : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

const identityLabel = () => {
  if (props.identityKind === 'cloud') return t('shell.account.signedIn');
  if (props.identityKind === 'registered-local') return t('shell.account.localProfile');
  return t('shell.account.localIdentity');
};

/**
 * 卡面头像状态点：只投影已有的 identityKind/cloudState，不新增状态来源。
 * 色调沿用同步指示器的约定（离线弱化、需重新授权用 destructive、进行中用琥珀）。
 */
const cloudStatusTone = computed<string | null>(() => {
  if (props.identityKind !== 'cloud') return null;
  switch (props.cloudState) {
    case 'ONLINE':
      return 'bg-success';
    case 'CHECKING':
      return 'bg-warning';
    case 'OFFLINE':
      return 'bg-[hsl(var(--foreground-subtle))]';
    case 'REAUTH_REQUIRED':
      return 'bg-destructive';
    default:
      return null;
  }
});

/**
 * 「编辑个人资料」只发出意图（#856）；对话框本体由 #857 实现，读取同一个
 * intent 的 `open`。宿主未接线时（独立挂载的组件测试）点击是安全的空操作。
 */
const profileEditorIntent = inject(PROFILE_EDITOR_INTENT_KEY, null);
function requestEditProfile(): void {
  profileEditorIntent?.request();
}
</script>
<template>
  <!-- Modal menus run Reka's hideOthers, which stamps aria-hidden="true" onto the
       shell's non-aria-live branches. The business pane keys its visibility off that
       attribute, so a modal menu blanks the panel (fix/account-menu-blackout). -->
  <DropdownMenu
    :modal="false"
    @update:open="
      (open) => {
        if (open && isDesktop) emit('refresh-profiles');
      }
    "
  >
    <DropdownMenuTrigger as-child>
      <Button
        variant="ghost"
        size="icon"
        type="button"
        ref="accountMenuTrigger"
        data-testid="shell-account-card"
        :title="t('shell.account.menu')"
        :aria-label="t('shell.account.menu')"
        class="flex h-8 w-8 items-center justify-center rounded-md px-1.5 text-left transition-colors hover:bg-[hsl(var(--hover))] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <span
          class="flex h-6 w-6 shrink-0 items-center justify-center overflow-hidden rounded-full bg-muted text-[10px] font-medium text-muted-foreground ring-1 ring-border/60"
          data-testid="shell-account-avatar"
        >
          <img
            v-if="accountAvatarUrl"
            :src="accountAvatarUrl"
            alt=""
            class="h-full w-full object-cover"
            data-testid="shell-account-avatar-image"
          />
          <template v-else>{{ displayName().slice(0, 1).toUpperCase() }}</template>
        </span>
      </Button>
    </DropdownMenuTrigger>
    <!-- 个人卡片：#801 的菜单语义（子菜单、键盘导航、关闭后焦点归还）保留，
             外观改为卡片；卡面自身不设滚动容器，长内容靠 truncate 裁剪。 -->
    <DropdownMenuContent
      align="end"
      side="bottom"
      :side-offset="6"
      class="w-64 max-w-[calc(100vw-1rem)] rounded-xl p-1.5"
      @close-auto-focus="restoreAccountMenuFocus"
    >
      <!-- data-testid 只能落在真实元素上：Reka 的内容根是 portal/fragment。 -->
      <div data-testid="shell-account-card-panel" class="min-w-0">
        <!-- 横幅贴住卡片上缘/两侧（抵消 content 的 p-1.5），圆角由卡片 overflow-hidden 收口。 -->
        <div
          class="-mx-1.5 -mt-1.5 h-16 rounded-t-md bg-gradient-to-br from-[hsl(var(--primary)/0.22)] to-[hsl(var(--primary)/0.06)]"
          data-testid="shell-account-card-banner"
          aria-hidden="true"
        />
        <div class="px-1.5 pb-1.5" data-testid="shell-account-identity">
          <div class="relative -mt-6 mb-1.5 h-14 w-14">
            <span
              class="flex h-14 w-14 items-center justify-center overflow-hidden rounded-full bg-primary text-base font-semibold text-primary-foreground ring-2 ring-[hsl(var(--surface-overlay))]"
              data-testid="shell-account-card-avatar"
              aria-hidden="true"
            >
              <img
                v-if="accountAvatarUrl"
                :src="accountAvatarUrl"
                alt=""
                class="h-full w-full object-cover"
              />
              <template v-else>{{ displayName().slice(0, 2).toUpperCase() }}</template>
            </span>
            <span
              v-if="cloudStatusTone"
              class="absolute -bottom-0.5 -right-0.5 h-3.5 w-3.5 rounded-full ring-2 ring-[hsl(var(--surface-overlay))]"
              :class="cloudStatusTone"
              data-testid="shell-account-card-status"
              aria-hidden="true"
            />
          </div>
          <div class="min-w-0">
            <p
              class="truncate text-[15px] font-semibold leading-5"
              data-testid="shell-account-card-name"
            >
              {{ displayName() }}
            </p>
            <p
              v-if="identityKind !== 'cloud'"
              class="truncate text-[11px] leading-4 text-muted-foreground"
              data-testid="shell-account-card-kind"
            >
              {{ identityLabel() }}
            </p>
            <p
              v-if="accountEmail"
              class="truncate text-[11px] leading-4 text-muted-foreground/80"
              data-testid="shell-account-card-email"
            >
              {{ accountEmail }}
            </p>
          </div>
        </div>
        <DropdownMenuSeparator />
        <DropdownMenuItem data-testid="shell-edit-profile" @select="requestEditProfile">
          <UserPen class="h-4 w-4" aria-hidden="true" />
          {{ t('shell.account.editProfile') }}
        </DropdownMenuItem>
        <DropdownMenuSub v-if="isDesktop">
          <DropdownMenuSubTrigger data-testid="shell-switch-account" class="gap-2">
            <ArrowLeftRight class="h-4 w-4" aria-hidden="true" />
            {{ t('shell.account.switchAccount') }}
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent
            data-testid="shell-profile-switcher"
            class="w-72 max-w-[calc(100vw-1rem)]"
            :collision-padding="8"
            :avoid-collisions="true"
          >
            <div
              class="max-h-[min(60vh,24rem)] overflow-y-auto scrollbar-gutter-stable"
              data-testid="shell-profile-list"
            >
              <DropdownMenuItem
                v-for="profile in orderedProfiles"
                :key="profile.profileId"
                :data-testid="`shell-switch-profile-${profile.profileId}`"
                :aria-label="profileLabel(profile)"
                :aria-current="profile.profileId === activeProfileId ? 'true' : undefined"
                @select="
                  profile.profileId !== activeProfileId && emit('switch-profile', profile.profileId)
                "
              >
                <span
                  class="mr-2 flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded-full bg-muted text-xs"
                  aria-hidden="true"
                >
                  <img
                    v-if="profile.avatarUrl"
                    :src="profile.avatarUrl"
                    alt=""
                    class="h-full w-full object-cover"
                  />
                  <template v-else>{{ profile.displayName.slice(0, 2).toUpperCase() }}</template>
                </span>
                <span class="min-w-0 flex-1">
                  <span class="block truncate" :title="profile.displayName">{{
                    profile.displayName
                  }}</span>
                  <small class="block truncate text-muted-foreground" :title="profile.profileId">
                    {{
                      profile.profileKind === 'local'
                        ? t('auth.profileAccess.local')
                        : t('auth.profileAccess.registered')
                    }}
                    ·
                    {{
                      profile.identifierHint ||
                      profile.displayName ||
                      t('auth.profileAccess.localProfileFallback')
                    }}
                    ·
                    {{
                      profile.profileId === activeProfileId && cloudState
                        ? t('shell.account.connection.' + cloudState)
                        : t('shell.account.connection.unknown')
                    }}
                  </small>
                </span>
                <LockKeyhole
                  v-if="profile.hasCredential"
                  class="ml-1 h-3 w-3 shrink-0"
                  :aria-label="t('auth.profileAccess.unlock')"
                />
                <Check
                  v-if="profile.profileId === activeProfileId"
                  class="ml-1 h-3 w-3 shrink-0"
                  :aria-label="t('shell.account.currentProfile')"
                />
              </DropdownMenuItem>
            </div>
            <DropdownMenuSeparator />
            <DropdownMenuItem data-testid="shell-add-account" @select="emit('add-account')">
              <UserPlus class="h-4 w-4" aria-hidden="true" />
              {{ t('shell.account.menuAddAccount') }}
            </DropdownMenuItem>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          v-if="isDesktop || cloudConnected"
          data-testid="shell-logout"
          class="text-destructive focus:text-destructive"
          @click="emit('logout')"
        >
          <LogOut class="h-4 w-4" aria-hidden="true" />
          {{ t('shell.account.logout') }}
        </DropdownMenuItem>
        <DropdownMenuItem
          v-else
          data-testid="shell-open-cloud-connection"
          @click="emit('open-cloud-connection')"
        >
          <Cloud class="h-4 w-4" aria-hidden="true" />
          {{
            identityKind === 'registered-local'
              ? t('shell.account.reauthenticate')
              : t('shell.account.connectCloud')
          }}
        </DropdownMenuItem>
      </div>
    </DropdownMenuContent>
  </DropdownMenu>
</template>
