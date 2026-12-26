<script setup lang="ts">
/**
 * MobileNotificationBanner (#1690 E3-b) — 顶部安全区下方的应用内浮动提醒卡片。
 *
 * - 只展示由 MobileNotificationPort 下发的脱敏投影（single / summary / permission-denied）；
 * - 位于 MobileShell 顶部安全区 padding 内的 relative 容器中，不重复声明 env(safe-area-inset-top)；
 * - 点击 single / summary 卡片打开通知收件箱（/notifications）且不标记已读；
 * - 首次拒权卡片提供「去设置」入口，关闭按钮仅收起卡片。
 */
import { computed, inject, onBeforeUnmount, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRouter } from 'vue-router';
import { Bell, BellOff, X } from '@lucide/vue';
import { Button } from '@memoflow/ui-vue-shadcn';
import { getI18nGlobal } from '../../plugins/i18n';
import {
  MOBILE_NOTIFICATION_PORT_KEY,
  type MobileNotificationBannerItem,
} from '../../di/mobile-notification';

const FALLBACK_LABELS: Record<string, string> = {
  'shell.mobile.notifications.summaryTitle': '收到 {count} 条新通知',
  'shell.mobile.notifications.summaryBody': '点击查看通知收件箱',
  'shell.mobile.notifications.deniedNotice': '系统通知未开启，之后将通过应用内提醒通知你',
  'shell.mobile.notifications.openSettings': '去设置',
  'shell.mobile.notifications.dismiss': '关闭提醒',
};

function tryUseI18n(): { t: (key: string, params?: Record<string, unknown>) => string } | null {
  try {
    return useI18n();
  } catch {
    return null;
  }
}

function tryUseRouter(): ReturnType<typeof useRouter> | null {
  try {
    return useRouter();
  } catch {
    return null;
  }
}

const i18n = tryUseI18n();
const router = tryUseRouter();
const port = inject(MOBILE_NOTIFICATION_PORT_KEY, null);

const t = (key: string, params?: Record<string, unknown>): string => {
  if (i18n) return params ? i18n.t(key, params) : i18n.t(key);
  try {
    const global = getI18nGlobal();
    if (global.te(key)) return params ? global.t(key, params) : global.t(key);
  } catch {
    // Isolated unit mount without global i18n.
  }
  const template = FALLBACK_LABELS[key] ?? key;
  if (!params) return template;
  return template.replace(/\{(\w+)\}/gu, (_match, name: string) =>
    params[name] !== undefined ? String(params[name]) : '',
  );
};

const current = ref<MobileNotificationBannerItem | null>(port?.getBanner().current ?? null);
const unsubscribe = port?.subscribeBanner((state) => {
  current.value = state.current;
});

onBeforeUnmount(() => {
  unsubscribe?.();
});

const isDeniedPrompt = computed(() => current.value?.kind === 'permission-denied');
const bannerTitle = computed(() => {
  const item = current.value;
  if (!item) return '';
  if (item.kind === 'single') return item.title;
  if (item.kind === 'summary') {
    return t('shell.mobile.notifications.summaryTitle', { count: item.count });
  }
  return t('shell.mobile.notifications.deniedNotice');
});
const bannerBody = computed(() => {
  const item = current.value;
  if (!item) return '';
  if (item.kind === 'single') return item.body;
  if (item.kind === 'summary') return t('shell.mobile.notifications.summaryBody');
  return '';
});

function handleDismiss(): void {
  const item = current.value;
  if (!item || !port) return;
  port.dismissBanner(item.key);
}

function handleCardClick(): void {
  const item = current.value;
  if (!item || !port || item.kind === 'permission-denied') return;
  port.onBannerClick(item);
  if (router) {
    void router.push('/notifications').catch(() => undefined);
  }
}

function handleOpenSettings(): void {
  const item = current.value;
  if (!item || !port || item.kind !== 'permission-denied') return;
  port.onBannerClick(item);
}
</script>

<template>
  <Transition name="mobile-banner">
    <div
      v-if="current"
      class="pointer-events-none absolute inset-x-3 top-2 z-40 flex justify-center"
      data-testid="mobile-notification-banner"
      :data-banner-kind="current.kind"
      role="status"
      aria-live="polite"
    >
      <div
        class="pointer-events-auto flex w-full max-w-md items-start gap-2.5 rounded-xl border border-border bg-card/95 p-3 text-card-foreground shadow-lg backdrop-blur"
      >
        <div
          v-if="isDeniedPrompt"
          class="flex min-w-0 flex-1 items-start gap-2.5"
          data-testid="mobile-notification-banner-card"
        >
          <div
            class="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full bg-accent text-primary"
            aria-hidden="true"
          >
            <BellOff class="size-4" />
          </div>

          <div class="min-w-0 flex-1">
            <p
              class="text-sm font-medium leading-snug"
              data-testid="mobile-notification-banner-title"
            >
              {{ bannerTitle }}
            </p>
            <Button
              type="button"
              size="sm"
              class="mt-2"
              data-testid="mobile-notification-banner-settings"
              @click.stop="handleOpenSettings"
            >
              {{ t('shell.mobile.notifications.openSettings') }}
            </Button>
          </div>
        </div>

        <Button
          v-else
          type="button"
          variant="ghost"
          class="h-auto min-w-0 flex-1 items-start justify-start gap-2.5 whitespace-normal rounded-lg p-0 text-left font-normal hover:bg-transparent active:scale-100 active:bg-accent/50"
          data-testid="mobile-notification-banner-card"
          @click="handleCardClick"
        >
          <div
            class="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full bg-accent text-primary"
            aria-hidden="true"
          >
            <Bell class="size-4" />
          </div>

          <div class="min-w-0 flex-1">
            <p
              class="truncate text-sm font-medium leading-snug"
              data-testid="mobile-notification-banner-title"
            >
              {{ bannerTitle }}
            </p>
            <p
              v-if="bannerBody"
              class="mt-0.5 line-clamp-2 text-xs leading-relaxed text-muted-foreground"
              data-testid="mobile-notification-banner-body"
            >
              {{ bannerBody }}
            </p>
          </div>
        </Button>

        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          class="shrink-0 text-muted-foreground hover:text-foreground"
          :aria-label="t('shell.mobile.notifications.dismiss')"
          data-testid="mobile-notification-banner-close"
          @click.stop="handleDismiss"
        >
          <X class="size-4" aria-hidden="true" />
        </Button>
      </div>
    </div>
  </Transition>
</template>

<style scoped>
.mobile-banner-enter-active,
.mobile-banner-leave-active {
  transition:
    opacity 160ms ease,
    transform 160ms ease;
}

.mobile-banner-enter-from,
.mobile-banner-leave-to {
  opacity: 0;
  transform: translateY(-8px);
}

@media (prefers-reduced-motion: reduce) {
  .mobile-banner-enter-active,
  .mobile-banner-leave-active {
    transition: none;
  }
}
</style>
