import { afterEach, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import { createI18n } from 'vue-i18n';
import AIWorkspacePane from './AIWorkspacePane.vue';

let resize: (width: number) => void;
const wrappers: ReturnType<typeof mount>[] = [];
afterEach(() => {
  wrappers.forEach((wrapper) => wrapper.unmount());
  wrappers.length = 0;
  vi.unstubAllGlobals();
});
function mountPane() {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: ResizeObserverCallback) {
        resize = (width) =>
          callback(
            [{ contentRect: { width } } as ResizeObserverEntry],
            this as unknown as ResizeObserver,
          );
      }
      observe() {}
      disconnect() {}
    },
  );
  const wrapper = mount(AIWorkspacePane, {
    attachTo: document.body,
    slots: {
      navigation: '<button>New conversation</button>',
      default: '<textarea data-testid="draft">draft</textarea>',
    },
    global: {
      plugins: [
        createI18n({
          legacy: false,
          locale: 'en',
          messages: {
            en: {
              common: { close: 'Close' },
              shell: { conversation: { navigation: 'Conversations' } },
            },
          },
        }),
      ],
    },
  });
  wrappers.push(wrapper);
  return wrapper;
}
it('docks within a wide AI pane and preserves the chat instance when resized to a local overlay', async () => {
  const wrapper = mountPane();
  const draft = wrapper.get('textarea').element;
  resize(800);
  await nextTick();
  expect(wrapper.get('[data-sidebar-presentation="docked"]').exists()).toBe(true);
  expect(wrapper.find('[data-testid="conversation-local-backdrop"]').exists()).toBe(false);
  resize(480);
  await nextTick();
  expect(wrapper.find('aside').exists()).toBe(false);
  wrapper.vm.toggle();
  await nextTick();
  expect(
    wrapper
      .get('[data-sidebar-presentation="overlay"]')
      .element.closest('[data-testid="ai-workspace-pane"]'),
  ).toBe(wrapper.element);
  expect(wrapper.get('textarea').element).toBe(draft);
  await wrapper.get('[data-testid="conversation-local-backdrop"]').trigger('click');
  expect(wrapper.find('aside').exists()).toBe(false);
});
it('allows collapsing and reopening docked navigation, and dismisses a narrow overlay with Escape', async () => {
  const wrapper = mountPane();
  resize(800);
  await nextTick();
  wrapper.vm.toggle();
  await nextTick();
  expect(wrapper.find('aside').exists()).toBe(false);
  wrapper.vm.reveal();
  await nextTick();
  expect(wrapper.find('aside').exists()).toBe(true);
  resize(480);
  await nextTick();
  wrapper.vm.reveal();
  await nextTick();
  await wrapper.trigger('keydown', { key: 'Escape' });
  expect(wrapper.find('aside').exists()).toBe(false);
});
