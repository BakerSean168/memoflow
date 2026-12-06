import type { Meta, StoryObj } from '@storybook/vue3-vite';
import type { Component } from 'vue';
import { CheckCircle2, Target } from '@lucide/vue';
import CapsulePreviewHeader from './CapsulePreviewHeader.vue';
import CapsulePreviewShell from './CapsulePreviewShell.vue';
import CapsulePreviewState from './CapsulePreviewState.vue';

const panels: {
  title: string;
  subtitle?: string;
  summary: string;
  message: string;
  icon?: Component;
  kind: 'empty' | 'info';
}[] = [
  {
    title: '目标',
    subtitle: '最近更新 · 按目标期限排序',
    summary: '活跃 0',
    message: '暂无活跃目标',
    icon: Target,
    kind: 'empty',
  },
  {
    title: '任务',
    subtitle: '今日与逾期',
    summary: '逾期 0 · 完成 0 / 可执行 0',
    message: '今日暂无任务安排',
    icon: CheckCircle2,
    kind: 'empty',
  },
  {
    title: '例程',
    subtitle: '今日',
    summary: '待处理 0 · 已载入 0 项',
    message: '今日暂无待发生例程',
    kind: 'empty',
  },
  { title: '知识', summary: '工作区变更 —', message: '尚未选择工作区', kind: 'info' },
  {
    title: '日程',
    subtitle: '今日',
    summary: '已载入 0 项',
    message: '今天没有安排的日程',
    kind: 'empty',
  },
  {
    title: '通知中心',
    subtitle: '最近待处理通知',
    summary: '待处理 0',
    message: '暂无待处理通知',
    kind: 'empty',
  },
];
const meta = {
  title: 'Business/AppVue/CapsulePreviewPatterns',
  parameters: { layout: 'fullscreen' },
  render: () => ({
    components: { CapsulePreviewHeader, CapsulePreviewShell, CapsulePreviewState },
    setup: () => ({ panels }),
    template: `<div class="grid gap-4 bg-background p-6 md:grid-cols-2">
      <article v-for="panel in panels" :key="panel.title" class="rounded-xl border bg-popover p-4 text-popover-foreground shadow-sm">
        <CapsulePreviewShell>
          <CapsulePreviewHeader :title="panel.title" :subtitle="panel.subtitle"><template #summary>{{ panel.summary }}</template></CapsulePreviewHeader>
          <CapsulePreviewState :kind="panel.kind" :icon="panel.icon">{{ panel.message }}</CapsulePreviewState>
        </CapsulePreviewShell>
      </article>
    </div>`,
  }),
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;
export const EmptyStateComparison: Story = {};
