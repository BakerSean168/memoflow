import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { compileTemplate, parse } from '@vue/compiler-sfc';

const root = process.cwd() + '/';
describe('Web AI controls availability', () => {
  it('disables AI surfaces at the Web composition root', () => {
    const app = readFileSync(root + 'apps/web/src/App.vue', 'utf8');
    expect(app).toContain("provide('memoflow.aiControlsAvailable', false)");
    expect(app).toContain('Web AI 不可用');
  });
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
