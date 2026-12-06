import { describe, expect, it } from 'vitest';
import { createPinia, setActivePinia, storeToRefs } from 'pinia';
import { useAppShellStore } from './useAppShellStore';
import { useShellScene } from './useShellScene';

describe('two-pane conversation navigation', () => {
  it('ignores legacy docked preferences and never reserves a third column', () => {
    setActivePinia(createPinia());
    const store = useAppShellStore();
    store.sidebarCollapsed = false;
    store.sidebarWidth = 480;
    const refs = storeToRefs(store);
    const scene = useShellScene({ store, ...refs });
    for (const width of [1440, 1024, 768]) {
      scene.effectiveViewportWidth.value = width;
      expect(scene.sidebarPresentation.value).toBe('overlay');
      expect(scene.showDockedSidebar.value).toBe(false);
      expect(scene.overlaySidebarOpen.value).toBe(false);
    }
    scene.handleShellSidebarToggle();
    expect(scene.overlaySidebarOpen.value).toBe(true);
    expect(store.sidebarWidth).toBe(480);
    scene.closeOverlaySidebar();
    expect(scene.overlaySidebarOpen.value).toBe(false);
  });
});
