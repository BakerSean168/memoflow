<script setup lang="ts">
/**
 * MobileSettingsPage（Issue #1685 切片 4）— 窄屏设置/账户深链落到既有设置视图。
 *
 * 桌面壳的 `/settings`、`/account` 是「壳层设置弹窗」的深链：AppShell 保持工作区
 * 常驻并从路由打开弹窗。窄屏没有桌面壳，`/settings` 深链由 `MobileShell` 挂
 * 这个页面，复用既有 `UserSettingsView`（`?tab=` 仍由它解析），占满可用区；
 * 关闭时回站内来源（`returnTo`），无来源回「我」——保留深链与鉴权，不盲退外站。
 */
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import { UserSettingsView } from '@memoflow/setting-ui';
import { resolveMobileSettingsReturn } from './mobile-me-page';

const { t } = useI18n();
const route = useRoute();
const router = useRouter();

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
    <div class="h-full min-h-0" :aria-label="t('setting.title')">
      <UserSettingsView :initial-tab="initialTab" @close="closeSettings" />
    </div>
  </div>
</template>
