/** @vitest-environment happy-dom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import { nextTick } from 'vue';
import { mountPanoramaShell, type PanoramaHandle } from './app-shell-story-host';
import { createPanoramaFacts, createPanoramaPorts } from './capsule-panorama-fixtures';
import { keyboard } from '../../../shared/keyboard/runtime';

const containers: HTMLElement[] = [];
const handles: PanoramaHandle[] = [];

function mountHost(
  surface: 'desktop' | 'web' = 'desktop',
  density: 'full' | 'empty' | 'sparse' = 'full',
): Promise<PanoramaHandle> {
  const container = document.createElement('div');
  container.dataset.testid = 'panorama-test-container';
  document.body.append(container);
  containers.push(container);
  return mountPanoramaShell({ container, density, surface, locale: 'zh-CN' }).then(
    async (handle) => {
      handles.push(handle);
      await flushPromises();
      await nextTick();
      return handle;
    },
  );
}

function previewContent(id: string): HTMLElement | null {
  return document.body.querySelector<HTMLElement>(`[data-capsule-preview-content="${id}"]`);
}

async function clickPreview(id: string): Promise<void> {
  const button = document.querySelector<HTMLButtonElement>(`[data-testid="capsule-preview-${id}"]`);
  expect(button).toBeTruthy();
  button!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
  await flushPromises();
  await nextTick();
  await flushPromises();
}

async function clickModule(id: string): Promise<void> {
  const button = document.querySelector<HTMLButtonElement>(`[data-testid="capsule-nav-${id}"]`);
  expect(button).toBeTruthy();
  button!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
  await flushPromises();
  await nextTick();
  await flushPromises();
}

afterEach(async () => {
  for (const handle of handles.splice(0)) {
    await handle.unmount();
  }
  for (const container of containers.splice(0)) container.remove();
  keyboard.closePreview();
});

describe('AppShell panorama fixtures', () => {
  it('keeps at least eight attention items and lets a Task completion reduce the shared badge', async () => {
    const facts = createPanoramaFacts('full', Date.now());
    const ports = createPanoramaPorts(facts, { onOwnerFactChanged: () => {} });

    const before = await ports.notification.getAttentionCount();
    expect(before.ok).toBe(true);
    if (!before.ok) return;
    expect(before.data.count).toBeGreaterThanOrEqual(8);

    const taskOwner = facts.notifications.find(
      (item) => item.needsAttention && item.owner?.type === 'task',
    );
    expect(taskOwner).toBeTruthy();
    const ownedAttentionBefore = facts.notifications.filter(
      (item) =>
        item.needsAttention &&
        item.owner?.type === 'task' &&
        item.owner.id === taskOwner!.owner!.id,
    ).length;
    const completed = await ports.task.completeOccurrence(taskOwner!.owner!.id);
    expect(completed.ok).toBe(true);

    const after = await ports.notification.getAttentionCount();
    expect(after.ok).toBe(true);
    if (!after.ok) return;
    expect(after.data.count).toBe(before.data.count - ownedAttentionBefore);
    expect(facts.notifications.find((item) => item.id === taskOwner!.id)?.needsAttention).toBe(
      false,
    );
  });

  it('serves five Goal home summaries from the same owner facts', async () => {
    const facts = createPanoramaFacts('full', Date.now());
    const ports = createPanoramaPorts(facts, { onOwnerFactChanged: () => {} });

    const summary = await ports.goal.getHomeSummary();
    expect(summary.ok).toBe(true);
    if (!summary.ok) return;
    expect(summary.data.goals).toHaveLength(5);
    expect(summary.data.activeCount).toBeGreaterThan(summary.data.goals.length);
    expect(summary.data.goals.map((item) => item.name)).toEqual(
      facts.goals.slice(0, 5).map((item) => item.name),
    );
  });
});

describe('AppShell panorama host', () => {
  it('preserves chat and business instances while entering and leaving business focus', async () => {
    await mountHost();
    const chat = document.querySelector('[data-testid="ai-chat-view"]');
    const business = document.querySelector('[data-testid="business-panel"]');
    const column = document.querySelector<HTMLElement>('[data-testid="shell-ai-column"]')!;
    const panel = document.querySelector<HTMLElement>('[data-testid="shell-business-pane-host"]')!;
    const toggle = document.querySelector<HTMLButtonElement>(
      '[data-testid="business-panel-focus-toggle"]',
    )!;
    toggle.click();
    await flushPromises();
    expect(column.getAttribute('aria-hidden')).toBe('true');
    expect(column.hasAttribute('inert')).toBe(true);
    expect(panel.style.width).toBe('100%');
    expect(document.querySelector('[data-testid="ai-chat-view"]')).toBe(chat);
    expect(document.querySelector('[data-testid="business-panel"]')).toBe(business);
    toggle.click();
    await flushPromises();
    expect(column.hasAttribute('aria-hidden')).toBe(false);
    expect(column.hasAttribute('inert')).toBe(false);
    expect(panel.style.width).not.toBe('100%');
    expect(document.querySelector('[data-testid="ai-chat-view"]')).toBe(chat);
  });

  it('opens transient conversation navigation without remounting chat or changing the business route', async () => {
    await mountHost();
    const chat = document.querySelector('[data-testid="ai-chat-view"]');
    const business = document.querySelector('[data-testid="shell-business-pane"]');
    const toggle = document.querySelector<HTMLButtonElement>(
      '[data-testid="shell-sidebar-toggle"]',
    )!;
    toggle.click();
    await flushPromises();
    expect(document.querySelector('[data-testid="conversation-sidebar"]')).toBeTruthy();
    expect(
      document.querySelector('[data-testid="shell-ai-column"] [data-testid="ai-chat-view"]'),
    ).toBe(chat);
    expect(document.querySelector('[data-testid="shell-business-pane"]')).toBe(business);
    expect(document.querySelector('[data-sidebar-presentation="docked"]')).toBeNull();
  });

  it('renders live module badges from the shared owner facts and tier colors', async () => {
    // The full fixture schedules tasks 12 minutes and 3 hours ahead. Keep
    // them inside the same business day, independent of when CI runs.
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-09-28T04:00:00Z'));
    try {
      await mountHost('desktop', 'full');

      await vi.waitFor(() => {
        expect(document.querySelector('[data-testid="capsule-badge-goal"]')).toBeTruthy();
        expect(document.querySelector('[data-testid="capsule-badge-task"]')).toBeTruthy();
        expect(document.querySelector('[data-testid="capsule-badge-routine"]')).toBeTruthy();
        expect(document.querySelector('[data-testid="capsule-badge-note"]')).toBeTruthy();
      });

      const goal = document.querySelector<HTMLElement>('[data-testid="capsule-badge-goal"]')!;
      expect(goal.textContent?.trim()).toBe('7');
      expect(goal.className).toContain('text-warning');

      const task = document.querySelector<HTMLElement>('[data-testid="capsule-badge-task"]')!;
      expect(Number(task.textContent?.trim())).toBeGreaterThanOrEqual(2);
      expect(task.className).toContain('text-success');

      const routine = document.querySelector<HTMLElement>('[data-testid="capsule-badge-routine"]')!;
      expect(routine.textContent?.trim()).toBe('1');
      expect(routine.className).toContain('text-success');

      const note = document.querySelector<HTMLElement>('[data-testid="capsule-badge-note"]')!;
      expect(note.textContent?.trim()).toBe('5');
      expect(note.className).toContain('text-primary');

      expect(document.querySelector('[data-testid="capsule-badge-schedule"]')).toBeTruthy();
    } finally {
      clock.mockRestore();
    }
  });

  it('mounts the real shell with six capsules, sidebar, chat and business panel', async () => {
    await mountHost();

    expect(document.querySelector('[data-testid="app-shell"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="window-header"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="shell-sidebar-pane"]')).toBeNull();
    expect(document.querySelector('[data-testid="conversation-sidebar-resizer"]')).toBeNull();
    expect(
      document.querySelector('[data-testid="window-header"] [data-testid="shell-account-card"]'),
    ).toBeTruthy();
    expect(document.querySelector('[data-testid="shell-ai-column"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="shell-business-pane"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="today-overview-panel"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="business-panel"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="ai-chat-view"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="ai-composer-surface"]')).toBeTruthy();

    for (const id of ['goal', 'task', 'routine', 'note', 'schedule', 'notification']) {
      expect(document.querySelector(`[data-testid="capsule-preview-${id}"]`)).toBeTruthy();
      expect(document.querySelector(`[data-testid="capsule-nav-${id}"]`)).toBeTruthy();
    }

    expect(document.querySelectorAll('[data-capsule-preview-content]')).toHaveLength(0);
  });

  it('opens every real preview through its arrow with the designed width budget and body portal', async () => {
    await mountHost();

    const expectations = [
      ['goal', 'goal-capsule-preview', 'w-[448px]'],
      ['task', 'task-capsule-preview', 'w-[480px]'],
      ['routine', 'routine-capsule-preview', 'w-[448px]'],
      ['note', 'note-capsule-preview', 'w-[480px]'],
      ['schedule', 'schedule-capsule-preview', 'w-[480px]'],
      ['notification', 'notification-capsule-preview', 'w-[480px]'],
    ] as const;

    for (const [id, previewTestId, widthClass] of expectations) {
      await clickPreview(id);
      const content = previewContent(id);
      expect(content, `${id} preview should portal to document.body`).toBeTruthy();
      expect(content!.classList.contains(widthClass), `${id} width class`).toBe(true);
      expect(content!.style.maxHeight).toContain('--reka-popover-content-available-height');
      expect(content!.style.maxHeight).toContain('- 8px');
      expect(document.querySelector(`[data-testid="${previewTestId}"]`)).toBeTruthy();
      expect(document.querySelectorAll('[data-capsule-preview-content]')).toHaveLength(1);

      await clickPreview(id);
      expect(previewContent(id)).toBeNull();
    }
  });

  it('keeps one pinned preview at a time and closes it with Escape', async () => {
    await mountHost();

    await clickPreview('goal');
    expect(previewContent('goal')).toBeTruthy();

    await clickPreview('task');
    expect(previewContent('task')).toBeTruthy();
    expect(previewContent('goal')).toBeNull();
    expect(document.querySelectorAll('[data-capsule-preview-content]')).toHaveLength(1);

    document.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        code: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    );
    await flushPromises();
    await nextTick();

    expect(previewContent('task')).toBeNull();
    expect(keyboard.preview.value).toBeNull();
  });

  it('navigates a capsule main button into the real shell tab and lightweight business route', async () => {
    const handle = await mountHost();

    await clickModule('goal');
    expect(handle.router.currentRoute.value.path).toBe('/goals');
    expect(handle.store.panelSurface).toBe('business');
    expect(document.querySelector('[data-testid="panorama-route-goal"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="business-panel-tab-list"]')).toBeTruthy();

    await clickModule('notification');
    expect(handle.router.currentRoute.value.path).toBe('/notifications');
    expect(document.querySelector('[data-testid="panorama-route-notification"]')).toBeTruthy();

    await clickModule('schedule');
    expect(handle.router.currentRoute.value.path).toBe('/schedule');
    expect(document.querySelector('[data-testid="panorama-route-schedule"]')).toBeTruthy();
  });

  it('unmounts the isolated application, its portals and the controlled Desktop bridge', async () => {
    const handle = await mountHost('desktop');
    expect(typeof (window as { electronAPI?: { invoke?: unknown } }).electronAPI?.invoke).toBe(
      'function',
    );

    await clickPreview('goal');
    expect(previewContent('goal')).toBeTruthy();

    await handle.unmount();

    expect(document.querySelector('[data-testid="app-shell"]')).toBeNull();
    expect(previewContent('goal')).toBeNull();
    expect(document.querySelectorAll('[data-capsule-preview-content]')).toHaveLength(0);
    expect((window as { electronAPI?: unknown }).electronAPI).toBeUndefined();
  });

  it('keeps the Web capability branch without a Desktop bridge', async () => {
    await mountHost('web');

    expect((window as { electronAPI?: unknown }).electronAPI).toBeUndefined();
    await clickPreview('note');
    expect(previewContent('note')?.textContent).toContain('工作区变更仅在桌面端可用');
  });
});
