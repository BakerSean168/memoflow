import { defineComponent, h } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { expect, it, vi } from 'vitest';
import {
  DesktopProfileImportChannels as Channels,
  type DesktopProfileImportView,
  type ProfileSummary,
} from '@memoflow/desktop-contracts';
import { Select } from '@memoflow/ui-vue-shadcn';
import { DESKTOP_BRIDGE_KEY } from '../../di/keys';
import shell from '../../locales/en-US/shell';
import ProfileImportDialog from './ProfileImportDialog.vue';

const PassThrough = defineComponent({
  setup(_, { slots }) {
    return () => h('div', [slots.default?.(), slots.footer?.()]);
  },
});
const source: ProfileSummary = {
  profileId: 'p_111111111111111111111111',
  profileKind: 'local',
  displayName: 'Local notes',
  avatarSeed: 'a',
  identifierHint: null,
  cloudAccountId: null,
  lastActiveAt: 0,
  hasCredential: false,
  remembered: false,
};
const target: ProfileSummary = {
  ...source,
  profileId: 'p_222222222222222222222222',
  profileKind: 'registered',
  displayName: 'Cloud',
  cloudAccountId: 'owner',
};

function fixture(
  blocked = false,
  profiles = [source, target],
  targetChanges = false,
  hanging = false,
  blockerReason = 'unsupported_user_data',
  blockerField = 'attachments',
) {
  let current: DesktopProfileImportView | null = null;
  const invoke = vi.fn(async (channel: string, input: Record<string, unknown>) => {
    if (hanging) return new Promise<never>(() => undefined);
    if (channel === Channels.LIST) return { ok: true, data: current ? [current] : [] };
    if (channel === Channels.PREPARE) {
      current = {
        requestId: String(input.requestId),
        targetProfileId: target.profileId,
        sourceProfileId: source.profileId,
        phase: 'preflight',
        plan: {
          schemaVersion: 1,
          operationId: 'operation',
          requestId: String(input.requestId),
          batchId: 'batch',
          sourceDigest: 'a'.repeat(64),
          effectiveDigest: 'b'.repeat(64),
          blockers: [],
          preview: {
            batchId: 'batch',
            dryRun: true,
            capabilities: [
              { key: 'labels', schemaVersion: 3, created: 1, updated: 0, skipped: 0, warnings: [] },
            ],
            created: { labels: 1 },
            updated: {},
            skipped: {},
            warnings: [],
          },
        },
        blockers: blocked
          ? [{ capability: 'local-source', reason: blockerReason, field: blockerField }]
          : [],
        deleteSource: false,
        serverVerified: false,
        localVerified: false,
        sourceUnchanged: null,
      };
    } else if (current && channel === Channels.COMMIT && targetChanges) {
      current = { ...current, phase: 'prepared', plan: null, deleteSource: false };
      return { ok: false, error: { code: 'TARGET_CHANGED', message: 'Changed' } };
    } else if (current) {
      current = { ...current, phase: 'committed', serverVerified: true, localVerified: false };
    }
    return { ok: true, data: current };
  });
  const wrapper = mount(ProfileImportDialog, {
    props: { open: true, target, profiles },
    global: {
      plugins: [createI18n({ legacy: false, locale: 'en-US', messages: { 'en-US': { shell } } })],
      provide: { [DESKTOP_BRIDGE_KEY as symbol]: { invoke } },
      stubs: { Dialog: PassThrough, ProductDialogShell: PassThrough },
    },
  });
  const click = async (label: string) => {
    const button = wrapper.findAll('button').find((item) => item.text() === label);
    expect(button).toBeDefined();
    await button!.trigger('click');
    await flushPromises();
  };
  return { wrapper, invoke, click };
}

it('keeps source deletion off by default and recovers the same request while local verification is pending', async () => {
  const { wrapper, invoke, click } = fixture();
  await flushPromises();
  await click('Preview import');
  const deleteSource = wrapper.get('[data-testid="profile-import-delete-source"]');
  expect(deleteSource.attributes('aria-checked')).toBe('false');
  expect(deleteSource.attributes('data-state')).toBe('unchecked');
  await click('Confirm copy');
  const commit = invoke.mock.calls.find(([channel]) => channel === Channels.COMMIT)!;
  expect(commit[1]).toMatchObject({ deleteSource: false, targetProfileId: target.profileId });
  expect(wrapper.text()).toContain('local verification pending');
  await click('Recover and verify again');
  expect(invoke.mock.calls.find(([channel]) => channel === Channels.RECOVER)?.[1]).toMatchObject({
    requestId: commit[1].requestId,
  });
  expect(invoke.mock.calls.filter(([channel]) => channel === Channels.PREPARE)).toHaveLength(1);
  wrapper.unmount();
});

