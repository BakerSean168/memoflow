import type { Meta, StoryObj } from '@storybook/vue3-vite';
import { expect, within } from 'storybook/test';
import AIChatViewPreview from './__fixtures__/AIChatViewPreview.vue';

const meta = {
  title: 'Business/AI/AIChatView',
  component: AIChatViewPreview,
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component:
          'Complete chat layout composed of production UI components and isolated demo state. No live AI or account access.',
      },
    },
  },
  globals: { theme: 'dark', locale: 'zh-CN' },
  args: { scene: 'conversation' },
  render: (args) => ({
    components: { AIChatViewPreview },
    setup: () => ({ args }),
    template: '<AIChatViewPreview :key="args.scene" v-bind="args" />',
  }),
} satisfies Meta<typeof AIChatViewPreview>;
export default meta;
type Story = StoryObj<typeof meta>;

export const FullConversation: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByTestId('ai-chat-header')).toBeVisible();
    await expect(canvas.getByTestId('ai-message-panel')).toBeVisible();
    await expect(canvas.getByTestId('ai-composer-surface')).toBeVisible();
    await expect(canvas.getByTestId('ai-timeline-composer-inset')).toBeInTheDocument();
  },
};

export const Streaming: Story = { args: { scene: 'streaming' } };
export const Empty: Story = { args: { scene: 'empty' } };
