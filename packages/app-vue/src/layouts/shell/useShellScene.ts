/**
 * Shell scene derivation (Phase 0 / 诊断 UI-007 + UI 重构 V2 §1.1)
 *
 * AppShell 的场景派生：STATE A/B/C
 * 与 workspace chrome 度量。保持为纯派生 + 无生命周期，由 AppShell 决定
 * 挂载/监听时序。
 */
import { computed, ref, type Ref } from 'vue';
import type { ShellLayout } from './useAppShellStore';
import { resolveWorkspaceChromeMetrics } from './panel-geometry';

export interface ShellSceneOptions {
  layout: Ref<ShellLayout>;
  rightPanelOpen: Ref<boolean>;
}

export function useShellScene(options: ShellSceneOptions) {
  const { layout, rightPanelOpen } = options;

  /** STATE A/B/C 派生（§1.1）。 */
  const shellState = computed<'chat' | 'split' | 'focus'>(() => {
    if (!rightPanelOpen.value) return 'chat';
    return layout.value === 'focus' ? 'focus' : 'split';
  });

  const effectiveViewportWidth = ref(typeof window === 'undefined' ? 1280 : window.innerWidth);
  const workspaceChromeStyle = computed(() => {
    const { inset, gap } = resolveWorkspaceChromeMetrics(effectiveViewportWidth.value);
    return {
      '--workspace-edge-inset': `${inset}px`,
      '--workspace-sidebar-gap': `${gap}px`,
    };
  });
  return {
    shellState,
    effectiveViewportWidth,
    workspaceChromeStyle,
  };
}
