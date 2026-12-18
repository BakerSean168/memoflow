<script setup lang="ts">
/**
 * MobileBusinessHome（Issue #1685 slice 3）— 窄屏业务 Home + 六胶囊 Header。
 *
 * - 顶部唯一一排胶囊 Header：不再有第二排 Tab 标签、关闭按钮或快捷预览。
 *   六个胶囊按 di/navigation.ts 的注册顺序与入口路由直达模块；宿主插件入口
 *   追加在六胶囊之后（窄屏插件页与桌面同源）。
 * - 下方是根页：业务 Home 显示 TodayOverviewPanel（规格 §4 的推荐项；用户
 *   拍板前只以单一入口挂载，不把 Home 内容绑死在路由或计数逻辑里）；进入模块
 *   后同位置换成单个 RouterView，模块自身的标题 / 创建 / 编辑操作照旧渲染。
 * - 360px 预算：左右各 8，6×54，5×4 合计 360；Header 高 52（上下各 4），
 *   整颗 54×44 可点；内部图标 18 + 间隔 4 + 数字槽 24 + 左右各 4。
 * - 计数形态：0 弱化但保留，>99 显示 99+，未知显示短横线；读屏报模块名与真实
 *   计数。计数口径复用桌面同源的 useCapsuleBadgeCounts 与
 *   useNotificationAttentionQuery（resolveCapsuleBadgeValue 单一解析）。
 * - 更宽时等分余量；插件追加 / 横向安全区 / 大字号 / 更窄时按内容增宽，仅
 *   Header 内横滑，边缘提示、选中项滚入可见区，不缩热区、不换行、不撑宽正文。
 * - 不创建 BusinessTab、不缓存模块页面状态：点胶囊始终到注册入口；同一路由
 *   重复点击不重复压栈。
 */
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import { useNotificationAttentionQuery } from '@memoflow/notification-ui';
import { defaultModuleCapsules } from '../../di/navigation';
import { MODULE_CAPSULES_KEY, PLUGIN_NAV_ENTRIES_KEY } from '../../di/keys';
import { pluginNavCapsules } from './plugin-nav-capsules';
import { useCapsuleBadgeCounts } from './useCapsuleBadgeCounts';
import { resolveCapsuleBadgeValue } from './capsule-badge-value';
import { navigateBusinessSurface } from './surface-leave-protocol';
import { providePanelWidth } from './usePanelWidth';
import {
  formatMobileCapsuleCount,
  isMobileBusinessRoot,
  resolveMobileCapsuleActiveId,
  resolveMobileCapsuleNavigation,
  type MobileCapsuleCountView,
  type MobileCapsuleEntry,
} from './mobile-business-home';
import TodayOverviewPanel from './TodayOverviewPanel.vue';
import PanelErrorBoundary from './PanelErrorBoundary.vue';

const route = useRoute();
const router = useRouter();
const { t } = useI18n();

/** 宿主可覆写模块胶囊清单（与桌面窗格同源，默认即 di/navigation.ts 六项）。 */
const configuredModuleCapsules = inject(MODULE_CAPSULES_KEY, defaultModuleCapsules);
/** 宿主插件入口追加在六胶囊之后；Web 宿主不提供，窄屏就只有六个胶囊。 */
const pluginNavEntries = inject(PLUGIN_NAV_ENTRIES_KEY, null);

/** 计数口径与桌面窗格胶囊完全同源，不另造一套统计。 */
const { attentionCount: notificationAttentionCount } = useNotificationAttentionQuery();
const capsuleBadgeCounts = useCapsuleBadgeCounts();

const badgeSources = computed(() => ({
  goal: capsuleBadgeCounts.goal.value,
  task: capsuleBadgeCounts.task.value,
  routine: capsuleBadgeCounts.routine.value,
  schedule: capsuleBadgeCounts.schedule.value,
  knowledge: capsuleBadgeCounts.knowledge.value,
  notification: notificationAttentionCount.value,
}));

/** 渲染用胶囊：模块名已解析，计数形态已算好。 */
interface RenderedCapsule extends MobileCapsuleEntry {
  countView: MobileCapsuleCountView;
}

const capsules = computed<RenderedCapsule[]>(() => {
  const sources = badgeSources.value;
  const builtins = configuredModuleCapsules.map((entry) => {
    const count = resolveCapsuleBadgeValue(entry.badgeSource, sources);
    return {
      id: entry.id,
      label: t(entry.title),
      route: entry.route,
      icon: entry.icon,
      count,
      countView: formatMobileCapsuleCount(count),
    };
  });
  const plugins = pluginNavCapsules(pluginNavEntries?.value ?? [], route.path).map((entry) => ({
    id: entry.id,
    label: entry.label,
    route: entry.route,
    icon: entry.icon,
    count: null,
    countView: formatMobileCapsuleCount(null),
  }));
  return [...builtins, ...plugins];
});

/** 当前模块（含详情）高亮；业务 Home 根页不误选任何胶囊。 */
const activeCapsuleId = computed(() => resolveMobileCapsuleActiveId(capsules.value, route.path));
/** 业务 Home 根页显示根内容；模块路由显示单个 RouterView。 */
const atBusinessRoot = computed(() => isMobileBusinessRoot(route.path));

function capsuleAriaLabel(entry: RenderedCapsule): string {
  if (entry.count === null) return entry.label;
  return t('shell.moduleWithCount', { name: entry.label, count: entry.count });
}

