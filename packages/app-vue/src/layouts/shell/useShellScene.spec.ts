import { describe, expect, it } from 'vitest';
import { createPinia, setActivePinia, storeToRefs } from 'pinia';
import { useAppShellStore } from './useAppShellStore';
import { useShellScene } from './useShellScene';

describe('workspace scene', () => {
  it('keeps the workspace modes independent of legacy sidebar preferences', () => {
    setActivePinia(createPinia());
    const store = useAppShellStore();
    store.sidebarCollapsed = false;
    store.sidebarWidth = 480;
    const refs = storeToRefs(store);
    const scene = useShellScene(refs);
    store.rightPanelOpen = false;
    expect(scene.shellState.value).toBe('chat');
    store.rightPanelOpen = true;
    store.layout = 'split';
    expect(scene.shellState.value).toBe('split');
    store.layout = 'focus';
    expect(scene.shellState.value).toBe('focus');
  });
});
