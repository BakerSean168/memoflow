<script setup lang="ts">
/**
 * MobileBusinessHome（Issue #1685 slice 3；2027-01 顶部统计行改造）— 窄屏业务 Home + 胶囊 Header。
 *
 * - 顶部唯一一排胶囊 Header：不再有第二排 Tab 标签、关闭按钮或快捷预览。
 *   六个胶囊按 di/navigation.ts 的注册顺序与入口路由直达模块；宿主插件入口
 *   追加在六胶囊之后（窄屏插件页与桌面同源）。
 * - 下方是根页：业务 Home 显示 TodayOverviewPanel（用户 A1 裁定：业务 + 今日
 *   概览，不做固定默认模块）；进入模块后同位置换成单个 RouterView，模块自身的
 *   标题 / 创建 / 编辑操作照旧渲染。
 * - 计数形态：0 弱化但保留，>99 显示 99+，未知显示短横线；读屏报模块名与真实
 *   计数。计数口径复用桌面同源的 useCapsuleBadgeCounts 与
 *   useNotificationAttentionQuery（resolveCapsuleBadgeValue 单一解析）。
 * - 更宽时等分余量；插件追加 / 横向安全区 / 大字号 / 更窄时按内容增宽，仅
 *   Header 内横滑，边缘提示、选中项滚入可见区，不缩热区、不换行、不撑宽正文。
 * - 不创建 BusinessTab、不缓存模块页面状态：点胶囊始终到注册入口；同一路由
 *   重复点击不重复压栈。
 *
 * 2027-01 顶部统计行改造（用户 20:05–20:31 定案）：
 * - 复用桌面端胶囊 UI：图标 + 右上角数字徽标（AnimatedNumber + 档位色），
 *   占宽比「图标 + 右侧数字槽」更小；口径与桌面 CapsuleCountBadge 同源
 *   （resolveMobileCapsuleBadge：0 弱化 / 1–3 success / 4–6 primary /
 *   7–9 warning / ≥10 destructive，>99 显示 99+）。
 * - 分组沿用桌面顶栏的 placement：知识（note）与日程（schedule）之间加分隔
 *   （日程 / 通知为桌面 utility 组，SHELL_UTILITY_CAPSULE_IDS）。
 * - 最左侧 Home 入口（Lucide House，回今日概览页），最右侧用户头像入口
 *   （MobileAccountPopover，承接原「我」页的编辑资料 / 设置 / 退出登录）。
 *   头像按钮挂在 Header 之上（Popover Portal 到 body，z-50），触发按钮在
 *   header 内；header 自身 `relative z-20`，滚动内容从下方穿过。
 */
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import { House } from '@lucide/vue';
import { AnimatedNumber, Button } from '@memoflow/ui-vue-shadcn';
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
  isShellUtilityCapsule,
  resolveMobileCapsuleActiveId,
  resolveMobileCapsuleBadge,
  resolveMobileCapsuleNavigation,
  type MobileCapsuleEntry,
} from './mobile-business-home';
import TodayOverviewPanel from './TodayOverviewPanel.vue';
import PanelErrorBoundary from './PanelErrorBoundary.vue';
import MobileAccountPopover from './MobileAccountPopover.vue';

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

/** 渲染用胶囊：模块名已解析，徽标视图（文本 + 档位色）已算好。 */
interface RenderedCapsule extends MobileCapsuleEntry {
  countView: ReturnType<typeof formatMobileCapsuleCount>;
  badge: ReturnType<typeof resolveMobileCapsuleBadge>;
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
      badge: resolveMobileCapsuleBadge(count),
    };
  });
  const plugins = pluginNavCapsules(pluginNavEntries?.value ?? [], route.path).map((entry) => ({
    id: entry.id,
    label: entry.label,
    route: entry.route,
    icon: entry.icon,
    count: null,
    countView: formatMobileCapsuleCount(null),
    badge: resolveMobileCapsuleBadge(null),
  }));
  return [...builtins, ...plugins];
});

/** v-for 的渲染清单（与 capsules 同一份，独立引用便于分隔线判定与模板阅读）。 */
const capsuleItems = computed<RenderedCapsule[]>(() => capsules.value);
/** 当前模块（含详情）高亮；业务 Home 根页不误选任何胶囊。 */
const activeCapsuleId = computed(() => resolveMobileCapsuleActiveId(capsules.value, route.path));
/** 业务 Home 根页显示根内容；模块路由显示单个 RouterView。 */
const atBusinessRoot = computed(() => isMobileBusinessRoot(route.path));

