import type { Meta, StoryObj } from '@storybook/vue3-vite';
import { ref } from 'vue';
import AIWorkspacePane from './AIWorkspacePane.vue';
import ConversationSidebar from './ConversationSidebar.vue';
const meta = {
  title: 'Business/AppVue/AIWorkspacePane',
  component: AIWorkspacePane,
  args: { open: false },
  parameters: { layout: 'fullscreen' },
  render: (args, context) => ({
    components: { AIWorkspacePane, ConversationSidebar },
    setup() {
      return {
        open: ref(args.open),
        width: context.parameters.paneWidth ?? 900,
        groups: [
          { labelKey: 'shell.conversation.today', items: [{ id: 'one', title: '规划阅读小组' }] },
        ],
      };
    },
    template: `<div class="flex h-[34rem] max-w-full border bg-background" :style="{ width: width + 'px' }">
      <AIWorkspacePane ref="pane" v-model:open="open">
        <template #navigation><ConversationSidebar :groups="groups" active-conversation-id="one" /></template>
        <template #default="{ docked }"><div class="flex h-9 shrink-0 items-center gap-2 border-b px-2"><button @click="$refs.pane.toggle()">会话</button><span v-if="!docked">新建</span><span class="flex-1 text-center">规划阅读小组</span></div><textarea class="m-4 flex-1 rounded-lg border p-3" aria-label="草稿" placeholder="调整宽度或展开会话时，草稿仍保留" /></template>
      </AIWorkspacePane>
    </div>`,
  }),
} satisfies Meta<typeof AIWorkspacePane>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Docked: Story = {};
export const NarrowOverlay: Story = { args: { open: true }, parameters: { paneWidth: 480 } };
