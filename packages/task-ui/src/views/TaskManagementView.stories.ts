import type { Meta, StoryObj } from '@storybook/vue3-vite';
import { expect, userEvent, within } from 'storybook/test';
import { provide } from 'vue';
import type { TaskOccurrenceClientDTO } from '@memoflow/task-contracts';
import { GOAL_SERVICE_KEY, TASK_SERVICE_KEY } from '@task-ui-test-host/di/keys';
import type { IGoalService, ITaskService } from '@task-ui-test-host/di/types';
import TaskManagementView from './TaskManagementView.vue';
import {
  createStoryOccurrence,
  createStoryTaskPlan,
} from '../components/dialogs/task-story-fixtures';

type ManagementStoryParameters = {
  mode?: 'ready' | 'empty' | 'error' | 'loading' | 'overdue-only' | 'today-only';
};

function installManagementPorts(parameters: ManagementStoryParameters) {
  const mode = parameters.mode ?? 'ready';
  const plan = createStoryTaskPlan();
  const today = createStoryOccurrence({
    id: 'story-task-occurrence-today' as TaskOccurrenceClientDTO['id'],
    status: 'Pending',
    dueAt: Date.now() + 2 * 3_600_000,
    occurrenceKey: 'story-task-plan-1:today',
  });
  const overdue = createStoryOccurrence({
    id: 'story-task-occurrence-overdue' as TaskOccurrenceClientDTO['id'],
    status: 'InProgress',
    dueAt: Date.now() - 26 * 3_600_000,
    isOverdue: true,
    occurrenceKey: 'story-task-plan-1:overdue',
    scheduleSnapshot: {
      date: '2026-11-23' as TaskOccurrenceClientDTO['scheduleSnapshot']['date'],
      timing: { kind: 'At', time: '09:30' as never },
    },
  });

  provide(TASK_SERVICE_KEY, {
    listOccurrencesByDateRange: async () => {
      if (mode === 'loading') return new Promise(() => {});
      if (mode === 'error') throw new Error('Story double cannot reach the Task owner');
      if (mode === 'empty') return { ok: true, data: [] };
      if (mode === 'overdue-only') return { ok: true, data: [overdue] };
      if (mode === 'today-only') return { ok: true, data: [today] };
      return { ok: true, data: [overdue, today] };
    },
    getPlan: async () => ({ ok: true, data: plan }),
    listPlans: async () => ({ ok: true, data: { plans: [plan], total: 1 } }),
  } as unknown as ITaskService);
  provide(GOAL_SERVICE_KEY, {
    getGoal: async () => ({ ok: false, error: { code: 'NOT_FOUND', message: 'Story double' } }),
    getKeyResults: async () => ({
      ok: false,
      error: { code: 'NOT_FOUND', message: 'Story double' },
    }),
  } as unknown as IGoalService);
  return plan;
}

const meta = {
  title: 'Business/Task/TaskManagementView',
  component: TaskManagementView,
  tags: ['autodocs'],
  parameters: { layout: 'fullscreen' },
  render: (_args, { parameters }) => ({
    components: { TaskManagementView },
    setup() {
      installManagementPorts(parameters);
      return {};
    },
    template: `<div style="height: 980px" data-testid="task-management-story-surface">
      <TaskManagementView />
    </div>`,
  }),
} satisfies Meta<typeof TaskManagementView>;

export default meta;
type Story = StoryObj<typeof meta>;

export const TodayWithOverdue: Story = {};

/** Mixed list: the unresolved historical occurrence renders above Today, once. */
export const TodayOverdueOnly: Story = {
  parameters: { mode: 'overdue-only' },
};

/** No overdue rows: the overdue section must not render at all. */
export const TodayWithoutOverdue: Story = {
  parameters: { mode: 'today-only' },
};

/** Derived Overdue filter keeps the unresolved history and hides today-only rows. */
export const TodayOverdueFilter: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await userEvent.click(await canvas.findByTestId('task-status-filter'));
    await userEvent.click(await canvas.findByTestId('task-status-filter-overdue'));
    const overdueGroup = await canvas.findByTestId('task-occurrence-group-overdue');
    await expect(overdueGroup).toHaveTextContent('Morning focus block');
    await expect(canvas.queryByTestId('task-occurrence-group-today')).toBeNull();
  },
};

export const TodayEmpty: Story = {
  parameters: { mode: 'empty' },
};

export const LoadFailure: Story = {
  parameters: { mode: 'error' },
};

export const Loading: Story = {
  parameters: { mode: 'loading' },
};

export const PlansSurface: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await userEvent.click(await canvas.findByTestId('task-surface-trigger'));
    await userEvent.click(await canvas.findByTestId('task-surface-plans'));
    await expect(await canvas.findByTestId('task-plan-list')).toHaveTextContent(
      'Morning focus block',
    );
  },
};
