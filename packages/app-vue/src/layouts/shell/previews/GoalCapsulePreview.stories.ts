import type { Meta, StoryObj } from '@storybook/vue3-vite';
import { provide } from 'vue';
import type { GoalClientPort } from '@memoflow/goal-client';
import type { GoalHomeProgressSummary } from '@memoflow/goal-contracts';
import { useGoalUiHost } from '@memoflow/goal-ui/host';
import GoalCapsulePreview from './GoalCapsulePreview.vue';

const summary: GoalHomeProgressSummary = {
  activeCount: 12,
  goals: Array.from({ length: 5 }, (_, i) => ({
    id: `goal-story-${i}`,
    name: ['完成产品验证', '整理知识体系', '发布预览', '改善工作流程', '准备季度总结'][i],
    progress: [42, 68, 10, 85, 25][i],
    status: 'InProgress',
    target: i === 1 ? null : { kind: 'day', date: `2026-12-${10 + i}` },
    keyResultCount: i + 1,
  })),
};
const meta = {
  title: 'Business/Goal/GoalCapsulePreview',
  component: GoalCapsulePreview,
  parameters: { layout: 'fullscreen' },
  render: (_args, { parameters }) => ({
    components: { GoalCapsulePreview },
    setup() {
      const goalHost = useGoalUiHost();
      const runtime = goalHost.useServerStateRuntime();
      const key = goalHost.goalHomeQueryKeys.summary(goalHost.useServerStateIdentityScope()());
      runtime.queryClient.removeQueries({ queryKey: key });
      const data = parameters.boundaries
        ? {
            activeCount: 2,
            goals: [
              { ...summary.goals[0]!, progress: 0, target: null, keyResultCount: 0 },
              { ...summary.goals[2]!, progress: 100, keyResultCount: 0 },
            ],
          }
        : parameters.long
          ? { ...summary, goals: summary.goals.map((g) => ({ ...g, name: g.name.repeat(15) })) }
          : summary;
      if (parameters.mode === 'cached')
        runtime.queryClient.setQueryData(key, data, { updatedAt: 1 });
      let reads = 0;
      provide(goalHost.GOAL_SERVICE_KEY, {
        getHomeSummary: async () => {
          if (parameters.mode === 'loading') return new Promise(() => {});
          if (parameters.mode === 'cached' || (parameters.mode === 'error' && reads++ === 0))
            return { ok: false, error: { code: 'OFFLINE', message: '无法读取目标，请重试' } };
          return {
            ok: true,
            data: parameters.mode === 'empty' ? { activeCount: 0, goals: [] } : data,
          };
        },
      } as unknown as GoalClientPort);
      return { width: parameters.long ? '304px' : '448px' };
    },
    template:
      '<div :style="{ width, maxWidth: `100vw`, padding: `16px` }"><GoalCapsulePreview /></div>',
  }),
} satisfies Meta<typeof GoalCapsulePreview>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Regular: Story = {};
export const Empty: Story = { parameters: { mode: 'empty' } };
export const Loading: Story = { parameters: { mode: 'loading' } };
export const ErrorRetry: Story = { parameters: { mode: 'error' } };
export const CachedRefreshError: Story = { parameters: { mode: 'cached' } };
export const LongNamesNarrowViewport: Story = { parameters: { long: true } };
export const ProgressBoundaries: Story = { parameters: { boundaries: true } };
