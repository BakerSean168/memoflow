/**
 * AppShell settings surface（#1677 AppShell-5 shell-settings-surface）
 *
 * 从 AppShell 抽出的 Settings 面协调逻辑：
 * - Settings 单弹窗状态（开关 / 当前分区 tab / 每次打开递增的 session，保证弹窗
 *   挂载全新设置视图）；
 * - 壳内入口（齿轮、更新指示器、快捷键命令）：不跳 URL，先关 overlay 侧栏再写
 *   弹窗状态，关闭后回到原工作区现场（Tabs、草稿、聊天流均保持）；
 * - `/settings` 深链（含 `?tab=`、`/account`）：路由驱动打开同一弹窗并保留 URL
 *   以便刷新/深链还原；关闭时经 `returnFromSettingsScene` 换回原视图；
 * - 更新指示器入口固定落到 `updates` 分区。
 *
 * 纯结构拆分：不新增弹窗/抽屉/页面流转与文案，不新增 `provide`；空态/错误态与
 * 视觉呈现仍在 `ShellWorkspace` 与 `UserSettingsView`。`openSettings` 仍经调用方
 * 注入 `useShellNavigation` 承接快捷键入口时序。
 */
import { ref, watch, type Ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import type { useAppShellStore } from './useAppShellStore';
import { isStandaloneSettingsPath } from './shell-scene';
import { returnFromSettingsScene } from './useShellRouterSync';

export interface UseShellSettingsSurfaceOptions {
  /** `useAppShellStore()` 实例（设置 origin 的保存与恢复）。 */
  store: ReturnType<typeof useAppShellStore>;
  /** 关闭 AI overlay 侧栏（AppShell 既有 `closeOverlaySidebar`）。 */
  closeOverlaySidebar: () => void;
}

export interface ShellSettingsSurface {
  /** Settings 单弹窗开关。 */
  settingsDialogOpen: Ref<boolean>;
  /** 弹窗当前分区（`?tab=` 契约），未指定时由设置视图回退默认分区。 */
  settingsDialogTab: Ref<string | undefined>;
  /** 每次打开递增，作为设置视图 key 强制挂载全新实例。 */
  settingsDialogSession: Ref<number>;
  /** 壳内入口打开设置弹窗；缺省 `/settings`，带 `?tab=` 时落到对应分区。 */
  openSettings: (path?: string) => void;
  /** 更新指示器入口：固定打开 `updates` 分区。 */
  openUpdateSettings: () => void;
  /** 关闭弹窗；深链场景下同时把地址换回进入前的工作区视图。 */
  closeSettingsDialog: () => void;
}

export function useShellSettingsSurface(
  options: UseShellSettingsSurfaceOptions,
): ShellSettingsSurface {
  const { store, closeOverlaySidebar } = options;
  const router = useRouter();
  const route = useRoute();

  // ── Settings 单弹窗状态与入口 ──
  const settingsDialogOpen = ref(false);
  const settingsDialogTab = ref<string>();
  /** Bumped on every open so the dialog always mounts a fresh settings view. */
  const settingsDialogSession = ref(0);

  /** Read `?tab=` from an in-app settings path (`/settings?tab=updates`). */
  function parseSettingsTab(path: string): string | undefined {
    const query = path.split('?')[1]?.split('#')[0] ?? '';
    return new URLSearchParams(query).get('tab') ?? undefined;
  }

  function openSettings(path = '/settings') {
    closeOverlaySidebar();
    settingsDialogTab.value = parseSettingsTab(path);
    settingsDialogSession.value += 1;
    settingsDialogOpen.value = true;
  }

  /**
   * Route-driven entry: a settings URL never owns a full-page scene. It opens the
   * dialog on top of the workspace and keeps the URL for reload/deep-link fidelity;
   * the tab comes from the same `?tab=` contract the embedded settings view consumes.
   */
  watch(
    () => route.fullPath,
    (fullPath, previousFullPath) => {
      if (isStandaloneSettingsPath(route.path)) {
        closeOverlaySidebar();
        settingsDialogTab.value = parseSettingsTab(fullPath);
        settingsDialogSession.value += 1;
        settingsDialogOpen.value = true;
        return;
      }
      if (previousFullPath && isStandaloneSettingsPath(previousFullPath)) {
        settingsDialogOpen.value = false;
      }
    },
    { immediate: true },
  );

  /**
   * Closing the dialog is local state for in-app entries. When the address is still
   * a settings deep link, the same close also replaces it with the workspace view
   * captured on entry (active tab or Home), so no dead settings route is left behind.
   */
  function closeSettingsDialog(): void {
    if (!settingsDialogOpen.value) return;
    settingsDialogOpen.value = false;
    if (!isStandaloneSettingsPath(route.path)) return;
    void returnFromSettingsScene(router, store, route.fullPath);
  }

  function openUpdateSettings() {
    openSettings('/settings?tab=updates');
  }

  return {
    settingsDialogOpen,
    settingsDialogTab,
    settingsDialogSession,
    openSettings,
    openUpdateSettings,
    closeSettingsDialog,
  };
}