it('explains incomplete coverage and disables source deletion', async () => {
  const { wrapper, click } = fixture(true);
  await flushPromises();
  await click('Preview import');
  const deleteSource = wrapper.get('[data-testid="profile-import-delete-source"]');
  expect(deleteSource.attributes('disabled')).toBeDefined();
  expect(deleteSource.attributes('data-disabled')).toBeDefined();
  expect(wrapper.get('[data-testid="profile-import-blockers"]').text()).toContain(
    'source Profile will be kept',
  );
  wrapper.unmount();
});

it('localizes table-specific Mastra blocker reasons', async () => {
  const { wrapper, click } = fixture(
    true,
    [source, target],
    false,
    false,
    'storage/mastra.db:orphan-thread',
  );
  await flushPromises();
  await click('Preview import');
  expect(wrapper.get('[data-testid="profile-import-blockers"]').text()).toContain(
    'AI messages exist without a conversation shell',
  );
  wrapper.unmount();
});

it('requires an explicit source choice when more than one guest is available', async () => {
  const second = {
    ...source,
    profileId: 'p_333333333333333333333333',
    displayName: 'Second guest',
  };
  const { wrapper, invoke, click } = fixture(false, [source, second, target]);
  await flushPromises();
  const sourceSelect = wrapper.findComponent(Select);
  expect(sourceSelect.props('modelValue')).toBe('');
  const preview = wrapper.findAll('button').find((button) => button.text() === 'Preview import')!;
  expect(preview.attributes('disabled')).toBeDefined();
  sourceSelect.vm.$emit('update:modelValue', second.profileId);
  await flushPromises();
  await click('Preview import');
  expect(invoke.mock.calls.find(([channel]) => channel === Channels.PREPARE)?.[1]).toMatchObject({
    sourceProfileId: second.profileId,
  });
  wrapper.unmount();
});

it('shows the durable recovery state immediately when target changes invalidate the preview', async () => {
  const { wrapper, click } = fixture(false, [source, target], true);
  await flushPromises();
  await click('Preview import');
  const deleteSource = wrapper.get('[data-testid="profile-import-delete-source"]');
  await deleteSource.trigger('click');
  await flushPromises();
  expect(deleteSource.attributes('aria-checked')).toBe('true');
  await click('Confirm copy');
  expect(wrapper.text()).toContain('Snapshot saved; preflight pending');
  expect(wrapper.text()).toContain('Run preflight again');
  expect(wrapper.find('[data-testid="profile-import-delete-source"]').exists()).toBe(false);
  expect(
    wrapper.findAll('button').some((button) => button.text() === 'Recover and verify again'),
  ).toBe(true);
  wrapper.unmount();
});

it('closes from the footer like the other management dialogs', async () => {
  const { wrapper } = fixture();
  await flushPromises();
  const close = wrapper.findAll('button').find((button) => button.text() === 'Close');
  expect(close).toBeDefined();
  expect(close!.attributes('disabled')).toBeUndefined();
  await close!.trigger('click');
  expect(wrapper.emitted('update:open')).toEqual([[false]]);
  wrapper.unmount();
});

it('disables the footer close action while an import step is running', async () => {
  const { wrapper } = fixture(false, [source, target], false, true);
  await flushPromises();
  const close = wrapper.findAll('button').find((button) => button.text() === 'Close');
  expect(close).toBeDefined();
  expect(close!.attributes('disabled')).toBeUndefined();
  const preview = wrapper.findAll('button').find((button) => button.text() === 'Preview import');
  await preview!.trigger('click');
  expect(preview!.attributes('disabled')).toBeDefined();
  expect(close!.attributes('disabled')).toBeDefined();
  wrapper.unmount();
});

it('allows copying business data while keeping T3 in the source Profile', async () => {
  const { wrapper, click, invoke } = fixture(
    true,
    [source, target],
    false,
    false,
    'preserved_target',
    't3code',
  );
  await flushPromises();
  await click('Preview import');
  expect(wrapper.text()).toContain(shell.profileImport.t3Kept);
  expect(
    wrapper.get('[data-testid="profile-import-delete-source"]').attributes('disabled'),
  ).toBeDefined();
  await click('Confirm copy');
  expect(invoke.mock.calls.find(([channel]) => channel === Channels.COMMIT)?.[1]).toMatchObject({
    deleteSource: false,
  });
  wrapper.unmount();
});
