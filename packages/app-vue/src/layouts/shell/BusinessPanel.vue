<script setup lang="ts">
/**
 * BusinessPanel (UI 重构 V2 壳)
 *
 * 多 Tab 业务工作区（V2 §2.3，参照桌面 IDE / Linear 的工作区 Chrome）。
 *
 * Tab strip 采用自适应密度而不是原生横向滚动：
 * - comfortable：图标 + 标题 + close；
 * - compact：压缩标题宽度；
 * - icon：非活动 Tab 退化为模块图标，活动 Tab 继续保留最小上下文。
 *
 * 内容区放 <router-view> + KeepAlive（由 AppShell 通过 slot 注入）。
 *
 * 面板两档（V2 §7）：内容区用 ResizeObserver 实测宽度并 provide
 * （usePanelWidth），同时挂 Tailwind 命名容器 `@container/panel`。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  Bell,
  Calendar,
  FileText,
  House,
  ListTodo,
  Maximize2,
  Minimize2,
  PanelRightClose,
  Puzzle,
  Repeat2,
  Target,
  X,
} from '@lucide/vue';
import {
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuItem,
  Motion,
} from '@memoflow/ui-vue-shadcn';
import type { Component } from 'vue';
import {
  isPluginTabModule,
  type BusinessTab,
  type PanelSurface,
  type ShellLayout,
  type ShellModule,
} from './useAppShellStore';
import { providePanelWidth } from './usePanelWidth';
import { resolveBusinessTabDensity, type BusinessTabDensity } from './business-tab-layout';
import { resolveTabTitle } from './useTabTitle';

const props = defineProps<{
  tabs: BusinessTab[];
  activeTabId: string | null;
  layout: ShellLayout;
  panelSurface: PanelSurface;
  /**
   * 视口强制的 focus（分栏几何不成立）：此时没有可落的分栏，
   * 面板内的专注开关改为收起面板（#965）。
   */
  focusExitCollapsesPanel?: boolean;
  businessOnly?: boolean;
}>();

const emit = defineEmits<{
  (e: 'activate-tab', id: string): void;
  (e: 'close-tab', id: string): void;
  (e: 'close-all-tabs'): void;
  (e: 'close-other-tabs', id: string): void;
  (e: 'show-home'): void;
  (e: 'toggle-focus'): void;
  (e: 'collapse-panel'): void;
}>();

const { t } = useI18n();
const contextTabId = ref<string | null>(null);
function handleTabContextMenu(event: MouseEvent): void {
  const target = event.target instanceof Element ? event.target : null;
  contextTabId.value =
    target?.closest<HTMLElement>('[data-business-tab-context-id]')?.dataset.businessTabContextId ??
    null;
}

// ── 面板宽度上下文（V2 §7 两档；面板内业务视图 usePanelWidth 消费） ──
const { width: panelContentWidth } = providePanelWidth();
const contentEl = ref<HTMLElement | null>(null);
const tabListEl = ref<HTMLElement | null>(null);
let resizeObserver: ResizeObserver | null = null;

onMounted(() => {
  if (!contentEl.value || typeof ResizeObserver === 'undefined') return;
  panelContentWidth.value = contentEl.value.clientWidth;
  resizeObserver = new ResizeObserver((entries) => {
    const entry = entries[0];
    if (entry) panelContentWidth.value = entry.contentRect.width;
  });
  resizeObserver.observe(contentEl.value);
});

onBeforeUnmount(() => {
  resizeObserver?.disconnect();
  resizeObserver = null;
});

const moduleIcons: Record<ShellModule, Component> = {
  goal: Target,
  task: ListTodo,
  routine: Repeat2,
  note: FileText,
  notification: Bell,
  schedule: Calendar,
};

const isFocused = computed(() => props.layout === 'focus');

/** 分栏几何不成立时「退出专注」无处可去，开关语义换成收起面板（#965）。 */
const collapsesPanel = computed(() => isFocused.value && props.focusExitCollapsesPanel === true);

const focusActionLabel = computed(() => {
  if (collapsesPanel.value) return t('shell.hideSidePanel');
  return isFocused.value ? t('shell.panel.exitFocus') : t('shell.panel.enterFocus');
});

const focusActionIcon = computed<Component>(() => {
  if (collapsesPanel.value) return PanelRightClose;
  return isFocused.value ? Minimize2 : Maximize2;
});

function handleFocusAction(): void {
  if (collapsesPanel.value) {
    emit('collapse-panel');
    return;
  }
  emit('toggle-focus');
}

const tabDensity = computed<BusinessTabDensity>(() =>
  resolveBusinessTabDensity(panelContentWidth.value ?? 720, props.tabs.length),
);

function isActiveTab(tab: BusinessTab): boolean {
  return props.panelSurface === 'business' && props.activeTabId === tab.id;
}

function showTabLabel(tab: BusinessTab): boolean {
  return tabDensity.value !== 'icon' || isActiveTab(tab);
}

/** Module tabs resolve their key against the live locale; object titles stay data. */
function tabTitle(tab: BusinessTab): string {
  return resolveTabTitle(tab, t);
}

