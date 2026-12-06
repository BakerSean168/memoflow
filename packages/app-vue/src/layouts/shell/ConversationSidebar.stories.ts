import type { Meta, StoryObj } from '@storybook/vue3-vite';
import ConversationSidebar from './ConversationSidebar.vue';
const meta = {
  title: 'Business/AppVue/ConversationSidebar',
  component: ConversationSidebar,
  args: {
    activeConversationId: 'one',
    groups: [
      {
        labelKey: 'shell.conversation.today',
        items: [
          { id: 'one', title: '规划本周任务' },
          { id: 'two', title: '整理知识库' },
        ],
      },
    ],
  },
  render: (args) => ({
    components: { ConversationSidebar },
    setup: () => ({ args }),
    template: '<div class="h-[36rem] w-80"><ConversationSidebar v-bind="args" /></div>',
  }),
} satisfies Meta<typeof ConversationSidebar>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Conversations: Story = {};
export const Empty: Story = { args: { groups: [] } };
