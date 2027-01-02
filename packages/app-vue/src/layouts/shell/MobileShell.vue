<script setup lang="ts">
/**
 * MobileShell（Issue #1685 slice 2；Issue #1986 收起为两入口）— 窄屏底部导航 + 单页内容区。
 *
 * - 底部 nav 从左到右固定「我 / 业务」两等分（360px 时各 180×56），图标 22px 在上、
 *   文字 12px 在下，整格可点；选中浅底 + 强调色 + 加粗标签，`aria-current="page"`。
 *   选中态只由已提交 URL 推导（`resolveMobileSection`），不另存上次页面。
 * - 手机壳不带 AI 入口与配对电脑 UI（Issue #1986 用户裁定：手机端改用 T3 Code
 *   官方手机端）；旧 `/?section=ai` URL 落到业务页，不留隐藏入口。
 * - 内容独占剩余高度，只有当前页挂载（单页内容区，不 KeepAlive 各页）。
 * - 一级切换：用 replace，避免连续点入口堆历史；拒绝离开时 URL、选中态、编辑内容
 *   都不变：先过 `canLeaveBusinessSurface`（surface-leave-protocol），再让路由守卫复核。
 * - 安全区：壳纵向布局，顶部与底部各只补一次（shell 自己用
 *   `env(safe-area-inset-*)`，内容与底栏内部不再补）；底栏总高 56px + 底部 inset。
 *   注意 Capacitor 9 `SystemBars` 默认 `insetsHandling: 'native'`：WebView < 140
 *   由原生加 padding 且 env 为 0px，≥ 140 且 `viewport-fit=cover` 时 env 给出真实
 *   值——两种情况下壳都只按 env 补一次，不会双补。
 * - 键盘打开（文本输入聚焦且 visualViewport 收缩）时收起底栏，输入区可见；收
 *   键盘恢复。仅 Web 层判定（`isMobileKeyboardOpen`），不改原生插件。
 * - 手机壳内不挂 WindowHeader / BusinessPanel / ShellAccountMenu / 切换按钮。
 *
 * 切片 3：「业务」入口的内容区交给 MobileBusinessHome（胶囊 Header + 业务
 * Home / 单个模块 RouterView）。
 * 切片 4：「我」入口的内容区交给 MobileMePage（传统手机用户页面：真实身份 +
 * 服务器地址、资料 / 设置 / 退出登录入口；无同步/更新服务不显示对应行）。
 *
 * 切片 6（启用与对照验收）：两个入口都已挂真实页面，没有未完成入口残留的
 * 开关或占位；窄屏四宽度（360/390/412/430 CSS px）的对照核查结论见 PR 正文，
 * 契约由 shell-host.spec.ts 的定向回归锁定。
 *
 * 2027-01（手机端今日概览 UI 修复）：
 * - 底部切换栏「我 / 业务」隐藏不渲染（只隐藏渲染，组件代码与 `?section=me`
 *   路由保留，后面可能恢复）。「我」页原有入口（编辑资料 / 设置 / 退出登录）
 *   由顶部统计行最右侧的头像弹窗（MobileAccountPopover）承接。
 * - 选中态仍只由已提交 URL 推导（resolveMobileSection）：隐藏底栏后，
 *   「业务」就是业务壳默认落点；`?section=me` 仍挂 MobileMePage。
 */
