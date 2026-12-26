<script setup lang="ts">
/**
 * MobileSettingsPage（Issue #1685 切片 4）— 窄屏设置/账户深链落到既有设置视图。
 *
 * 桌面壳的 `/settings`、`/account` 是「壳层设置弹窗」的深链：AppShell 保持工作区
 * 常驻并从路由打开弹窗。窄屏没有桌面壳，`/settings` 深链由 `MobileShell` 挂
 * 这个页面，复用既有 `UserSettingsView`（`?tab=` 仍由它解析），占满可用区；
 * 关闭时回站内来源（`returnTo`），无来源回「我」——保留深链与鉴权，不盲退外站。
 *
 * E3-b（#1690）：宿主注入 `MOBILE_NOTIFICATION_PORT_KEY` 时在顶部展示「系统通知」
 * 五态行（prompt / granted / denied / blocked / unavailable）。
 */
import { computed, inject, onBeforeUnmount, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import { Bell, BellOff } from '@lucide/vue';
import { UserSettingsView } from '@memoflow/setting-ui';
import {
  MOBILE_NOTIFICATION_PORT_KEY,
  type MobileNotificationPermissionView,
} from '../../di/mobile-notification';
import { resolveMobileSettingsReturn } from './mobile-me-page';

const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const mobileNotification = inject(MOBILE_NOTIFICATION_PORT_KEY, null);

const permission = ref<MobileNotificationPermissionView | null>(
  mobileNotification?.getPermission() ?? null,
);
const requesting = ref(false);
const unsubscribePermission = mobileNotification?.subscribePermission((view) => {
  permission.value = view;
});

onMounted(() => {
  if (!mobileNotification) return;
  void mobileNotification.checkPermission().then((view) => {
    permission.value = view;
  });
});

onBeforeUnmount(() => {
  unsubscribePermission?.();
});

const permissionState = computed(() => permission.value?.state ?? 'unavailable');
const isSystemNotificationActive = computed(() => permissionState.value === 'granted');
const statusText = computed(() => {
  switch (permissionState.value) {
    case 'granted':
      return t('setting.notifications.mobileSystem.enabledStatus');
    case 'denied':
      return t('setting.notifications.mobileSystem.deniedStatus');
    case 'blocked':
      return t('setting.notifications.mobileSystem.blockedStatus');
    case 'unavailable':
      return t('setting.notifications.mobileSystem.unavailableStatus');
    default:
      return '';
  }
});

async function enableSystemNotification(): Promise<void> {
  if (!mobileNotification || requesting.value) return;
  requesting.value = true;
  try {
    permission.value = await mobileNotification.requestPermission();
  } finally {
    requesting.value = false;
  }
}

async function openSystemNotificationSettings(): Promise<void> {
  if (!mobileNotification) return;
  await mobileNotification.openSettings();
}

/** `/settings?tab=updates` 的 tab 契约与桌面弹窗一致。 */
const initialTab = Array.isArray(route.query.tab)
  ? (route.query.tab[0] ?? undefined)
  : (route.query.tab ?? undefined);

function closeSettings(): void {
  const target = resolveMobileSettingsReturn(route.query);
  void router.replace(target).catch(() => {});
}
</script>

<template>
  <div
    class="flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
    data-testid="mobile-settings-page"
  >
    <section
      v-if="mobileNotification"
      class="shrink-0 border-b border-border bg-card px-4 py-3"
      data-testid="mobile-system-notification-row"
      :data-notification-state="permissionState"
    >
      <div class="flex items-center justify-between gap-3">
        <div class="flex min-w-0 items-center gap-2.5">
          <Bell
            v-if="isSystemNotificationActive"
            class="size-4 shrink-0 text-primary"
            aria-hidden="true"
          />
          <BellOff v-else class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <div class="min-w-0">
            <p class="truncate text-sm font-medium text-foreground">
              {{ t('setting.notifications.mobileSystem.title') }}
            </p>
            <p
              v-if="statusText"
              class="truncate text-xs text-muted-foreground"
              data-testid="mobile-system-notification-status"
            >
              {{ statusText }}
            </p>
          </div>
        </div>

        <button
          v-if="permissionState === 'prompt'"
          type="button"
          class="inline-flex h-8 shrink-0 items-center rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-60"
          :disabled="requesting"
          data-testid="mobile-system-notification-enable"
          @click="enableSystemNotification"
        >
          {{ t('setting.notifications.mobileSystem.enableAction') }}
        </button>
        <button
          v-else-if="permissionState === 'denied'"
          type="button"
          class="inline-flex h-8 shrink-0 items-center rounded-md border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-accent"
          data-testid="mobile-system-notification-settings"
          @click="openSystemNotificationSettings"
        >
          {{ t('setting.notifications.mobileSystem.deniedAction') }}
        </button>
        <button
          v-else-if="permissionState === 'blocked'"
          type="button"
          class="inline-flex h-8 shrink-0 items-center rounded-md border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-accent"
          data-testid="mobile-system-notification-settings"
          @click="openSystemNotificationSettings"
        >
          {{ t('setting.notifications.mobileSystem.blockedAction') }}
        </button>
      </div>
    </section>

    <div class="min-h-0 flex-1" :aria-label="t('setting.title')">
      <UserSettingsView :initial-tab="initialTab" @close="closeSettings" />
    </div>
  </div>
</template>
