<script setup lang="ts">
/**
 * WindowHeader (UI 重构 V2 壳)
 *
 * 桌面式壳的顶栏：左侧为可扩展模块胶囊，右侧为全局操作、面板开关和窗控。
 *
 * 顶栏胶囊是全局模块启动器和摘要预览；BusinessPanel Tab 只表达当前业务上下文。
 * 桌面窗控复用既有 useDesktopWindowControls（apps/desktop 已落地 IPC）。
 * 交互逻辑不接业务数据，只 emit 给 AppShell。
 *
 * 契约：复合入口主按钮/预览按钮分别是 `capsule-nav-*` / `capsule-preview-*`；
 * Settings 模式复用窗控，替换工作区导航内容。
 */
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { Copy, Minus, PanelRight, PanelRightClose, Square, X } from '@lucide/vue';
import type { Component } from 'vue';
import ModuleCapsule from './ModuleCapsule.vue';

interface WindowControlsState {
  isMaximized: boolean;
  isMinimizable: boolean;
  isMaximizable: boolean;
  isClosable: boolean;
}

export interface WindowHeaderCapsule {
  id: string;
  label: string;
  route: string;
  icon: Component;
  placement?: 'primary' | 'utility';
  previewSize?: 'compact' | 'default' | 'wide';
  /** 未读/待办计数（如 notification unread）；null 表示不显示 badge（Phase 5 / UI-008）。 */
  badge?: number | null;
  /** 当前路由即该入口（宿主提供的插件页）；内置模块入口保持未设置。 */
  active?: boolean;
  /** 是否渲染摘要预览按钮；宿主提供的插件页只保留主入口。 */
  preview?: boolean;
  /** 壳内语义：入口打开独立业务 surface，而不是创建模块 Tab。 */
  external?: boolean;
}

const props = defineProps<{
  /** workspace = 业务壳顶栏；settings = 独立设置场景（隐藏工作区入口）。 */
  mode?: 'workspace' | 'settings';
  /** 侧栏是否已折叠（控制折叠按钮图标）。 */
  sidebarCollapsed?: boolean;
  /** 右侧面板是否打开（独立于业务 Tab 和左侧栏）。 */
  rightPanelOpen: boolean;
  /** 是否桌面环境（渲染窗控 + 拖拽区）。 */
  isDesktop?: boolean;
  /** macOS：原生交通灯占左上角——左侧按 --window-controls-inset 留位（默认 80px），不渲染自绘窗控。 */
  isMac?: boolean;
  /** 桌面窗控状态（isDesktop 时由 AppShell 透传）。 */
  windowControls?: WindowControlsState;
  /** 全局模块启动器；主按钮跳转，预览按钮打开摘要浮层。 */
  capsules?: WindowHeaderCapsule[];
}>();

const emit = defineEmits<{
  (e: 'toggle-sidebar'): void;
  (e: 'toggle-right-panel'): void;
  (e: 'go-back'): void;
  (e: 'go-forward'): void;
  (e: 'open-module', payload: { id: string; route: string }): void;
  (e: 'window-minimize'): void;
  (e: 'window-toggle-maximize'): void;
  (e: 'window-close'): void;
}>();

const { t } = useI18n();

const primaryCapsules = computed(() =>
  (props.capsules ?? []).filter((entry) => entry.placement !== 'utility'),
);
const utilityCapsules = computed(() =>
  (props.capsules ?? []).filter((entry) => entry.placement === 'utility'),
);
</script>