import { computed, onBeforeUnmount, onMounted, provide, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { LayoutGrid, User, type LucideIcon } from '@lucide/vue';
import { getI18nGlobal } from '../../plugins/i18n';
import { useRouter, useRoute } from 'vue-router';
import { GoalSurfaceLeaveGuardKey, GoalSurfaceStatusSinkKey } from '@memoflow/goal-ui';
import {
  MOBILE_SHELL_SECTIONS,
  isMobileKeyboardOpen,
  isTextEntryElement,
  mobileSectionLocation,
  resolveMobileSection,
  shouldNavigateMobileSectionTap,
  type MobileShellSection,
} from './shell-fork';
import { canLeaveBusinessSurface, navigateBusinessSurface } from './surface-leave-protocol';
import MobileBusinessHome from './MobileBusinessHome.vue';
import MobileMePage from './MobileMePage.vue';
import MobileNotificationBanner from './MobileNotificationBanner.vue';
import MobileUpdateBanner from './MobileUpdateBanner.vue';
import MobileGuestMergeDialog from './MobileGuestMergeDialog.vue';
import { useAppShellStore } from './useAppShellStore';

const route = useRoute();
const router = useRouter();
const store = useAppShellStore();

/**
 * 草稿保护：窄屏业务壳没有右侧面板，但模块视图（Goal 等）仍通过状态汇上报
 * dirty / busy，离开检查据此拦截。窄屏不创建 BusinessTab，也不改写持久化的
 * 桌面 panelSurface——离开检查的 surface 由调用方显式声明。
 */
provide(GoalSurfaceStatusSinkKey, {
  setSurfaceStatus: (status) => store.setSurfaceStatus(status),
});
provide(GoalSurfaceLeaveGuardKey, (translate, to) =>
  canLeaveBusinessSurface(translate, to, { surface: 'business' }),
);
/**
 * The selected tab follows the committed URL only — no last-page storage.
 * Module deep links resolve to business; `/?section=me` to 「我」. A legacy
 * `/?section=ai` URL resolves to business (no hidden AI entry, Issue #1986).
 */
const section = computed(() => resolveMobileSection(route.path, route.query));
const i18n = tryUseI18n();
const t = (key: string): string => {
  if (i18n) return i18n.t(key);
  try {
    const global = getI18nGlobal();
    if (global.te(key)) return global.t(key);
  } catch {
    // No global i18n instance (isolated unit host); fall back to the label map.
  }
  return FALLBACK_LABELS[key] ?? key;
};

/** Last resort when no i18n instance is installed (isolated unit hosts). */
const FALLBACK_LABELS: Record<string, string> = {
  'shell.mobile.nav.label': '主导航',
  'shell.mobile.nav.me': '我',
  'shell.mobile.nav.business': '业务',
};

/** Falls back to the global plugin instance when i18n is not injected (unit hosts). */
function tryUseI18n(): { t: (key: string) => string } | null {
  try {
    return useI18n();
  } catch {
    return null;
  }
}

const labels: Record<MobileShellSection, string> = {
  me: 'shell.mobile.nav.me',
  business: 'shell.mobile.nav.business',
};

/** 22px icon above each label; order follows MOBILE_SHELL_SECTIONS. */
const SECTION_ICONS: Record<MobileShellSection, LucideIcon> = {
  me: User,
  business: LayoutGrid,
};

/**
 * Bottom tab bar is hidden (not rendered) until the product re-enables it
 * (2027-01 request). The bar code and the `?section=me` route stay in place:
 * flipping this constant back restores the 我 / 业务 bar unchanged. The
 * keyboard-collapse logic below only matters while the bar is rendered.
 */
const MOBILE_BOTTOM_NAV_VISIBLE = false;

/**
 * Safe-area insets are applied exactly once by the shell: the content region
 * takes the top inset, the bottom bar takes the bottom inset. Values come from
 * the WebView's `env(safe-area-inset-*)`, so a native host that already pads
 * (Capacitor SystemBars `native` handling) contributes 0 here — no double pad.
 * Surfaces that portal out of the content region (full-screen dialogs, sheets)
 * pad by the same inset themselves through the shared `pt-safe` / `pb-safe`
 * utilities (Issue #1985).
 */
const contentSafeAreaStyle = MOBILE_BOTTOM_NAV_VISIBLE
  ? {
      paddingTop: 'env(safe-area-inset-top, 0px)',
    }
  : {
      paddingTop: 'env(safe-area-inset-top, 0px)',
      paddingBottom: 'env(safe-area-inset-bottom, 0px)',
    };
const navSafeAreaStyle = {
  paddingBottom: 'env(safe-area-inset-bottom, 0px)',
};

const keyboardOpen = ref(false);
const effectiveKeyboardOpen = computed(() => keyboardOpen.value);
let keyboardFrame: number | null = null;
let focusedTextEntry = false;

function syncKeyboardState(): void {
  keyboardOpen.value = isKeyboardOpenNow();
}

/**
 * The focused element currently summons the soft keyboard. Re-read at each
 * frame: focus may move between two inputs while the keyboard stays open.
 */
function hasFocusedTextEntry(): boolean {
  if (!focusedTextEntry) return false;
  return isTextEntryElement(typeof document === 'undefined' ? null : document.activeElement);
}

function isKeyboardOpenNow(): boolean {
  if (typeof window === 'undefined') return false;
  const vv = window.visualViewport;
  if (!vv) return false;
  if (!hasFocusedTextEntry()) return false;
  const layoutHeight = window.innerHeight || document.documentElement.clientHeight;
  return isMobileKeyboardOpen({
    layoutHeight,
    visualHeight: vv.height,
    visualOffsetTop: vv.offsetTop,
  });
}

function scheduleKeyboardSync(): void {
  if (typeof window === 'undefined') return;
  if (keyboardFrame !== null) return;
  const raf =
    window.requestAnimationFrame ??
    ((cb: FrameRequestCallback) => window.setTimeout(() => cb(Date.now()), 16));
  keyboardFrame = raf(() => {
    keyboardFrame = null;
    syncKeyboardState();
  });
}

function onFocusIn(event: FocusEvent): void {
  if (focusedTextEntry) return;
  if (!isTextEntryElement(event.target as Element | null)) return;
  // Only the keyboard opening (first text-entry focus) can collapse the bar;
  // moving between two inputs keeps the current state until the viewport settles.
  focusedTextEntry = true;
  scheduleKeyboardSync();
}

function onFocusOut(event: FocusEvent): void {
  // Blur to another element still resolves in the next frame with the new
  // activeElement, so moving between inputs keeps the bar collapsed and
  // leaving the text entry restores it.
  if (!focusedTextEntry && !keyboardOpen.value) return;
  if (event.relatedTarget && isTextEntryElement(event.relatedTarget as Element | null)) return;
  // relatedTarget is null for unfocusable destinations; let the frame re-read
  // document.activeElement before deciding whether the keyboard closed.
  scheduleKeyboardSync();
}

function onViewportChange(): void {
  scheduleKeyboardSync();
}

// Capacitor injects the App plugin in the Android WebView. Keep the shared
// browser bundle independent of the native package.
type BackSubscription = { remove(): Promise<void> | void };
interface MobileCapacitor {
  isNativePlatform?(): boolean;
  getPlatform?(): string;
  Plugins?: {
    App?: {
      addListener(
        name: 'backButton',
        listener: (event: { canGoBack: boolean }) => void,
      ): BackSubscription | Promise<BackSubscription>;
    };
  };
}

let backSubscription: BackSubscription | Promise<BackSubscription> | undefined;
let disposed = false;

function listenForAndroidBack(): void {
  const host = (window as Window & { Capacitor?: MobileCapacitor }).Capacitor;
  if (!host?.isNativePlatform?.() || host.getPlatform?.() !== 'android') return;
  backSubscription = host.Plugins?.App?.addListener('backButton', ({ canGoBack }) => {
    if (disposed) return;
    // Reka UI handles Escape on the top layer only. Respect its close veto:
    // even when the dialog stays open, this press must never pop the route.
    if (document.querySelector('[data-dismissable-layer]:not([data-state="closed"])')) {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
      return;
    }
    if (canGoBack) router.back();
  });
}

onMounted(() => {
  if (typeof window === 'undefined') return;
  listenForAndroidBack();
  window.visualViewport?.addEventListener('resize', onViewportChange);
  window.visualViewport?.addEventListener('scroll', onViewportChange);
  window.addEventListener('resize', onViewportChange);
  // Capture phase: focus events do not bubble, but a capture listener on the
  // document still sees every focusin/focusout target in the tree.
  document.addEventListener('focusin', onFocusIn, true);
  document.addEventListener('focusout', onFocusOut, true);
  syncKeyboardState();
});

onBeforeUnmount(() => {
  if (typeof window === 'undefined') return;
  disposed = true;
  if (backSubscription) void Promise.resolve(backSubscription).then((handle) => handle.remove());
  window.visualViewport?.removeEventListener('resize', onViewportChange);
  window.visualViewport?.removeEventListener('scroll', onViewportChange);
  window.removeEventListener('resize', onViewportChange);
  document.removeEventListener('focusin', onFocusIn, true);
  document.removeEventListener('focusout', onFocusOut, true);
  if (keyboardFrame !== null && window.cancelAnimationFrame) {
    window.cancelAnimationFrame(keyboardFrame);
  }
  keyboardFrame = null;
  focusedTextEntry = false;
});

/**
 * URL of the navigation this shell last planned. `route` only updates after a
 * replace commits, so a burst of taps in one tick would otherwise all plan
 * against the stale route; vue-router commits the last replace call, so the
 * last planned URL is what the next tap must compare against.
 */
let plannedFullPath: string | null = null;

async function selectSection(next: MobileShellSection): Promise<void> {
  const target = mobileSectionLocation(next);
  // Planning base: the in-flight navigation if there is one, else the route.
  const planned = plannedFullPath ?? router.currentRoute.value.fullPath;
  const resolved = router.resolve(target).fullPath;
  if (!shouldNavigateMobileSectionTap(planned, resolved)) {
    return;
  }
  // Whether the previous tap already planned this URL (a burst can return to
  // a section whose replace is still in flight).
  const duplicateInFlight = plannedFullPath === resolved;
  plannedFullPath = resolved;
  // Unified leave protocol: busy / dirty-cancel keeps URL, selection and the
  // in-progress edit untouched. Route guards still run on the navigation, and
  // a rejected guard keeps the committed URL (and therefore selection) as is.
  // 窄屏业务壳没有桌面 Tab，surface 由调用方显式声明。`force` skips
  // vue-router's redundant-navigation check: it compares against the committed
  // route at the moment the navigation starts (after the leave await), which
  // still lags behind the navigation the burst planned.
  try {
    await navigateBusinessSurface(
      router,
      target,
      t,
      true,
      { surface: 'business' },
      { force: duplicateInFlight || planned !== router.currentRoute.value.fullPath },
    );
  } finally {
    // The commit happened or the navigation was refused/failed: either way the
    // in-flight marker has served its purpose and the next tap plans from the
    // committed route (a refusal leaves the previous URL in place).
    if (plannedFullPath === resolved) plannedFullPath = null;
  }
}
</script>

<template>
  <div
    class="flex h-full min-h-0 w-full flex-col overflow-hidden bg-background text-foreground"
    data-testid="mobile-shell"
    :data-mobile-section="section"
    :data-mobile-keyboard-open="effectiveKeyboardOpen ? 'true' : 'false'"
  >
    <div
      class="flex min-h-0 flex-1 flex-col overflow-hidden"
      data-testid="mobile-shell-content"
      :style="contentSafeAreaStyle"
    >
      <div class="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        <MobileNotificationBanner />
        <MobileUpdateBanner />
        <MobileBusinessHome v-if="section === 'business'" />
        <MobileMePage v-else />
      </div>
    </div>

    <nav
      v-if="MOBILE_BOTTOM_NAV_VISIBLE"
      v-show="!effectiveKeyboardOpen"
      class="grid shrink-0 grid-cols-2 border-t border-border bg-background"
      data-testid="mobile-bottom-nav"
      :aria-label="t('shell.mobile.nav.label')"
      :style="navSafeAreaStyle"
    >
      <button
        v-for="item in MOBILE_SHELL_SECTIONS"
        :key="item"
        type="button"
        class="mobile-tab flex h-14 min-w-0 flex-col items-center justify-center gap-0.5 text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        :class="
          section === item
            ? 'bg-accent font-semibold text-primary'
            : 'text-muted-foreground hover:text-foreground'
        "
        :data-testid="`mobile-tab-${item}`"
        :data-mobile-tab-active="section === item ? 'true' : 'false'"
        :aria-current="section === item ? 'page' : undefined"
        :aria-label="t(labels[item])"
        @click="selectSection(item)"
      >
        <component
          :is="SECTION_ICONS[item]"
          class="h-[22px] w-[22px] shrink-0"
          :stroke-width="section === item ? 2.25 : 2"
          aria-hidden="true"
        />
        <span class="max-w-full truncate leading-none">{{ t(labels[item]) }}</span>
      </button>
    </nav>
    <MobileGuestMergeDialog />
  </div>
</template>

<style scoped>
@media (prefers-reduced-motion: reduce) {
  .mobile-tab {
    transition: none;
  }
}
</style>