function tabWidthClass(tab: BusinessTab): string {
  if (tabDensity.value === 'comfortable') {
    return 'min-w-0 flex-[1_1_7rem] max-w-[12rem]';
  }
  if (tabDensity.value === 'compact') {
    return isActiveTab(tab)
      ? 'min-w-0 flex-[1.35_1_5rem] max-w-[9rem]'
      : 'min-w-0 flex-[1_1_3.5rem] max-w-[7.5rem]';
  }
  return isActiveTab(tab)
    ? 'min-w-[4.5rem] flex-[1.6_1_4.5rem] max-w-[6.5rem]'
    : 'min-w-9 flex-[0_1_2.25rem] max-w-10';
}

function focusTab(tabId: string): void {
  void nextTick(() => {
    tabListEl.value
      ?.querySelector<HTMLButtonElement>(`[data-business-tab-id="${tabId}"]`)
      ?.focus({ preventScroll: true });
  });
}

function handleTabKeydown(event: KeyboardEvent, tabId: string): void {
  const index = props.tabs.findIndex((tab) => tab.id === tabId);
  if (index < 0 || props.tabs.length === 0) return;

  let nextIndex = index;
  if (event.key === 'ArrowRight') nextIndex = (index + 1) % props.tabs.length;
  else if (event.key === 'ArrowLeft')
    nextIndex = (index - 1 + props.tabs.length) % props.tabs.length;
  else if (event.key === 'Home') nextIndex = 0;
  else if (event.key === 'End') nextIndex = props.tabs.length - 1;
  else if (event.key === 'Delete') {
    event.preventDefault();
    const fallback = props.tabs[index + 1] ?? props.tabs[index - 1];
    emit('close-tab', tabId);
    if (fallback) focusTab(fallback.id);
    return;
  } else {
    return;
  }

  event.preventDefault();
  const nextTab = props.tabs[nextIndex];
  if (!nextTab) return;
  emit('activate-tab', nextTab.id);
  focusTab(nextTab.id);
}
</script>

