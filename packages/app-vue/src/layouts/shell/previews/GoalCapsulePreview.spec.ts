import { installGoalUiHost } from '../../../di/goal-ui-host';
/** @vitest-environment jsdom */
import { computed, nextTick, ref } from 'vue';
import { mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import GoalCapsulePreview from './GoalCapsulePreview.vue';

const goalProgressRef = ref<
  Array<{
    id: string;
    name: string;
    progress: number;
    status: 'Planned' | 'InProgress';
    target: { kind: 'day'; date: string } | null;
    keyResultCount: number;
  }>
>([]);
const activeGoalsRef = ref(0);
const isLoadingRef = ref(false);
const errorRef = ref<string | null>(null);
const ensureGoalSummary = vi.fn().mockResolvedValue(undefined);
const refreshGoalSummary = vi.fn().mockResolvedValue(undefined);

vi.mock('@memoflow/goal-ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@memoflow/goal-ui')>();
  return {
    ...actual,
    useGoalHomeSummary: () => ({
      goals: computed(() => goalProgressRef.value),
      activeCount: computed(() => activeGoalsRef.value),
      isLoading: computed(() => isLoadingRef.value),
      error: computed(() => errorRef.value),
      ensure: ensureGoalSummary,
      refresh: refreshGoalSummary,
    }),
  };
});

const i18n = createI18n({
  legacy: false,
  locale: 'en-US',
  messages: {
    'en-US': {
      nav: { capsule: { goal: 'Goal' } },
      shell: {
        enterModule: 'Enter',
        preview: { goalEmpty: 'No active goals' },
        goalWorkspace: {
          attention: 'Needs attention',
          viewAll: 'View all goals',
        },
      },
      common: { retry: 'Retry' },
      goal: {
        capsule: {
          target: 'Target',
          keyResults: 'Key results',
        },
      },
    },
  },
});

function mountPreview() {
  return mount(GoalCapsulePreview, { global: { plugins: [i18n] } });
}

describe('GoalCapsulePreview', () => {
  afterEach(() => {
    goalProgressRef.value = [];
    activeGoalsRef.value = 0;
    isLoadingRef.value = false;
    errorRef.value = null;
    vi.clearAllMocks();
  });

  it('loads the Goal owner summary on mount and renders items', async () => {
    goalProgressRef.value = [
      {
        id: 'g1',
        name: 'Ship V2',
        progress: 40,
        status: 'InProgress',
        target: { kind: 'day', date: '2026-10-02' },
        keyResultCount: 10,
        completedKeyResultCount: 1,
        keyResults: [
          { id: 'kr-1', title: 'Ship API', progress: 100, isCompleted: true },
          { id: 'kr-2', title: 'Finish UI polish', progress: 40, isCompleted: false },
          { id: 'kr-3', title: 'Write docs', progress: 0, isCompleted: false },
          { id: 'kr-4', title: 'Add tests', progress: 20, isCompleted: false },
          { id: 'kr-5', title: 'QA pass', progress: 0, isCompleted: false },
          { id: 'kr-6', title: 'Perf check', progress: 0, isCompleted: false },
          { id: 'kr-7', title: 'Release notes', progress: 0, isCompleted: false },
          { id: 'kr-8', title: 'Announce', progress: 0, isCompleted: false },
        ],
      },
      {
        id: 'g2',
        name: 'Grow users',
        progress: 10,
        status: 'Planned',
        target: { kind: 'day', date: '2026-09-30' },
        keyResultCount: 2,
      },
      {
        id: 'g3',
        name: 'Someday',
        progress: 0,
        status: 'Planned',
        target: null,
        keyResultCount: 0,
      },
    ];
    activeGoalsRef.value = 3;
    const wrapper = mountPreview();
    await nextTick();
    expect(ensureGoalSummary).toHaveBeenCalled();
    expect(wrapper.find('[data-testid="goal-capsule-list"]').exists()).toBe(true);
    expect(wrapper.find('[data-capsule-preview-summary]').exists()).toBe(false);
    expect(wrapper.get('[data-capsule-preview-header]').text()).not.toContain('排序');
    expect(wrapper.find('[data-testid="goal-capsule-item-g1"]').exists()).toBe(true);
    expect(
      wrapper.findAll('[data-testid^="goal-capsule-item-"]')[0]?.attributes('data-testid'),
    ).toBe('goal-capsule-item-g2');
    expect(wrapper.get('[data-testid="goal-capsule-progress-g1"]').text()).toBe('40%');
    const target = wrapper.get('[data-testid="goal-capsule-target-g1"]');
    expect(target.text()).toBe('10/02');
    expect(target.attributes('aria-label')).toBe('Target 2026-10-02');
    const keyResults = wrapper.get('[data-testid="goal-capsule-kr-g1"]');
    expect(keyResults.text()).toBe('1/10');
    expect(keyResults.attributes('aria-label')).toBe('Key results 10');
    const krList = wrapper.get('[data-testid="goal-capsule-kr-list-g1"]');
    expect(krList.text()).toContain('Ship API');
    expect(krList.text()).toContain('Finish UI polish');
    expect(krList.text()).toContain('Write docs');
    expect(krList.text()).not.toContain('40%');
    expect(wrapper.get('[data-testid="goal-capsule-kr-more-g1"]').text()).toBe('+2 …');
    expect(wrapper.get('[data-testid="goal-capsule-item-g1"]').text()).not.toContain('key results');
    expect(wrapper.get('[data-testid="goal-capsule-item-g3"]').text()).toContain('Someday');
    expect(wrapper.get('[data-testid="goal-capsule-progress-g3"]').text()).toBe('0%');
    expect(wrapper.find('[data-testid="goal-capsule-target-g3"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="goal-capsule-kr-g3"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="goal-capsule-view-all"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('shows empty / loading / error states', async () => {
    isLoadingRef.value = true;
    let wrapper = mountPreview();
    await nextTick();
    expect(wrapper.find('[data-testid="goal-capsule-loading"]').exists()).toBe(true);
    wrapper.unmount();

    isLoadingRef.value = false;
    goalProgressRef.value = [];
    wrapper = mountPreview();
    await nextTick();
    expect(wrapper.find('[data-testid="goal-capsule-empty"]').exists()).toBe(true);
    wrapper.unmount();

    errorRef.value = 'boom';
    refreshGoalSummary.mockImplementationOnce(async () => {
      // error ref already set by mock state
    });
    wrapper = mountPreview();
    await nextTick();
    await nextTick();
    expect(wrapper.find('[data-testid="goal-capsule-error"]').exists()).toBe(true);
    await wrapper.get('[data-testid="goal-capsule-retry"]').trigger('click');
    expect(refreshGoalSummary).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });
});

installGoalUiHost();
