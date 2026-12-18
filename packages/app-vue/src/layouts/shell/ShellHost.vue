<script setup lang="ts">
/**
 * Authenticated shell entry（Issue #1685 slice 1）。
 *
 * 在桌面壳 setup 之前决定挂哪一个壳，任何时刻只挂一个：
 * - 非 Desktop 且视口 < 768 CSS px → MobileShell（浏览器与 Capacitor 共用）；
 * - Electron 任意宽度、Web ≥ 768 → 原 AppShell（800/1024 自动聚焦与宽屏多 Tab 语义不变）。
 *
 * 因为 AppShell 在手机上根本不 mounted，`useShellRouterSync` 不会恢复旧 Tab、
 * 不会写 `useAppShellStore`，也不会把根路由改写成上次的业务地址。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import AppShell from './AppShell.vue';
import MobileShell from './MobileShell.vue';
import { shouldUseMobileShell, withoutMobileSectionQuery } from './shell-fork';
import { hasDesktopAuthApi } from '../../shared/utils/desktop-auth-recovery';
import { useAppShellStore } from './useAppShellStore';

type ShellKind = 'desktop' | 'mobile';

const router = useRouter();
const store = useAppShellStore();

const isDesktopHost = typeof window !== 'undefined' && hasDesktopAuthApi(window);
const viewportWidth = ref(typeof window === 'undefined' ? 1280 : window.innerWidth);
const targetShell = computed<ShellKind>(() =>
  shouldUseMobileShell({ isDesktop: isDesktopHost, viewportWidth: viewportWidth.value })
    ? 'mobile'
    : 'desktop',
);

/**
 * 编辑未完成或正在过渡时不换壳：换壳会卸载当前视图，未提交的草稿随之丢失。
 * 复用壳已有的 surface 状态（dirty = 编辑器有未提交改动，busy = 过渡中），
 * 等它回到 clean 再完成这次换壳，不新增第二套脏状态。
 */
const swapDeferred = computed(() => store.surfaceStatus !== 'clean');
const activeShell = ref<ShellKind>(targetShell.value);

let applying = false;

function syncViewport(): void {
  if (typeof window !== 'undefined') viewportWidth.value = window.innerWidth;
}

async function applyShell(): Promise<void> {
  if (applying) return;
  const next = targetShell.value;
  if (next === activeShell.value || swapDeferred.value) return;

  applying = true;
  try {
    if (next === 'desktop') {
      // 转宽：只清理手机专用参数，业务 URL 本身交还原壳；宽屏原链接行为不变。
      const current = router.currentRoute.value;
      const cleaned = withoutMobileSectionQuery(current.query);
      if (cleaned) {
        await router
          .replace({ path: current.path, query: cleaned, hash: current.hash })
          .catch(() => {});
      }
    }
    // 期间视口又变回去或出现了新的未提交编辑，保持当前壳，交给新的遍历。
    if (targetShell.value !== next || swapDeferred.value) return;
    activeShell.value = next;
  } finally {
    applying = false;
  }
  if (targetShell.value !== activeShell.value && !swapDeferred.value) void applyShell();
}

watch([targetShell, swapDeferred], () => void applyShell());

onMounted(() => {
  syncViewport();
  window.addEventListener('resize', syncViewport);
});

onBeforeUnmount(() => window.removeEventListener('resize', syncViewport));
</script>

<template>
  <AppShell v-if="activeShell === 'desktop'" />
  <MobileShell v-else />
</template>