/** 0 与未知计数弱化；真实计数保持正常字重。 */
function capsuleCountClass(entry: RenderedCapsule): string {
  return entry.countView.unknown || entry.countView.zero
    ? 'text-muted-foreground'
    : 'text-foreground';
}

/**
 * 点胶囊：Home → 模块 push，模块间 replace，同一路由不动。
 * 离开检查被拒时 URL、选中态与编辑内容都不变（复用 surface-leave-protocol）。
 */
async function openCapsule(entry: RenderedCapsule): Promise<void> {
  const kind = resolveMobileCapsuleNavigation(route.path, entry.route);
  if (kind === 'none') return;
  await navigateBusinessSurface(router, { path: entry.route }, t, kind === 'replace', {
    surface: 'business',
  });
}

/** Home 内的入口（新建目标 / 快速任务 / widget 跳转）：Home → 模块用 push。 */
function openHomeRoute(_module: string, target: string): void {
  void navigateBusinessSurface(router, { path: target }, t, false, { surface: 'business' });
}

// ── 面板宽度上下文：模块视图按内容实际宽度选择布局档位（窄屏即窄档） ──
const { width: panelContentWidth } = providePanelWidth();
const contentEl = ref<HTMLElement | null>(null);
let resizeObserver: ResizeObserver | null = null;

// ── Header 横向滚动：溢出提示与选中项可见 ──
const navEl = ref<HTMLElement | null>(null);
const overflowing = ref(false);
const atScrollStart = ref(true);
const atScrollEnd = ref(true);

function syncScrollState(): void {
  const nav = navEl.value;
  if (!nav) return;
  overflowing.value = nav.scrollWidth > nav.clientWidth + 1;
  atScrollStart.value = nav.scrollLeft <= 1;
  atScrollEnd.value = nav.scrollLeft + nav.clientWidth >= nav.scrollWidth - 1;
}

function scrollActiveIntoView(): void {
  const nav = navEl.value;
  if (!nav) return;
  const active = nav.querySelector<HTMLElement>('[data-mobile-capsule-active="true"]');
  active?.scrollIntoView?.({ inline: 'nearest', block: 'nearest' });
}

watch(activeCapsuleId, async () => {
  await nextTick();
  scrollActiveIntoView();
  syncScrollState();
});

onMounted(() => {
  if (contentEl.value && typeof ResizeObserver !== 'undefined') {
    panelContentWidth.value = contentEl.value.clientWidth;
    resizeObserver = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) panelContentWidth.value = entry.contentRect.width;
    });
    resizeObserver.observe(contentEl.value);
  }
  syncScrollState();
  scrollActiveIntoView();
});

onBeforeUnmount(() => {
  resizeObserver?.disconnect();
  resizeObserver = null;
});
</script>

<template>
  <div
    class="flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
    data-testid="mobile-business-home"
  >
    <header
      class="relative shrink-0 border-b border-border bg-background"
      data-testid="mobile-business-header"
    >
      <nav
        ref="navEl"
        class="flex items-center gap-1 overflow-x-auto px-2 py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        data-testid="mobile-business-capsules"
        :aria-label="t('shell.moduleNav')"
        @scroll="syncScrollState"
      >
        <button
          v-for="entry in capsules"
          :key="entry.id"
          type="button"
          class="flex h-11 min-w-max flex-1 items-center gap-1 whitespace-nowrap rounded-md px-1 text-[hsl(var(--foreground-muted))] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
          :class="
            activeCapsuleId === entry.id
              ? 'bg-accent text-primary shadow-[inset_0_0_0_1px_hsl(var(--border-subtle)/0.46)]'
              : 'hover:bg-[hsl(var(--hover))] hover:text-foreground'
          "
          :data-testid="`mobile-capsule-${entry.id}`"
          :data-mobile-capsule-active="activeCapsuleId === entry.id ? 'true' : 'false'"
          :aria-current="activeCapsuleId === entry.id ? 'page' : undefined"
          :aria-label="capsuleAriaLabel(entry)"
          :title="entry.label"
          @click="openCapsule(entry)"
        >
          <component :is="entry.icon" class="h-[18px] w-[18px] shrink-0" aria-hidden="true" />
          <span
            class="min-w-6 text-xs leading-none tabular-nums"
            :class="capsuleCountClass(entry)"
            aria-hidden="true"
            >{{ entry.countView.text }}</span
          >
        </button>
      </nav>
      <div
        v-if="overflowing && !atScrollStart"
        class="pointer-events-none absolute inset-y-0 left-0 w-2 bg-gradient-to-r from-background to-transparent"
        data-testid="mobile-business-header-edge-start"
        aria-hidden="true"
      />
      <div
        v-if="overflowing && !atScrollEnd"
        class="pointer-events-none absolute inset-y-0 right-0 w-2 bg-gradient-to-l from-background to-transparent"
        data-testid="mobile-business-header-edge-end"
        aria-hidden="true"
      />
    </header>

    <div
      ref="contentEl"
      class="@container/panel flex min-h-0 flex-1 flex-col overflow-hidden"
      data-testid="mobile-business-content"
    >
      <TodayOverviewPanel v-if="atBusinessRoot" :active="true" @open-route="openHomeRoute" />
      <PanelErrorBoundary v-else :reset-key="route.fullPath">
        <router-view />
      </PanelErrorBoundary>
    </div>
  </div>
</template>
