import { ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { beforeEach, expect, it, vi } from 'vitest';
import TaskQuickSurface from './TaskQuickSurface.vue';
import TaskCompletionMeasurementDialog from './dialogs/TaskCompletionMeasurementDialog.vue';
import TaskOccurrenceCompactList from './TaskOccurrenceCompactList.vue';
import { instance, template } from './task-quick-test-fixtures';
import { buildQuickTaskRequest } from '../utils/quick-task-request';
import { createTaskUiHost } from '@task-ui-test-host/di/task-ui-host';

const taskHost = createTaskUiHost();

const { createPlanSafe } = vi.hoisted(() => ({ createPlanSafe: vi.fn() }));
vi.mock('../composables/useTaskPlanMutations', () => ({
  useTaskPlanMutations: () => ({ createPlanSafe, isSaving: ref(false) }),
}));
const operations = {
  completeOccurrence: vi.fn(),
  uncompleteOccurrence: vi.fn(),
  markOccurrenceMissed: vi.fn(),
  skipOccurrence: vi.fn(),
  setOccurrenceChecklistItem: vi.fn(),
};
function surface(props = {}) {
  return mount(TaskQuickSurface, {
    props: {
      title: 'Tasks',
      subtitle: 'Today',
      occurrences: [instance()],
      templates: [template],
      operations,
      ...props,
    },
    global: {
      plugins: [createI18n({ legacy: false, locale: 'en', messages: {} })],
      stubs: { TaskOccurrenceCompactList: true, TaskCompletionMeasurementDialog: true },
    },
  });
}
beforeEach(() => vi.resetAllMocks());
it('renders summary, progress and sorted rows, with optional summary/footer', async () => {
  vi.useFakeTimers();
  try {
    const w = surface();
    expect(w.text()).toContain('Tasks');
    expect(w.text()).toContain('Today');
    expect(w.get('[data-testid="task-quick-count"]').text()).toBe('0 / 1');
    const progress = w.get('[data-testid="task-quick-progress"]');
    expect(progress.attributes('data-progress')).toBe('0');
    expect(progress.attributes('style')).toContain('clip-path: inset(0 100% 0 0)');
    await w.setProps({
      occurrences: [
        instance({ status: 'Completed' }),
        instance({ id: 'second' as ReturnType<typeof instance>['id'] }),
      ],
    });
    const halfway = w.get('[data-testid="task-quick-progress"]');
    expect(halfway.attributes('style')).toContain('clip-path: inset(0 50% 0 0)');
    expect(halfway.attributes('style')).not.toContain('box-shadow');
    expect(halfway.attributes('style')).not.toContain('filter');
    expect(
      w.get('[data-testid="task-quick-progress-track"]').attributes('style') ?? '',
    ).not.toContain('filter');
    expect(halfway.attributes('data-progress')).toBe('50');
    const listDuringStrike = w.getComponent(TaskOccurrenceCompactList);
    expect(listDuringStrike.props('rows')[0].occurrence.id).toBe('occurrence-1');
    expect(listDuringStrike.props('getCompletionPhase')?.('occurrence-1')).toBe('strikethrough');
    vi.advanceTimersByTime(520);
    await flushPromises();
    expect(
      w.getComponent(TaskOccurrenceCompactList).props('getCompletionPhase')?.('occurrence-1'),
    ).toBe('leaving');
    vi.advanceTimersByTime(240);
    await flushPromises();
    expect(w.getComponent(TaskOccurrenceCompactList).props('rows')[0].occurrence.id).toBe('second');
    await w.get('[data-testid="task-quick-view-all"]').trigger('click');
    expect(w.emitted('view-all')).toEqual([[]]);
    // 查看全部 lives in the header right cluster beside the count, not in a footer.
    const viewAll = w.get('[data-testid="task-quick-view-all"]').element;
    const header = w.get('[data-capsule-preview-header]').element;
    const count = w.get('[data-testid="task-quick-count"]').element;
    expect(header.contains(viewAll)).toBe(true);
    const summary = count.closest('[data-capsule-preview-summary]');
    expect(summary?.parentElement?.contains(viewAll)).toBe(true);
    // Still the next sibling of the summary badge (查看全部 → 完成 / 总数).
    expect(summary?.nextElementSibling?.contains(viewAll)).toBe(true);
    expect(w.find('[data-capsule-preview-footer]').exists()).toBe(false);
    await w.setProps({ summary: false, viewAll: false });
    expect(w.find('[data-testid="task-quick-count"]').exists()).toBe(false);
    expect(w.find('[data-testid="task-quick-progress"]').exists()).toBe(false);
    expect(w.find('[data-testid="task-quick-view-all"]').exists()).toBe(false);
    expect(w.find('input').exists()).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});
it.each([
  [1, '33'],
  [2, '67'],
  [3, '100'],
] as const)('exposes integer progress for %i of 3 completed occurrences', (completed, progress) => {
  const w = surface({
    occurrences: Array.from({ length: 3 }, (_, index) =>
      instance({
        id: `occurrence-${index}` as ReturnType<typeof instance>['id'],
        status: index < completed ? 'Completed' : 'Pending',
      }),
    ),
  });
  expect(w.get('[data-testid="task-quick-count"]').text()).toBe(`${completed} / 3`);
  const progressElement = w.get('[data-testid="task-quick-progress"]');
  expect(progressElement.attributes('data-progress')).toBe(progress);
  const style = progressElement.attributes('style') ?? '';
  expect(style).toContain(`clip-path: inset(0 ${100 - Number(progress)}% 0 0)`);
  expect(style).not.toContain('box-shadow');
  const trackStyle = w.get('[data-testid="task-quick-progress-track"]').attributes('style') ?? '';
  if (progress === '100') {
    expect(trackStyle).toContain(
      'filter: drop-shadow(0 0 6px hsl(var(--progress-fill-end) / 0.55))',
    );
  } else {
    expect(trackStyle).not.toContain('filter');
  }
});
it('measures progress against actionable occurrences only, excluding Missed and Skipped', () => {
  const w = surface({
    occurrences: [
      instance({ id: 'o-completed' as ReturnType<typeof instance>['id'], status: 'Completed' }),
      instance({ id: 'o-pending' as ReturnType<typeof instance>['id'], status: 'Pending' }),
      instance({ id: 'o-missed' as ReturnType<typeof instance>['id'], status: 'Missed' }),
      instance({ id: 'o-skipped' as ReturnType<typeof instance>['id'], status: 'Skipped' }),
    ],
  });
  expect(w.get('[data-testid="task-quick-count"]').text()).toBe('1 / 2');
  expect(w.get('[data-testid="task-quick-progress"]').attributes('data-progress')).toBe('50');
});
it('counts the #910 observation scenario as 2/6 instead of 2/7 when one occurrence is Missed', () => {
  const w = surface({
    occurrences: [
      instance({ id: 's-1' as ReturnType<typeof instance>['id'], status: 'Completed' }),
      instance({ id: 's-2' as ReturnType<typeof instance>['id'], status: 'Completed' }),
      instance({ id: 's-3' as ReturnType<typeof instance>['id'], status: 'Pending' }),
      instance({ id: 's-4' as ReturnType<typeof instance>['id'], status: 'Pending' }),
      instance({ id: 's-5' as ReturnType<typeof instance>['id'], status: 'Pending' }),
      instance({ id: 's-6' as ReturnType<typeof instance>['id'], status: 'Pending' }),
      instance({ id: 's-7' as ReturnType<typeof instance>['id'], status: 'Missed' }),
    ],
  });
  expect(w.get('[data-testid="task-quick-count"]').text()).toBe('2 / 6');
  expect(w.get('[data-testid="task-quick-progress"]').attributes('data-progress')).toBe('33');
});
it('reaches 100% when every actionable occurrence is completed and only a Missed one remains', () => {
  const w = surface({
    occurrences: [
      instance({ id: 'f-1' as ReturnType<typeof instance>['id'], status: 'Completed' }),
      instance({ id: 'f-2' as ReturnType<typeof instance>['id'], status: 'Completed' }),
      instance({ id: 'f-3' as ReturnType<typeof instance>['id'], status: 'Missed' }),
    ],
  });
  expect(w.get('[data-testid="task-quick-count"]').text()).toBe('2 / 2');
  const progressElement = w.get('[data-testid="task-quick-progress"]');
  expect(progressElement.attributes('data-progress')).toBe('100');
  const trackStyle = w.get('[data-testid="task-quick-progress-track"]').attributes('style') ?? '';
  expect(trackStyle).toContain('filter: drop-shadow(0 0 6px hsl(var(--progress-fill-end) / 0.55))');
});
it('pins the zero-actionable boundary: all Missed renders 0/0 and 0% with no NaN', () => {
  const w = surface({
    occurrences: [
      instance({ id: 'z-1' as ReturnType<typeof instance>['id'], status: 'Missed' }),
      instance({ id: 'z-2' as ReturnType<typeof instance>['id'], status: 'Skipped' }),
    ],
  });
  expect(w.get('[data-testid="task-quick-count"]').text()).toBe('0 / 0');
  const progressElement = w.get('[data-testid="task-quick-progress"]');
  expect(progressElement.attributes('data-progress')).toBe('0');
  expect(w.text()).not.toContain('NaN');
});
it('handles loading, error/retry, empty and stale rows', async () => {
  const w = surface({ occurrences: [], loading: true });
  expect(w.find('[data-testid="task-quick-loading"]').exists()).toBe(true);
  await w.setProps({ loading: false, error: 'Failed' });
  await w.get('[data-testid="task-quick-error"] button').trigger('click');
  expect(w.emitted('retry')).toEqual([[]]);
  await w.setProps({ error: null });
  expect(w.find('[data-testid="task-quick-empty"]').exists()).toBe(true);
  await w.setProps({ loading: true, occurrences: [instance()] });
  expect(w.findComponent(TaskOccurrenceCompactList).exists()).toBe(true);
});
it('uses canonical quick capture, retains failed drafts and announces success', async () => {
  const w = surface({ quickCreate: true });
  await w.get('[data-testid="task-quick-quick-task"]').trigger('click');
  await w.get('input').setValue('  Review  ');
  createPlanSafe.mockResolvedValueOnce(null);
  await w.get('form').trigger('submit');
  await flushPromises();
  expect(createPlanSafe).toHaveBeenCalledWith(buildQuickTaskRequest('Review', taskHost), 'quick');
  expect(w.get('input').element.value).toBe('  Review  ');
  expect(w.emitted('created')).toBeUndefined();
  createPlanSafe.mockResolvedValueOnce({});
  await w.get('form').trigger('submit');
  await flushPromises();
  expect(w.emitted('created')).toEqual([[]]);
  expect(w.find('form').exists()).toBe(false);
});
it('routes list actions through the coordinator and emits completed only on success', async () => {
  const w = surface();
  const list = w.getComponent(TaskOccurrenceCompactList);
  operations.completeOccurrence.mockResolvedValueOnce(null);
  list.vm.$emit('complete', 'one');
  await flushPromises();
  expect(w.emitted('completed')).toBeUndefined();
  const result = instance({ status: 'Completed' });
  operations.completeOccurrence.mockResolvedValueOnce(result);
  list.vm.$emit('complete', 'one');
  await flushPromises();
  expect(w.emitted('completed')).toEqual([[result]]);
  for (const [event, command] of [
    ['uncomplete', operations.uncompleteOccurrence],
    ['missed', operations.markOccurrenceMissed],
    ['skip', operations.skipOccurrence],
  ] as const) {
    list.vm.$emit(event, 'one');
    await flushPromises();
    expect(command).toHaveBeenCalledWith('one');
  }
  list.vm.$emit('checklist-change', 'one', 'step', true, 7);
  await flushPromises();
  expect(operations.setOccurrenceChecklistItem).toHaveBeenCalledWith('one', {
    definitionId: 'step',
    completed: true,
    expectedVersion: 7,
  });
  list.vm.$emit('open-plan', 'plan');
  expect(w.emitted('open-plan')).toEqual([['plan']]);
});

it('passes the active occurrence identity while guarding concurrent surface actions', async () => {
  let resolve!: (value: ReturnType<typeof instance>) => void;
  operations.completeOccurrence.mockReturnValueOnce(
    new Promise<ReturnType<typeof instance>>((done) => {
      resolve = done;
    }),
  );
  const w = surface({
    occurrences: [instance(), instance({ id: 'second' as ReturnType<typeof instance>['id'] })],
  });
  const list = w.getComponent(TaskOccurrenceCompactList);
  expect(list.props('busyOccurrenceId')).toBeNull();
  list.vm.$emit('complete', 'occurrence-1');
  await flushPromises();
  expect(list.props('busyOccurrenceId')).toBe('occurrence-1');
  list.vm.$emit('skip', 'second');
  await flushPromises();
  expect(operations.skipOccurrence).not.toHaveBeenCalled();
  resolve(instance({ status: 'Completed' }));
  await flushPromises();
  expect(list.props('busyOccurrenceId')).toBeNull();
});

it('Quick Surface resolves Prompt from its current Plan and routes measured/complete-only success', async () => {
  const plan = {
    ...template,
    goalBinding: {
      goalId: 'goal' as never,
      keyResultId: 'kr' as never,
      contribution: null,
      progressRule: {
        mode: 'Prompt' as const,
        trigger: 'EachCompletion' as const,
        suggestedValue: -2,
      },
    },
  };
  const w = surface({ templates: [plan] });
  const list = w.getComponent(TaskOccurrenceCompactList);
  list.vm.$emit('complete', 'occurrence-1');
  await flushPromises();
  const dialog = w.getComponent(TaskCompletionMeasurementDialog);
  const coordinator = dialog.props('coordinator');
  expect(coordinator.pendingMeasurement.value).toEqual({
    occurrenceId: 'occurrence-1',
    goalId: 'goal',
    keyResultId: 'kr',
    suggestedValue: -2,
  });
  expect(operations.completeOccurrence).not.toHaveBeenCalled();
  const result = instance({ status: 'Completed' });
  operations.completeOccurrence.mockResolvedValue(result);
  await coordinator.submitMeasurement(0, 'actual');
  dialog.vm.$emit('completed', result);
  expect(operations.completeOccurrence).toHaveBeenLastCalledWith('occurrence-1', {
    goalMeasurement: { value: 0, note: 'actual' },
  });
  expect(w.emitted('completed')).toEqual([[result]]);
  list.vm.$emit('uncomplete', 'occurrence-1');
  await flushPromises();
  list.vm.$emit('complete', 'occurrence-1');
  await flushPromises();
  expect(coordinator.pendingMeasurement.value).not.toBeNull();
  await coordinator.completeWithoutMeasurement();
  expect(operations.completeOccurrence).toHaveBeenLastCalledWith('occurrence-1');
  w.unmount();
});

it('keeps cached rows on refresh failure and warns about missing plan details', () => {
  const w = surface({ error: 'Refresh failed', templates: [] });
  expect(w.find('[data-testid="task-quick-list"]').exists()).toBe(true);
  expect(w.text()).toContain('Refresh failed');
  expect(w.find('[data-testid="task-quick-empty"]').exists()).toBe(false);
});