<template>
  <section
    class="business-panel relative flex h-full flex-col bg-transparent"
    data-testid="business-panel"
    :data-tab-density="tabDensity"
  >
    <!-- Shell chrome / Tab strip -->
    <!-- Same Reka hideOthers blackout as the account menu: a modal menu stamps
         aria-hidden="true" onto the rest of the shell, blanking the page.
         Render the tab menu non-modal (fix/account-menu-blackout). -->
    <ContextMenu :modal="false">
      <ContextMenuTrigger as-child>
        <div
          @contextmenu.capture="handleTabContextMenu"
          class="business-panel-tab-strip flex h-9 shrink-0 items-center gap-1 px-1"
          data-testid="business-panel-tab-strip"
        >
          <button
            type="button"
            class="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-[hsl(var(--foreground-subtle))] transition-[background-color,color,box-shadow] duration-150 hover:bg-[hsl(var(--hover))] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
            :class="
              panelSurface === 'home'
                ? 'bg-[hsl(var(--surface-raised))] text-foreground shadow-[inset_0_0_0_1px_hsl(var(--border-subtle))]'
                : ''
            "
            data-testid="business-panel-home"
            :title="t('shell.panel.home')"
            :aria-label="t('shell.panel.home')"
            @click="emit('show-home')"
          >
            <House class="h-3.5 w-3.5" />
          </button>

          <div class="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
            <div
              ref="tabListEl"
              class="flex min-w-0 flex-1 items-end gap-px overflow-hidden"
              role="group"
              :aria-label="t('shell.moduleNav')"
              data-testid="business-panel-tab-list"
            >
              <div
                v-for="tab in tabs"
                :key="tab.id"
                :data-business-tab-context-id="tab.id"
                class="business-workbench-tab group relative flex h-9 self-end items-center overflow-visible rounded-t-md text-[12px] transition-[flex-basis,max-width,background-color,color,box-shadow] duration-150 ease-out motion-reduce:transition-none"
                :class="[
                  tabWidthClass(tab),
                  isActiveTab(tab)
                    ? 'business-workbench-tab--active text-foreground'
                    : 'business-workbench-tab--inactive text-[hsl(var(--foreground-muted))]',
                ]"
                :data-testid="`business-panel-tab-${tab.id}`"
              >
                <button
                  type="button"
                  class="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-t-md pl-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
                  :class="[
                    showTabLabel(tab) ? 'pr-8' : 'justify-center px-0',
                    tabDensity === 'comfortable' ? 'font-medium' : 'font-normal',
                  ]"
                  :data-business-tab-id="tab.id"
                  :aria-pressed="isActiveTab(tab)"
                  :tabindex="
                    (panelSurface === 'business' ? isActiveTab(tab) : tab.id === tabs[0]?.id)
                      ? 0
                      : -1
                  "
                  :title="tabTitle(tab)"
                  :aria-label="tabTitle(tab)"
                  @click="emit('activate-tab', tab.id)"
                  @keydown="handleTabKeydown($event, tab.id)"
                >
                  <component
                    :is="isPluginTabModule(tab.module) ? Puzzle : moduleIcons[tab.module]"
                    class="h-3.5 w-3.5 shrink-0 transition-opacity duration-150"
                    aria-hidden="true"
                  />
                  <span v-if="showTabLabel(tab)" class="min-w-0 flex-1 truncate leading-none">
                    {{ tabTitle(tab) }}
                  </span>
                </button>
                <Motion
                  v-if="isActiveTab(tab)"
                  layout-id="business-panel-active-tab-indicator"
                  :transition="{ type: 'spring', stiffness: 350, damping: 28 }"
                  class="pointer-events-none absolute right-2 bottom-px left-2 h-0.5 rounded-full bg-primary/85"
                  aria-hidden="true"
                />

                <button
                  type="button"
                  class="absolute top-1/2 flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-[5px] text-[hsl(var(--foreground-subtle))] transition-[opacity,background-color,color] duration-150 hover:bg-[hsl(var(--selected))] hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
                  :class="[
                    tabDensity === 'icon' && !isActiveTab(tab) ? 'hidden' : 'right-1',
                    isActiveTab(tab)
                      ? 'opacity-60 hover:opacity-100'
                      : 'opacity-0 group-hover:opacity-70 group-focus-within:opacity-100 hover:!opacity-100',
                  ]"
                  data-testid="business-panel-tab-close"
                  tabindex="-1"
                  :aria-label="`${t('shell.panel.closeTab')}: ${tabTitle(tab)}`"
                  @click.stop="emit('close-tab', tab.id)"
                >
                  <X class="h-3 w-3" />
                </button>
              </div>
            </div>
          </div>

          <!-- 面板级控制 -->
          <div v-if="!props.businessOnly" class="flex shrink-0 items-center">
            <button
              type="button"
              data-testid="business-panel-focus-toggle"
              class="flex h-8 w-8 items-center justify-center rounded-md text-[hsl(var(--foreground-subtle))] transition-[background-color,color] duration-150 hover:bg-[hsl(var(--hover))] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
              :title="focusActionLabel"
              :aria-label="focusActionLabel"
              @click="handleFocusAction"
            >
              <component :is="focusActionIcon" class="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem
          data-testid="business-panel-close-all"
          :disabled="tabs.length === 0"
          @select="emit('close-all-tabs')"
          >{{ t('shell.panel.closeAllTabs') }}</ContextMenuItem
        >
        <ContextMenuItem
          v-if="contextTabId"
          data-testid="business-panel-close-others"
          :disabled="tabs.length < 2"
          @select="contextTabId && emit('close-other-tabs', contextTabId)"
          >{{ t('shell.panel.closeOtherTabs') }}</ContextMenuItem
        >
      </ContextMenuContent>
    </ContextMenu>

    <!-- 内容区（router-view 由 AppShell slot 注入；命名容器供 CSS 容器查询）。
         Phase 2 单一滚动责任：surface wrapper 只负责尺寸与裁剪（overflow-hidden），
         滚动由每个 surface 内部唯一的主滚动宿主（data-scroll-host）承担。 -->
    <div ref="contentEl" class="@container/panel min-h-0 flex-1 overflow-hidden">
      <Transition name="surface-enter">
        <div
          v-show="panelSurface === 'home'"
          class="h-full overflow-hidden"
          data-surface-scroll-root="home"
        >
          <slot name="home" />
        </div>
      </Transition>
      <Transition name="surface-enter">
        <div
          v-show="panelSurface === 'business'"
          class="h-full overflow-hidden"
          data-surface-scroll-root="business"
        >
          <slot />
        </div>
      </Transition>
    </div>
  </section>
</template>

<style scoped>
.business-panel-tab-strip {
  border-bottom: 1px solid hsl(var(--border-subtle));
  background: hsl(var(--workspace-primary) / 0.72);
}

.business-workbench-tab {
  isolation: isolate;
}

.business-workbench-tab--inactive:hover {
  background: hsl(var(--hover) / 0.58);
  color: hsl(var(--foreground));
}

.business-workbench-tab--active {
  z-index: 1;
  background: hsl(var(--workspace-business));
  box-shadow:
    inset 1px 0 0 hsl(var(--border-subtle) / 0.92),
    inset -1px 0 0 hsl(var(--border-subtle) / 0.92),
    inset 0 1px 0 hsl(var(--border-strong) / 0.56);
}

.business-workbench-tab--active::after {
  position: absolute;
  right: 1px;
  bottom: -1px;
  left: 1px;
  height: 1px;
  background: hsl(var(--workspace-business));
  content: '';
}

.surface-enter-enter-active {
  transition:
    opacity var(--duration-normal, 220ms) var(--ease-standard, cubic-bezier(0.22, 1, 0.36, 1)),
    transform var(--duration-normal, 220ms) var(--ease-standard, cubic-bezier(0.22, 1, 0.36, 1));
}

.surface-enter-enter-from {
  opacity: 0;
  transform: translateY(6px);
}

@media (prefers-reduced-motion: reduce) {
  .surface-enter-enter-active {
    transition: none;
  }
}
</style>
