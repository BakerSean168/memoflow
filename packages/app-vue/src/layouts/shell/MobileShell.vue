<script setup lang="ts">
/**
 * MobileShell（Issue #1685 slice 2）— 窄屏三入口底部导航 + 单页内容区。
 *
 * - 底部 nav 从左到右固定「我 / AI 对话 / 业务」三等分（360px 时各 120×56），
 *   图标 22px 在上、文字 12px 在下，整格可点；选中浅底 + 强调色 + 加粗标签，
 *   `aria-current="page"`。选中态只由已提交 URL 推导（`resolveMobileSection`），
 *   不另存上次页面。
 * - 内容独占剩余高度，只有当前页挂载（单页内容区，不 KeepAlive 各页）。
 * - 一级切换：业务用 replace，避免连续点三入口堆历史；「我 / AI 对话」同为根页，
 *   也走 replace。拒绝离开时 URL、选中态、编辑内容都不变：先过
 *   `canLeaveBusinessSurface`（surface-leave-protocol），再让路由守卫复核。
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
 * 切片 5：AI 入口的内容区交给 MobileAiGuidePage（整页连接引导：当前服务器 +
 * 连接动作；未连接不展示假发送框，能力未就绪就明说）。
 *
 * 切片 6（启用与对照验收）：三个入口都已挂真实页面，没有未完成入口残留的
 * 开关或占位；窄屏四宽度（360/390/412/430 CSS px）的对照核查结论见 PR 正文，
 * 契约由 shell-host.spec.ts 的定向回归锁定。
 */
import {
  computed,
  inject,
  onBeforeUnmount,
  onMounted,
  provide,
  ref,
  watch,
  type Component,
} from 'vue';
import { useI18n } from 'vue-i18n';
import { LayoutGrid, MessageSquare, User, type LucideIcon } from '@lucide/vue';
import { getI18nGlobal } from '../../plugins/i18n';
import { useRouter, useRoute } from 'vue-router';
import { GoalSurfaceLeaveGuardKey, GoalSurfaceStatusSinkKey } from '@memoflow/goal-ui';
import {
  MOBILE_SHELL_SECTIONS,
  isMobileKeyboardOpen,
  isTextEntryElement,
  mobileSectionLocation,
  resolveMobileSection,
  shouldNavigateMobileSection,
  type MobileShellSection,
} from './shell-fork';
import { canLeaveBusinessSurface, navigateBusinessSurface } from './surface-leave-protocol';
import { isMobileBusinessRoot } from './mobile-business-home';
import MobileBusinessHome from './MobileBusinessHome.vue';
import MobileMePage from './MobileMePage.vue';
import MobileAiGuidePage from './MobileAiGuidePage.vue';
import MobileNotificationBanner from './MobileNotificationBanner.vue';
import MobileGuestMergeDialog from './MobileGuestMergeDialog.vue';
import { resolveMobileT3KeyboardOpen } from './mobile-t3-workspace';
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
 * Module deep links resolve to business, `/?section=me|ai` to the other roots.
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
  'shell.mobile.nav.ai': 'AI 对话',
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
  ai: 'shell.mobile.nav.ai',
  business: 'shell.mobile.nav.business',
};

/** 22px icon above each label; order follows MOBILE_SHELL_SECTIONS. */
const SECTION_ICONS: Record<MobileShellSection, LucideIcon> = {
  me: User,
  ai: MessageSquare,
  business: LayoutGrid,
};

/**
 * Safe-area insets are applied exactly once by the shell: the content region
 * takes the top inset, the bottom bar takes the bottom inset. Values come from
 * the WebView's `env(safe-area-inset-*)`, so a native host that already pads
 * (Capacitor SystemBars `native` handling) contributes 0 here — no double pad.
 */
const contentSafeAreaStyle = {
  paddingTop: 'env(safe-area-inset-top, 0px)',
};
const navSafeAreaStyle = {
  paddingBottom: 'env(safe-area-inset-bottom, 0px)',
};