function capsuleAriaLabel(entry: RenderedCapsule): string {
  if (entry.count === null) return entry.label;
  return t('shell.moduleWithCount', { name: entry.label, count: entry.count });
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

/**
 * 统计行最左侧 Home 入口：回今日概览页（业务根 `/`）。
 * 与点胶囊同一条导航约定：Home → 根用 replace（不堆历史），已在根页不动。
 */
async function openHome(): Promise<void> {
  if (atBusinessRoot.value) return;
  await navigateBusinessSurface(router, { path: '/' }, t, true, { surface: 'business' });
}

/**
 * 「知识 → 日程」分隔：与桌面顶栏 placement 同源（日程 / 通知属于 utility 组）。
 * 返回在分隔线之前那组里最后一颗胶囊的 id；没有 utility 胶囊时不画分隔。
 */
const dividerBeforeId = computed<string | null>(() => {
  const firstUtilityIndex = capsules.value.findIndex((entry) => isShellUtilityCapsule(entry.id));
  if (firstUtilityIndex <= 0) return null;
  return capsules.value[firstUtilityIndex - 1]!.id;
});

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
    <!-- 顶部栏（统计行）在内容之上：`relative z-20` + 自身 `isolate` 的层叠上下文，
         滚动内容（含任务行的 z-10 操作按钮）从 header 下方穿过，不与任何按钮重合。 -->
    <header
      class="relative z-20 isolate min-w-0 shrink-0 border-b border-border bg-background"
      data-testid="mobile-business-header"
    >
      <div class="flex min-w-0 items-center gap-1 px-2 py-1">
        <!-- 最左侧：Home 入口（今日概览） -->
        <Button
          type="button"
          variant="ghost"
          size="icon"
          class="size-9 shrink-0 rounded-md text-[hsl(var(--foreground-muted))] hover:bg-[hsl(var(--hover))] hover:text-foreground focus-visible:ring-2"
          :class="atBusinessRoot ? 'bg-accent text-primary' : ''"
          data-testid="mobile-home-entry"
          :title="t('nav.home')"
          :aria-label="t('nav.home')"
          :aria-current="atBusinessRoot ? 'page' : undefined"
          @click="openHome"
        >
          <House class="size-[18px] shrink-0" aria-hidden="true" />
        </Button>

        <!-- 中间：模块胶囊群（唯一横滑容器；图标 + 右上角数字徽标，桌面口径） -->
        <nav
          ref="navEl"
          class="mobile-capsules flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          data-testid="mobile-business-capsules"
          :aria-label="t('shell.moduleNav')"
          @scroll="syncScrollState"
        >
          <!-- 单元素 v-for + 按钮内首子节点分隔线：避免「同 key 的 Template Fragment 里
               条件兄弟节点 + 组件」在 Vue 的 keyed 补丁里被误判为同 key 重复项而换序。 -->
          <Button
            v-for="entry in capsuleItems"
            :key="entry.id"
            type="button"
            variant="ghost"
            size="default"
            :class="[
              'mobile-capsule-item relative h-9 w-8 min-w-8 shrink-0 gap-0 rounded-md px-0 text-[hsl(var(--foreground-muted))] hover:bg-[hsl(var(--hover))] hover:text-foreground focus-visible:ring-2',
              activeCapsuleId === entry.id
                ? 'bg-accent text-primary shadow-[inset_0_0_0_1px_hsl(var(--border-subtle)/0.46)]'
                : '',
            ]"
            :data-testid="`mobile-capsule-${entry.id}`"
            :data-mobile-capsule-active="activeCapsuleId === entry.id ? 'true' : 'false'"
            :aria-current="activeCapsuleId === entry.id ? 'page' : undefined"
            :aria-label="capsuleAriaLabel(entry)"
            :title="entry.label"
            @click="openCapsule(entry)"
          >
            <component :is="entry.icon" class="size-[18px] shrink-0" aria-hidden="true" />
            <span
              class="pointer-events-none absolute top-0 right-0 min-w-[2ch] text-left text-[11px] font-black leading-none tabular-nums"
              :class="entry.badge.toneClass"
              aria-hidden="true"
              data-testid="mobile-capsule-badge"
              ><template v-if="entry.badge.overflow">99+</template
              ><AnimatedNumber
                v-else-if="!entry.badge.unknown"
                :value="entry.count ?? 0"
              /><template v-else>{{ entry.badge.text }}</template></span
            >
          </Button>
          <!-- 知识（note）与日程（schedule）之间：桌面顶栏同一分组的视觉分隔。
               独立节点与胶囊同处 nav 的 flex 行，父级 gap-1 同时管两侧间距；
               不放进胶囊按钮内部（按钮内带 v-if 的首子节点会被 keyed 列表补丁
               挂到前一颗胶囊上）。 -->
          <span
            v-if="dividerBeforeId"
            :key="`divider-${dividerBeforeId}`"
            class="mx-1.5 h-4 w-px shrink-0 bg-border"
            data-testid="mobile-business-header-divider"
            :data-divider-before="dividerBeforeId"
            aria-hidden="true"
          />
        </nav>

        <!-- 最右侧：用户头像弹窗（编辑资料 / 设置 / 退出登录）；层级在顶部栏之上 -->
        <MobileAccountPopover />
      </div>
      <div
        v-if="overflowing && !atScrollStart"
        class="pointer-events-none absolute inset-y-0 left-9 w-2 bg-gradient-to-r from-background to-transparent"
        data-testid="mobile-business-header-edge-start"
        aria-hidden="true"
      />
      <div
        v-if="overflowing && !atScrollEnd"
        class="pointer-events-none absolute inset-y-0 right-9 w-2 bg-gradient-to-l from-background to-transparent"
        data-testid="mobile-business-header-edge-end"
        aria-hidden="true"
      />
    </header>

    <div
      ref="contentEl"
      class="@container/panel flex min-h-0 flex-1 flex-col overflow-hidden"
      data-testid="mobile-business-content"
    >
      <template v-if="atBusinessRoot">
        <TodayOverviewPanel :active="true" @open-route="openHomeRoute" />
      </template>
      <PanelErrorBoundary v-else :reset-key="route.fullPath">
        <router-view />
      </PanelErrorBoundary>
    </div>
  </div>
</template>

<style scoped>
/* 统计行间距由父级 gap（gap-1 = 4px）统一控制；分隔线自身只占 1px 宽，
   它两侧的 4px 来自父级 gap，不再另加 margin。 */
.mobile-capsules [data-testid='mobile-business-header-divider'] {
  flex: none;
}
</style>
