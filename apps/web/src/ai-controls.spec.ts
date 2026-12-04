import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { compileTemplate, parse } from '@vue/compiler-sfc';
import { compile, defineComponent, inject } from 'vue';
import App from './App.vue';

vi.mock('@memoflow/app-vue/web-shell-core', () => ({
  GlobalErrorBoundary: { template: '<slot />' },
  GlobalProgressBar: { template: '<div />' },
  useLocaleSync: vi.fn(),
  usePresentationBootstrap: vi.fn(),
  useThemeSync: vi.fn(),
}));
vi.mock('@memoflow/app-vue/web-overlays', () => ({
  GlobalOverlays: { template: '<div />' },
}));
vi.mock('@memoflow/ui-vue-shadcn/components/ui/sonner', () => ({
  Toaster: { template: '<div />' },
}));
vi.mock('@memoflow/ui-vue-shadcn/components/ui/tooltip', () => ({
  TooltipProvider: { template: '<slot />' },
}));

const root = process.cwd() + '/';
describe('Web AI controls availability', () => {
  it('disables AI surfaces at the Web composition root', () => {
    const app = readFileSync(root + 'apps/web/src/App.vue', 'utf8');
    expect(app).toContain("provide('memoflow.aiControlsAvailable', false)");
  });
  for (const file of [
    'packages/ai-ui/src/views/AIChatView.vue',
    'packages/setting-ui/src/components/AISettings.vue',
  ]) {
    it(`renders exactly one unavailable status with ${file}`, () => {
      const { descriptor } = parse(readFileSync(root + file, 'utf8'));
      const route = defineComponent({
        setup: () => ({ aiControlsAvailable: inject('memoflow.aiControlsAvailable', true) }),
        render: compile(descriptor.template!.content),
      });
      const wrapper = mount(App, { global: { stubs: { RouterView: route } } });
      const statuses = wrapper
        .findAll('[role="status"]')
        .filter((status) => status.text().includes('Web AI 不可用，请使用桌面端 BYOA。'));
      expect(statuses).toHaveLength(1);
      expect(statuses[0].isVisible()).toBe(true);
      expect(wrapper.find('[data-testid="ai-chat-view"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="ai-settings-panel"]').exists()).toBe(false);
      wrapper.unmount();
    });
  }
  for (const file of [
    'packages/ai-ui/src/views/AIChatView.vue',
    'packages/setting-ui/src/components/AISettings.vue',
    'packages/app-vue/src/layouts/shell/AppShell.vue',
  ]) {
    it(`guards interactive AI surfaces in ${file}`, () => {
      const source = readFileSync(root + file, 'utf8');
      expect(source).toContain("injectAIAvailability('memoflow.aiControlsAvailable', true)");
      const { descriptor } = parse(source);
      const result = compileTemplate({
        source: descriptor.template!.content,
        filename: file,
        id: file,
      });
      expect(result.errors).toEqual([]);
      if (file.endsWith('AppShell.vue')) {
        const entries = source.match(/<ConversationSidebar\s+v-if="aiControlsAvailable"/g);
        expect(entries).toHaveLength(2);
      } else {
        expect(descriptor.template!.content.trim()).toMatch(/^<p v-if="!aiControlsAvailable"/);
        expect(descriptor.template!.content).toContain('<template v-else>');
      }
    });
  }
});