const keyboardOpen = ref(false);
const browserT3 = inject<Component | null>('memoflow.browserT3', null);
const nativeAiKeyboardOpen = ref(false);
const aiWorkspaceConnected = ref(false);
const aiGuideRef = ref<{
  handleBack?: () => Promise<boolean>;
  openConnectionManager?: () => Promise<void>;
} | null>(null);
const effectiveKeyboardOpen = computed(() =>
  resolveMobileT3KeyboardOpen({
    webKeyboardOpen: keyboardOpen.value,
    nativeKeyboard: nativeAiKeyboardOpen.value ? { visible: true, height: 0, heightPx: 0 } : null,
    isAiSectionActive: section.value === 'ai',
  }),
);
let keyboardFrame: number | null = null;
let focusedTextEntry = false;

watch(section, (next) => {
  if (next !== 'ai') {
    nativeAiKeyboardOpen.value = false;
    aiWorkspaceConnected.value = false;
  }
});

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
let backInFlight = false;
let disposed = false;

function listenForAndroidBack(): void {
  const host = (window as Window & { Capacitor?: MobileCapacitor }).Capacitor;
  if (!host?.isNativePlatform?.() || host.getPlatform?.() !== 'android') return;
  backSubscription = host.Plugins?.App?.addListener('backButton', ({ canGoBack }) => {
    if (disposed || backInFlight) return;
    // Reka UI handles Escape on the top layer only. Respect its close veto:
    // even when the dialog stays open, this press must never pop the route.
    if (document.querySelector('[data-dismissable-layer]:not([data-state="closed"])')) {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
      return;
    }
    if (section.value === 'ai' && aiGuideRef.value?.handleBack) {
      backInFlight = true;
      void Promise.resolve(aiGuideRef.value.handleBack())
        .then((handled) => {
          if (!disposed && !handled && canGoBack) router.back();
        })
        .catch(() => {
          if (!disposed && canGoBack) router.back();
        })
        .finally(() => {
          backInFlight = false;
        });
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
 * 业务入口当前是否停在根页。模块页上重按「业务」回到业务 Home
 * （规格 §2「重按业务回 Home」/ §4「模块根回 Home」）；已在根页时重按不动。
 */
const atSectionRoot = computed(() => {
  if (section.value !== 'business') return true;
  return isMobileBusinessRoot(route.path);
});

async function selectSection(next: MobileShellSection): Promise<void> {
  if (next === 'ai' && section.value === 'ai' && aiWorkspaceConnected.value) {
    await aiGuideRef.value?.openConnectionManager?.();
    return;
  }
  if (!shouldNavigateMobileSection(section.value, next, { atSectionRoot: atSectionRoot.value })) {
    return;
  }
  const target = mobileSectionLocation(next);
  // Unified leave protocol: busy / dirty-cancel keeps URL, selection and the
  // in-progress edit untouched. Route guards still run on the navigation, and
  // a rejected guard keeps the committed URL (and therefore selection) as is.
  // 窄屏业务壳没有桌面 Tab，surface 由调用方显式声明。
  await navigateBusinessSurface(router, target, t, true, { surface: 'business' });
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
        <MobileBusinessHome v-if="section === 'business'" />
        <MobileMePage v-else-if="section === 'me'" />
        <component :is="browserT3" v-else-if="browserT3" inline />
        <!-- AI 段是整页连接引导 / 独立 T3 Code 原生 WebView 工作区（#1690 C-a-3c-4）。 -->
        <MobileAiGuidePage
          v-else
          ref="aiGuideRef"
          @update:native-keyboard-open="nativeAiKeyboardOpen = $event"
          @update:workspace-connected="aiWorkspaceConnected = $event"
        />
      </div>
    </div>

    <nav
      v-show="!effectiveKeyboardOpen"
      class="grid shrink-0 grid-cols-3 border-t border-border bg-background"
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
