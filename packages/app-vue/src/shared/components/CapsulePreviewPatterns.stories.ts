import type { Meta, StoryObj } from '@storybook/vue3-vite';
import type { Component } from 'vue';
import { Button } from '@memoflow/ui-vue-shadcn';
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

const stateExamples: {
  title: string;
  kind: 'loading' | 'error' | 'info' | 'refreshing' | 'warning';
  message?: string;
  layout?: 'inline' | 'center';
  retry?: boolean;
  cached?: boolean;
}[] = [
  { title: '首次加载', kind: 'loading' },
  { title: '加载失败', kind: 'error', message: '暂时无法读取数据', retry: true },
  { title: '未登录', kind: 'info', message: '登录后查看内容' },
  { title: '无权限', kind: 'info', message: '暂无查看权限' },
  { title: '后台刷新', kind: 'refreshing', message: '更新中', cached: true },
  {
    title: '刷新失败',
    kind: 'error',
    layout: 'inline',
    message: '更新失败',
    retry: true,
    cached: true,
  },
  {
    title: '部分数据不可用',
    kind: 'warning',
    message: '部分来源加载失败',
    retry: true,
    cached: true,
  },
];
export const OtherStates: Story = {
  render: () => ({
    components: { Button, CapsulePreviewHeader, CapsulePreviewShell, CapsulePreviewState },
    setup: () => ({ stateExamples }),
    template: `<div class="grid gap-4 bg-background p-6 md:grid-cols-2">
      <article v-for="state in stateExamples" :key="state.title" class="rounded-xl border bg-popover p-4 text-popover-foreground shadow-sm">
        <CapsulePreviewShell>
          <CapsulePreviewHeader :title="state.title" subtitle="快捷业务预览"><template #summary>{{ state.cached ? '已载入 2 项' : '—' }}</template></CapsulePreviewHeader>
          <CapsulePreviewState :kind="state.kind" :layout="state.layout">
            <template v-if="state.kind !== 'loading'" #default><span>{{ state.message }}</span><Button v-if="state.retry" size="xs" variant="ghost">重试</Button></template>
          </CapsulePreviewState>
          <div v-if="state.cached" class="space-y-1 py-1"><div v-for="title in ['安排阅读小组', '整理本周笔记']" :key="title" class="rounded-lg p-2 text-sm">{{ title }}</div></div>
        </CapsulePreviewShell>
      </article>
    </div>`,
  }),
};