<template>
  <header
    class="window-header flex h-11 shrink-0 items-center justify-between gap-1.5 border-b border-[hsl(var(--border-subtle))] bg-[hsl(var(--surface)/0.94)] px-2 text-xs shadow-[0_1px_0_hsl(var(--border)/0.05)] backdrop-blur-sm"
    :class="[
      isDesktop ? 'window-header--drag' : '',
      isMac ? 'pl-[var(--window-controls-inset)]' : '',
    ]"
    data-testid="window-header"
    :data-header-mode="props.mode ?? 'workspace'"
  >
    <div
      v-if="props.mode !== 'settings'"
      class="window-header__drag-surface flex min-w-0 flex-1 items-center justify-start gap-1.5 overflow-hidden"
      data-testid="window-header-drag-surface"
    >
      <nav
        v-if="primaryCapsules.length"
        class="no-drag flex min-w-0 items-center gap-1 overflow-x-auto py-1"
        :aria-label="t('shell.moduleNav')"
        data-testid="shell-primary-capsules"
      >
        <ModuleCapsule
          v-for="entry in primaryCapsules"
          :key="entry.id"
          :id="entry.id"
          :label="entry.label"
          :route="entry.route"
          :icon="entry.icon"
          :badge="entry.badge"
          :preview-size="entry.previewSize"
          :active="entry.active"
          :preview="entry.preview"
          @open="emit('open-module', $event)"
          v-slot="{ closePreview }"
        >
          <slot :name="`capsule-preview-${entry.id}`" :close-preview="closePreview" />
        </ModuleCapsule>
      </nav>
    </div>
    <div
      v-else
      class="window-header__drag-surface flex min-w-0 flex-1 items-center justify-center"
      data-testid="settings-window-header-title"
    >
      <span
        class="truncate rounded-md border border-[hsl(var(--border-subtle))] bg-[hsl(var(--surface-raised)/0.72)] px-2 py-1 text-[12px] font-medium text-foreground"
        >{{ t('setting.title') }}</span
      >
    </div>

    <!-- 右：轻量状态动作、日程/通知入口、面板与桌面窗控。 -->
    <div class="flex shrink-0 items-center gap-1">
      <nav
        v-if="props.mode !== 'settings' && utilityCapsules.length"
        class="no-drag flex items-center gap-0.5"
        :aria-label="t('shell.moduleNav')"
        data-testid="shell-utility-capsules"
      >
        <ModuleCapsule
          v-for="entry in utilityCapsules"
          :key="entry.id"
          :id="entry.id"
          :label="entry.label"
          :route="entry.route"
          :icon="entry.icon"
          :badge="entry.badge"
          :preview-size="entry.previewSize"
          @open="emit('open-module', $event)"
          v-slot="{ closePreview }"
        >
          <slot :name="`capsule-preview-${entry.id}`" :close-preview="closePreview" />
        </ModuleCapsule>
      </nav>
      <span
        v-if="props.mode !== 'settings' && utilityCapsules.length"
        class="mx-1 h-4 w-px shrink-0 bg-border"
        aria-hidden="true"
        data-testid="shell-utility-divider"
      />
      <div
        v-if="$slots['status-actions']"
        class="no-drag flex items-center gap-0.5"
        data-testid="shell-status-actions"
      >
        <slot name="status-actions" />
      </div>
      <span
        v-if="$slots['status-actions']"
        class="mx-1 h-4 w-px shrink-0 bg-border"
        aria-hidden="true"
        data-testid="shell-account-divider"
      />
      <button
        v-if="props.mode !== 'settings'"
        type="button"
        class="relative flex h-8 w-8 items-center justify-center rounded-md text-[hsl(var(--foreground-subtle))] transition-colors hover:bg-[hsl(var(--hover))] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
        data-testid="shell-right-panel-toggle"
        :title="rightPanelOpen ? t('shell.hideSidePanel') : t('shell.showSidePanel')"
        :aria-label="rightPanelOpen ? t('shell.hideSidePanel') : t('shell.showSidePanel')"
        :aria-pressed="rightPanelOpen"
        @click="emit('toggle-right-panel')"
      >
        <PanelRightClose v-if="rightPanelOpen" class="h-4 w-4" />
        <PanelRight v-else class="h-4 w-4" />
      </button>

      <div v-if="isDesktop && !isMac" class="flex items-center gap-1">
        <button
          type="button"
          class="flex h-8 w-8 items-center justify-center rounded-md text-[hsl(var(--foreground-subtle))] transition-colors hover:bg-[hsl(var(--hover))] hover:text-foreground disabled:opacity-35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
          :disabled="windowControls && !windowControls.isMinimizable"
          :title="t('shell.window.minimize')"
          :aria-label="t('shell.window.minimize')"
          @click="emit('window-minimize')"
        >
          <Minus class="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          class="flex h-8 w-8 items-center justify-center rounded-md text-[hsl(var(--foreground-subtle))] transition-colors hover:bg-[hsl(var(--hover))] hover:text-foreground disabled:opacity-35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
          :disabled="windowControls && !windowControls.isMaximizable"
          :title="t('shell.window.maximize')"
          :aria-label="t('shell.window.maximize')"
          @click="emit('window-toggle-maximize')"
        >
          <Copy v-if="windowControls?.isMaximized" class="h-3 w-3" />
          <Square v-else class="h-3 w-3" />
        </button>
        <button
          type="button"
          class="flex h-8 w-8 items-center justify-center rounded-md text-[hsl(var(--foreground-subtle))] transition-colors hover:bg-destructive/85 hover:text-destructive-foreground disabled:opacity-35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
          :disabled="windowControls && !windowControls.isClosable"
          :title="t('shell.window.close')"
          :aria-label="t('shell.window.close')"
          @click="emit('window-close')"
        >
          <X class="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  </header>
</template>

<style scoped>
.window-header {
  container-type: inline-size;
  container-name: window-header;
}

.window-header--drag {
  -webkit-app-region: drag;
  user-select: none;
}

/*
 * Keep the header itself draggable and opt only real interaction surfaces out.
 * Marking a flex-1 wrapper as no-drag effectively erases the entire titlebar
 * drag target, especially in the centered capsule region.
 */
.window-header--drag button,
.window-header--drag a,
.window-header--drag input,
.window-header--drag select,
.window-header--drag textarea,
.window-header--drag [role='button'],
.no-drag {
  -webkit-app-region: no-drag;
}
</style>
