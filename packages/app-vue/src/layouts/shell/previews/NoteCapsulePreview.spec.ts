/** @vitest-environment happy-dom */
import { createRepositoryUiHost } from '../../../di/repository-ui-host';
import { REPOSITORY_UI_HOST_KEY } from '@memoflow/repository-ui/host';
import { REPOSITORY_SERVICE_KEY } from '../../../di/keys';
import { mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { describe, expect, it } from 'vitest';
import { productionLocaleMessages } from '../../../locales/production-messages';
import NoteCapsulePreview from './NoteCapsulePreview.vue';

const repositoryHost = createRepositoryUiHost();

describe('Knowledge capsule workspace', () => {
  it('mounts the workspace without a second catalog', async () => {
    const wrapper = mount(NoteCapsulePreview, {
      global: {
        provide: {
          [REPOSITORY_UI_HOST_KEY as symbol]: repositoryHost,
          [REPOSITORY_SERVICE_KEY as symbol]: {},
        },
        plugins: [
          createI18n({ legacy: false, locale: 'en-US', messages: productionLocaleMessages }),
        ],
      },
    });
    expect(wrapper.find('[data-testid="note-capsule-preview"]').exists()).toBe(true);
    expect(wrapper.text()).toContain('工作区变更');
    expect(wrapper.find('input, textarea').exists()).toBe(false);
    expect(wrapper.emitted('view-all')).toBeUndefined();
    wrapper.unmount();
  });
});
