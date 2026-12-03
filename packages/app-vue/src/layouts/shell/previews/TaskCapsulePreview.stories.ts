import type { Meta, StoryObj } from '@storybook/vue3-vite';
import { provide } from 'vue';
import { within, userEvent } from 'storybook/test';
import type { TaskClientPort } from '@memoflow/task-client';
import {
  createMockTaskPlan,
  createMockTaskOccurrence,
} from '@memoflow/task-contracts/test-support/task.mock';
import { taskUiHost } from '../../../../../task-ui/src/task-ui-host';
import { useTaskStore } from '../../../../../task-ui/src/stores/task-store';
import TaskCapsulePreview from './TaskCapsulePreview.vue';

const meta = {
  title: 'Business/Task/TaskCapsulePreview',
  component: TaskCapsulePreview,
  parameters: { layout: 'fullscreen' },
  render: (_args, { parameters }) => ({
    components: { TaskCapsulePreview },
    setup() {
      const now = Date.now();
      const date = taskUiHost.getProductTodayYmd();
      const statuses = parameters.terminal
        ? (['Completed', 'Missed', 'Skipped'] as const)
        : ([
            'Pending',
            'Pending',
            'Pending',
            'InProgress',
            'Completed',
            'Missed',
            'Skipped',
          ] as const);
      const plans = Array.from({ length: parameters.many ? 40 : statuses.length }, (_, i) =>
        createMockTaskPlan({
          name: parameters.many
            ? `任务 ${i + 1}：${'准备发布与核对清单'.repeat(10)}`
            : [
                '修订历史报告',
                '今日逾期审阅',
                '发布预览',
                '完成回归',
                '整理会议笔记',
                '已错过事项',
                '已跳过事项',
              ][i],
          goalBinding: null,
        }),
      );
      const rows = plans.map((plan, i) =>
        createMockTaskOccurrence({
          planId: plan.id,
          status: statuses[i % statuses.length],
          dueAt: now + (i === 0 ? -86400000 : i === 1 ? -60000 : 60000 * (i + 1)),
          scheduleSnapshot: { kind: 'OneTime', date, timing: { kind: 'AllDay' } },
          checklistState:
            i === 0
              ? [
                  {
                    definitionId: 'check-story',
                    titleSnapshot: '核对发布材料',
                    orderSnapshot: 0,
                    completed: false,
                    completedAt: null,
                  },
                ]
              : [],
        }),
      );
      const runtime = taskUiHost.useServerStateRuntime();
      const scope = taskUiHost.useServerStateIdentityScope()();
      const key = taskUiHost.taskOccurrenceQueryKeys.range(
        scope,
        taskUiHost.startOfDayMs(now),
        taskUiHost.endOfDayMs(now),
        true,
      );
      runtime.queryClient.removeQueries({
        queryKey: taskUiHost.taskOccurrenceQueryKeys.ranges(scope),
      });
      for (const plan of plans)
        runtime.queryClient.removeQueries({
          queryKey: taskUiHost.taskPlanQueryKeys.detail(scope, String(plan.id)),
        });
      const store = useTaskStore();
      store.$reset();
      if (parameters.mode === 'cached')
        runtime.queryClient.setQueryData(key, rows, { updatedAt: 1 });
      let reads = 0;
      provide(taskUiHost.TASK_SERVICE_KEY, {
        listOccurrencesByDateRange: async () => {
          if (parameters.mode === 'loading') return new Promise(() => {});
          if (parameters.mode === 'cached' || (parameters.mode === 'error' && reads++ === 0))
            return { ok: false, error: { code: 'OFFLINE', message: '任务读取失败' } };
          return { ok: true, data: parameters.mode === 'empty' ? [] : rows };
        },
        getPlan: async (id: string) =>
          parameters.missing
            ? { ok: false, error: { code: 'OFFLINE', message: '详情未加载' } }
            : { ok: true, data: plans.find((p) => String(p.id) === id) },
        setOccurrenceChecklistItem: async () => new Promise(() => {}),
        createPlan: async () => ({
          ok: false,
          error: { code: 'OFFLINE', message: '演示新增失败，保留草稿' },
        }),
      } as unknown as TaskClientPort);
      return { width: parameters.many ? '304px' : '480px' };
    },
    template:
      '<div :style="{ width, maxWidth: `100vw`, padding: `16px` }"><TaskCapsulePreview /></div>',
  }),
} satisfies Meta<typeof TaskCapsulePreview>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Regular: Story = {};
export const Empty: Story = { parameters: { mode: 'empty' } };
export const AllTerminal: Story = { parameters: { terminal: true } };
export const Loading: Story = { parameters: { mode: 'loading' } };
export const ErrorRetry: Story = { parameters: { mode: 'error' } };
export const CachedRefreshError: Story = { parameters: { mode: 'cached' } };
export const MissingPlanDetails: Story = { parameters: { missing: true } };
export const QuickCreateExpanded: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.click(
      await within(canvasElement).findByRole('button', { name: '快速新增任务' }),
    );
  },
};
export const ChecklistExpandedAndBusy: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const toggle = await canvas.findByTestId(/task-compact-checklist-toggle-/);
    await userEvent.click(toggle);
    await userEvent.click(await canvas.findByTestId('task-compact-checklist-item-check-story'));
  },
};
export const ManyRowsNarrowViewport: Story = { parameters: { many: true } };
