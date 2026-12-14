import { flushPromises, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { defineComponent, h, ref } from 'vue';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'vue-sonner';
import { fail } from '@memoflow/transport-contracts/result';
import type { AccountClientPort } from '@memoflow/account-client';
import {
  ACCOUNT_AVATAR_STORE_KEY,
  ACCOUNT_SERVICE_KEY,
  DESKTOP_ACCESS_SNAPSHOT_KEY,
} from '@account-ui-test-host/di/keys';
import AccountProfileEditorDialog from './AccountProfileEditorDialog.vue';
import { useAccountStore } from '../stores/account-store';

vi.mock('../avatar/avatar-image', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../avatar/avatar-image')>()),
  processAvatarFile: vi.fn(async (file: Blob) => file),
}));

vi.mock('vue-sonner', () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
  },
}));

const i18n = createI18n({
  legacy: false,
  locale: 'en-US',
  messages: {
    'en-US': {
      common: { close: 'Close' },
      account: {
        profile: { nickname: 'Nickname', bio: 'Bio' },
        placeholder: { nickname: 'Enter nickname', bio: 'About you' },
        avatar: {
          uploading: 'Uploading',
          failed: 'Avatar failed',
          invalidType: 'Invalid type',
          decodeFailed: 'Decode failed',
          encodeFailed: 'Encode failed',
          saved: 'Avatar saved',
        },
        profileEditor: {
          bioLimitExceeded: 'Bio is limited to {limit} characters.',
          memberSinceLabel: 'Member since',
          memberSince: '{date}',
          memberSinceUnavailable: 'Join date unavailable',
          title: 'Edit profile',
          description: 'Update your profile.',
          nicknameHint: 'Nickname must be 2–20 characters.',
          unsaved: "Don't forget to save your changes!",
          reset: 'Reset',
          save: 'Save',
          saving: 'Saving…',
        },
        toast: {
          profileUpdated: 'Profile updated',
          profileSavedAvatarFailed: 'Text saved, avatar pending',
          updateProfileFailed: 'Failed to update profile',
          updateFailed: 'Update failed',
          loadFailed: 'Load failed',
          loadProfileFailed: 'Failed to load profile',
        },
      },
      errors: { SERVER_ERROR: 'Server error' },
    },
  },
});

const Passthrough = defineComponent({
  name: 'PassthroughStub',
  setup(_, { slots }) {
    return () => h('div', slots.default?.());
  },
});

/** Renders its slot only while open, like the real controlled Dialog root. */
const DialogStub = defineComponent({
  name: 'DialogStub',
  props: { open: { type: Boolean, default: false } },
  emits: ['update:open'],
  setup(props, { slots }) {
    return () => (props.open ? h('div', { 'data-dialog-root': '' }, slots.default?.()) : null);
  },
});

/** Keeps attrs/testid and re-exposes the dismissal events the component listens to. */
const DialogContentStub = defineComponent({
  name: 'DialogContentStub',
  emits: ['escapeKeyDown', 'pointerDownOutside', 'openAutoFocus'],
  setup(_, { slots }) {
    return () => h('section', slots.default?.());
  },
});

const ButtonStub = defineComponent({
  name: 'ButtonStub',
  inheritAttrs: false,
  props: ['disabled', 'variant', 'size'],
  emits: ['click'],
  setup(props, { attrs, emit, slots }) {
    return () =>
      h(
        'button',
        {
          ...attrs,
          type: 'button',
          disabled: props.disabled,
          onClick: () => emit('click'),
        },
        slots.default?.(),
      );
  },
});

const InputStub = defineComponent({
  name: 'InputStub',
  inheritAttrs: false,
  props: ['modelValue', 'disabled'],
  emits: ['update:modelValue'],
  setup(props, { attrs, emit }) {
    return () =>
      h('input', {
        ...attrs,
        value: props.modelValue,
        disabled: props.disabled,
        onInput: (event: Event) =>
          emit('update:modelValue', (event.target as HTMLInputElement).value),
      });
  },
});

const TextareaStub = defineComponent({
  name: 'TextareaStub',
  inheritAttrs: false,
  props: ['modelValue', 'disabled'],
  emits: ['update:modelValue'],
  setup(props, { attrs, emit }) {
    return () =>
      h('textarea', {
        ...attrs,
        value: props.modelValue,
        disabled: props.disabled,
        onInput: (event: Event) =>
          emit('update:modelValue', (event.target as HTMLTextAreaElement).value),
      });
  },
});

const AvatarUploaderStub = defineComponent({
  name: 'AccountAvatarUploader',
  props: ['avatarUrl', 'initials', 'disabled', 'sizeClass', 'testId'],
  setup(props, { expose }) {
    expose({ reset: () => undefined, save: async () => true });
    return () =>
      h('div', {
        'data-testid': props.testId,
        'data-avatar-url': props.avatarUrl ?? '',
        'data-initials': props.initials,
      });
  },
});

const storedAccount = {
  id: 'guest_1',
  status: 'Active',
  profile: {
    nickname: 'Guest 4827',
    realName: null,
    avatarUrl: null,
    bio: 'Existing bio',
    gender: 'Unspecified',
    birthday: null,
  },
  version: 1,
  createdAt: 1,
  updatedAt: 1,
  closedAt: null,
};

function accountService(
  overrides: Partial<Record<'getMyProfile' | 'updateMyProfile', unknown>> = {},
) {
  return {
    getMyProfile: vi.fn().mockResolvedValue({
      ok: true,
      data: { account: storedAccount, cloudIdentity: null },
    }),
    updateMyProfile: vi.fn().mockResolvedValue({
      ok: true,
      data: {
        account: { ...storedAccount, profile: { ...storedAccount.profile, nickname: 'Renamed' } },
        cloudIdentity: null,
      },
    }),
    closeAccount: vi.fn(),
    ...overrides,
  } as unknown as AccountClientPort;
}

function mountDialog(
  service: AccountClientPort,
  options: {
    open?: boolean;
    avatarUrl?: string | null;
    realAvatar?: boolean;
    avatarSave?: ReturnType<typeof vi.fn>;
  } = {},
) {
  const open = ref(options.open ?? true);
  const wrapper = mount(AccountProfileEditorDialog, {
    props: {
      open: open.value,
      'onUpdate:open': (value: boolean) => {
        open.value = value;
        void wrapper.setProps({ open: value });
      },
    },
    global: {
      plugins: [i18n],
      provide: {
        [ACCOUNT_SERVICE_KEY as symbol]: service,
        [DESKTOP_ACCESS_SNAPSHOT_KEY as symbol]: ref({
          profile: { profileId: 'profile-1', profileKind: 'local' },
        }),
        [ACCOUNT_AVATAR_STORE_KEY as symbol]: {
          load: vi.fn().mockResolvedValue(options.avatarUrl ?? null),
          save: options.avatarSave ?? vi.fn().mockResolvedValue('data:image/png;base64,stored'),
        },
      },
      stubs: {
        Dialog: DialogStub,
        DialogContent: DialogContentStub,
        DialogTitle: Passthrough,
        DialogDescription: Passthrough,
        Button: ButtonStub,
        Input: InputStub,
        Textarea: TextareaStub,
        Label: Passthrough,
        X: true,
        LoaderCircle: true,
        AccountAvatarUploader: options.realAvatar ? false : AvatarUploaderStub,
      },
    },
  });
  return { wrapper, open };
}

const dialog = (wrapper: ReturnType<typeof mountDialog>['wrapper']) =>
  wrapper.get('[data-testid="profile-editor-dialog"]');
const prompt = (wrapper: ReturnType<typeof mountDialog>['wrapper']) =>
  wrapper.get('[data-testid="profile-editor-prompt"]');

describe('AccountProfileEditorDialog', () => {
  // The shared test Pinia persists for the file; every case starts without an account.
  beforeEach(() => {
    useAccountStore().reset();
    vi.clearAllMocks();
  });

  it('waits for Enter, ignores IME confirmation and Shift+Enter, and guards unconfirmed edits', async () => {
    const { wrapper, open } = mountDialog(accountService());
    await flushPromises();
    const bio = wrapper.get('[data-testid="profile-editor-bio"]');
    await bio.setValue('Unconfirmed bio');
    expect(wrapper.find('[data-testid="profile-editor-footer"]').exists()).toBe(false);
    await bio.trigger('keydown', { key: 'Enter', isComposing: true });
    await bio.trigger('keydown', { key: 'Enter', shiftKey: true });
    expect(wrapper.find('[data-testid="profile-editor-footer"]').exists()).toBe(false);
    await wrapper.get('[data-testid="profile-editor-close"]').trigger('click');
    expect(open.value).toBe(true);
    expect(bio.element).toHaveProperty('value', 'Unconfirmed bio');
    expect(wrapper.find('[data-testid="profile-editor-footer"]').exists()).toBe(true);
    await wrapper.get('[data-testid="profile-editor-reset"]').trigger('click');
    await bio.setValue('Confirmed bio');
    await bio.trigger('keydown', { key: 'Enter' });
    expect(wrapper.find('[data-testid="profile-editor-footer"]').exists()).toBe(true);
  });

  it('shows the real join date and keeps the bio counter hidden on focus', async () => {
    const { wrapper } = mountDialog(accountService());
    await flushPromises();
    expect(wrapper.get('[data-testid="profile-editor-member-since"]').text()).toBe('Jan 1, 1970');
    expect(wrapper.find('[data-testid="profile-editor-nickname-count"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="profile-editor-bio-count"]').exists()).toBe(false);
    const bio = wrapper.get('[data-testid="profile-editor-bio"]');
    await bio.trigger('focus');
    expect(wrapper.find('[data-testid="profile-editor-bio-count"]').exists()).toBe(false);
    await bio.trigger('blur');
    expect(wrapper.find('[data-testid="profile-editor-bio-count"]').exists()).toBe(false);
  });

  it('reports a missing join date without inventing one', async () => {
    const service = accountService({
      getMyProfile: vi.fn().mockResolvedValue({
        ok: true,
        data: { account: { ...storedAccount, createdAt: null }, cloudIdentity: null },
      }),
    });
    const { wrapper } = mountDialog(service);
    await flushPromises();
    expect(wrapper.get('[data-testid="profile-editor-member-since"]').text()).toBe(
      'Join date unavailable',
    );
  });

  it('stages avatar changes until Enter and Save, and Reset discards the preview', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:draft');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const avatarSave = vi.fn().mockResolvedValue('data:image/png;base64,stored');
    const { wrapper } = mountDialog(accountService(), { realAvatar: true, avatarSave });
    await flushPromises();
    const input = wrapper.get('[data-testid="profile-editor-avatar-input"]');
    Object.defineProperty(input.element, 'files', {
      value: [new File(['image'], 'avatar.png', { type: 'image/png' })],
    });
    await input.trigger('change');
    await flushPromises();
    expect(avatarSave).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="profile-editor-footer"]').exists()).toBe(false);
    await wrapper
      .get('[data-testid="profile-editor-nickname"]')
      .trigger('keydown', { key: 'Enter' });
    await wrapper.get('[data-testid="profile-editor-reset"]').trigger('click');
    expect(avatarSave).not.toHaveBeenCalled();
    expect(revoke).toHaveBeenCalledWith('blob:draft');
    expect(wrapper.find('[data-testid="profile-editor-footer"]').exists()).toBe(false);
    await input.trigger('change');
    await flushPromises();
    await wrapper
      .get('[data-testid="profile-editor-nickname"]')
      .trigger('keydown', { key: 'Enter' });
    await wrapper.get('[data-testid="profile-editor-save"]').trigger('click');
    await flushPromises();
    expect(avatarSave).toHaveBeenCalledTimes(1);
    expect(wrapper.find('[data-testid="profile-editor-footer"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="profile-editor-status"]').attributes('data-phase')).toBe(
      'success',
    );
  });

  it('keeps a failed avatar draft for retry and does not write profile fields on failure', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:draft');
    const avatarSave = vi
      .fn()
      .mockRejectedValueOnce(new Error('disk unavailable'))
      .mockResolvedValue('data:image/png;base64,stored');
    const service = accountService();
    const { wrapper } = mountDialog(service, { realAvatar: true, avatarSave });
    await flushPromises();
    const input = wrapper.get('[data-testid="profile-editor-avatar-input"]');
    Object.defineProperty(input.element, 'files', {
      value: [new File(['image'], 'avatar.png', { type: 'image/png' })],
    });
    await input.trigger('change');
    await flushPromises();
    await wrapper
      .get('[data-testid="profile-editor-nickname"]')
      .trigger('keydown', { key: 'Enter' });
    await wrapper.get('[data-testid="profile-editor-save"]').trigger('click');
    await flushPromises();
    expect(service.updateMyProfile).not.toHaveBeenCalled();
    expect(wrapper.get('[data-testid="profile-editor-avatar-helper"]').attributes('role')).toBe(
      'alert',
    );
    expect(wrapper.get('[data-testid="profile-editor-status"]').attributes('data-phase')).toBe(
      'error',
    );
    await wrapper.get('[data-testid="profile-editor-save"]').trigger('click');
    await flushPromises();
    expect(avatarSave).toHaveBeenCalledTimes(2);
    expect(wrapper.find('[data-testid="profile-editor-footer"]').exists()).toBe(false);
  });

  it('saves text first, leaves only a failed avatar dirty and retries without resending text', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:draft');
    const avatarSave = vi
      .fn()
      .mockRejectedValueOnce(new Error('disk unavailable'))
      .mockResolvedValue('data:image/png;base64,stored');
    const service = accountService();
    vi.mocked(service.updateMyProfile).mockResolvedValueOnce(
      fail({ code: 'SERVER_ERROR', message: 'offline' }),
    );
    const { wrapper } = mountDialog(service, { realAvatar: true, avatarSave });
    await flushPromises();
    const input = wrapper.get('[data-testid="profile-editor-avatar-input"]');
    Object.defineProperty(input.element, 'files', {
      value: [new File(['image'], 'avatar.png', { type: 'image/png' })],
    });
    await input.trigger('change');
    await flushPromises();
    const nickname = wrapper.get('[data-testid="profile-editor-nickname"]');
    await nickname.setValue('Renamed');
    await nickname.trigger('keydown', { key: 'Enter' });
    const save = async () => {
      await wrapper.get('[data-testid="profile-editor-save"]').trigger('click');
      await flushPromises();
    };
    await save();
    expect(avatarSave).not.toHaveBeenCalled();
    expect(wrapper.get('[data-testid="profile-editor-status"]').text()).toContain(
      'Failed to update profile',
    );
    await save();
    expect(avatarSave).toHaveBeenCalledOnce();
    expect(wrapper.get('[data-testid="profile-editor-status"]').text()).toContain(
      'Text saved, avatar pending',
    );
    await save();
    expect(avatarSave).toHaveBeenCalledTimes(2);
    expect(service.updateMyProfile).toHaveBeenCalledTimes(2);
    expect(wrapper.find('[data-testid="profile-editor-footer"]').exists()).toBe(false);
  });

  it('caps bio input and paste at 500 characters and reports only rejected excess', async () => {
    const { wrapper } = mountDialog(accountService());
    await flushPromises();
    const bio = wrapper.get('[data-testid="profile-editor-bio"]');
    await bio.setValue('A'.repeat(500));
    expect(wrapper.find('[data-testid="profile-editor-bio-hint"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="profile-editor-bio-count"]').exists()).toBe(false);
    await bio.setValue('A'.repeat(500) + 'too long');
    expect(bio.element).toHaveProperty('value', 'A'.repeat(500));
    expect(wrapper.get('[data-testid="profile-editor-bio-hint"]').text()).toBe(
      'Bio is limited to 500 characters.',
    );
    expect(bio.attributes('aria-invalid')).toBe('true');
    expect(wrapper.get('[data-testid="profile-editor-bio-count"]').text()).toBe('500/500');
    await wrapper
      .get('[data-testid="profile-editor-nickname"]')
      .trigger('keydown', { key: 'Enter' });
    await wrapper.get('[data-testid="profile-editor-reset"]').trigger('click');
    expect(wrapper.find('[data-testid="profile-editor-bio-hint"]').exists()).toBe(false);
    expect(bio.element).toHaveProperty('value', 'Existing bio');
  });

  it('buffers composing bio input and truncates excess when composition finishes', async () => {
    const { wrapper } = mountDialog(accountService());
    await flushPromises();
    const bio = wrapper.get('[data-testid="profile-editor-bio"]');
    await bio.setValue('A'.repeat(499));
    await bio.trigger('compositionstart');
    (bio.element as HTMLTextAreaElement).value = 'A'.repeat(499) + '你好';
    await bio.trigger('input');
    expect(wrapper.find('[data-testid="profile-editor-bio-hint"]').exists()).toBe(false);
    await bio.trigger('compositionend');
    expect(bio.element).toHaveProperty('value', 'A'.repeat(499) + '你');
    expect(wrapper.get('[data-testid="profile-editor-bio-hint"]').attributes('role')).toBe('alert');
  });

  it('opens with inline persisted values and saves through the account service', async () => {
    const service = accountService();
    const { wrapper, open } = mountDialog(service);
    await flushPromises();

    expect(dialog(wrapper).exists()).toBe(true);
    expect(wrapper.get('[data-testid="profile-editor-nickname"]').element).toHaveProperty(
      'value',
      'Guest 4827',
    );
    expect(wrapper.get('[data-testid="profile-editor-bio"]').element).toHaveProperty(
      'value',
      'Existing bio',
    );
    expect(wrapper.find('[data-testid="profile-editor-prompt"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="profile-editor-avatar"]').attributes('data-avatar-url')).toBe(
      '',
    );

    await wrapper.get('[data-testid="profile-editor-nickname"]').setValue('Renamed');
    await wrapper
      .get('[data-testid="profile-editor-nickname"]')
      .trigger('keydown', { key: 'Enter' });
    expect(prompt(wrapper).text()).toContain("Don't forget to save your changes!");

    await wrapper.get('[data-testid="profile-editor-save"]').trigger('click');
    await flushPromises();

    expect(service.updateMyProfile).toHaveBeenCalledWith({ nickname: 'Renamed' });
    // Saved: the bar disappears while the dialog stays open.
    expect(wrapper.find('[data-testid="profile-editor-prompt"]').exists()).toBe(false);
    expect(open.value).toBe(true);
    expect(wrapper.get('[data-testid="profile-editor-nickname"]').element).toHaveProperty(
      'value',
      'Renamed',
    );
  });

  it('resets every field to the values captured when the dialog opened', async () => {
    const { wrapper } = mountDialog(accountService());
    await flushPromises();

    await wrapper.get('[data-testid="profile-editor-nickname"]').setValue('Renamed');
    await wrapper
      .get('[data-testid="profile-editor-nickname"]')
      .trigger('keydown', { key: 'Enter' });
    await wrapper.get('[data-testid="profile-editor-bio"]').setValue('New bio');
    await wrapper
      .get('[data-testid="profile-editor-nickname"]')
      .trigger('keydown', { key: 'Enter' });
    expect(wrapper.find('[data-testid="profile-editor-prompt"]').exists()).toBe(true);

    await wrapper.get('[data-testid="profile-editor-reset"]').trigger('click');

    expect(wrapper.get('[data-testid="profile-editor-nickname"]').element).toHaveProperty(
      'value',
      'Guest 4827',
    );
    expect(wrapper.get('[data-testid="profile-editor-bio"]').element).toHaveProperty(
      'value',
      'Existing bio',
    );
    expect(wrapper.find('[data-testid="profile-editor-prompt"]').exists()).toBe(false);
  });

  it('shakes and keeps the dialog open when the close button discards unsaved edits', async () => {
    const { wrapper, open } = mountDialog(accountService());
    await flushPromises();

    await wrapper.get('[data-testid="profile-editor-nickname"]').setValue('Renamed');
    await wrapper
      .get('[data-testid="profile-editor-nickname"]')
      .trigger('keydown', { key: 'Enter' });
    await wrapper.get('[data-testid="profile-editor-close"]').trigger('click');

    expect(open.value).toBe(true);
    expect(dialog(wrapper).attributes('data-guard')).toBe('alert');
    expect(dialog(wrapper).attributes('data-shake-attempts')).toBe('1');

    // A second attempt replays the shake and escalates the counter.
    await wrapper.get('[data-testid="profile-editor-close"]').trigger('click');
    expect(dialog(wrapper).attributes('data-shake-attempts')).toBe('2');
    expect(dialog(wrapper).attributes('data-guard')).toBe('alert');
  });

  it('guards Escape and outside clicks only while the draft is dirty', async () => {
    const { wrapper, open } = mountDialog(accountService());
    await flushPromises();
    const root = () => wrapper.getComponent({ name: 'DialogStub' });
    const content = () => wrapper.getComponent({ name: 'DialogContentStub' });

    // Clean: the root dismissal is accepted and the dialog closes.
    content().vm.$emit('escapeKeyDown', new KeyboardEvent('keydown', { key: 'Escape' }));
    root().vm.$emit('update:open', false);
    await flushPromises();
    expect(open.value).toBe(false);

    // Dirty: both dismissal paths are cancelled and the draft survives.
    await wrapper.setProps({ open: true });
    await flushPromises();
    await wrapper.get('[data-testid="profile-editor-bio"]').setValue('New bio');
    await wrapper
      .get('[data-testid="profile-editor-nickname"]')
      .trigger('keydown', { key: 'Enter' });
    const escape = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    content().vm.$emit('escapeKeyDown', escape);
    expect(escape.defaultPrevented).toBe(true);
    root().vm.$emit('update:open', false);
    await flushPromises();
    expect(wrapper.props('open')).toBe(true);
    expect(dialog(wrapper).attributes('data-guard')).toBe('alert');

    const outside = new Event('pointerdown', { cancelable: true });
    content().vm.$emit('pointerDownOutside', outside);
    expect(outside.defaultPrevented).toBe(true);
    root().vm.$emit('update:open', false);
    await flushPromises();
    expect(wrapper.props('open')).toBe(true);
    expect(dialog(wrapper).attributes('data-guard')).toBe('alert');
    expect(wrapper.get('[data-testid="profile-editor-bio"]').element).toHaveProperty(
      'value',
      'New bio',
    );
  });

  it('keeps the draft and lets the user retry when saving fails', async () => {
    const service = accountService({
      updateMyProfile: vi.fn().mockResolvedValue(fail({ code: 'SERVER_ERROR', message: 'nope' })),
    });
    const { wrapper } = mountDialog(service);
    await flushPromises();

    await wrapper.get('[data-testid="profile-editor-bio"]').setValue('Draft bio');
    await wrapper
      .get('[data-testid="profile-editor-nickname"]')
      .trigger('keydown', { key: 'Enter' });
    await wrapper.get('[data-testid="profile-editor-save"]').trigger('click');
    await flushPromises();

    expect(wrapper.get('[data-testid="profile-editor-bio"]').element).toHaveProperty(
      'value',
      'Draft bio',
    );
    expect(wrapper.find('[data-testid="profile-editor-prompt"]').exists()).toBe(true);
    expect(
      wrapper.get('[data-testid="profile-editor-save"]').attributes('disabled'),
    ).toBeUndefined();

    await wrapper.get('[data-testid="profile-editor-save"]').trigger('click');
    await flushPromises();
    expect((service.updateMyProfile as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(2);
  });

  it('disables duplicate submits while a save is in flight', async () => {
    let resolveSave: (value: unknown) => void = () => undefined;
    const pending = new Promise((resolve) => {
      resolveSave = resolve;
    });
    const service = accountService({ updateMyProfile: vi.fn().mockReturnValue(pending) });
    const { wrapper } = mountDialog(service);
    await flushPromises();

    await wrapper.get('[data-testid="profile-editor-nickname"]').setValue('Renamed');
    await wrapper
      .get('[data-testid="profile-editor-nickname"]')
      .trigger('keydown', { key: 'Enter' });
    const save = wrapper.get('[data-testid="profile-editor-save"]');
    await save.trigger('click');
    await save.trigger('click');
    expect((save.element as HTMLButtonElement).disabled).toBe(true);
    expect((service.updateMyProfile as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);

    resolveSave({
      ok: true,
      data: {
        account: {
          ...storedAccount,
          profile: { ...storedAccount.profile, nickname: 'Renamed' },
        },
        cloudIdentity: null,
      },
    });
    await flushPromises();
    // Saved once: the bar (and its disabled button) is gone.
    expect(wrapper.find('[data-testid="profile-editor-prompt"]').exists()).toBe(false);
  });

  it('blocks a 1-character nickname, shows the field hint and never calls the service', async () => {
    const service = accountService();
    const { wrapper } = mountDialog(service);
    await flushPromises();

    await wrapper.get('[data-testid="profile-editor-nickname"]').setValue('A');
    await wrapper
      .get('[data-testid="profile-editor-nickname"]')
      .trigger('keydown', { key: 'Enter' });

    expect(wrapper.get('[data-testid="profile-editor-nickname-hint"]').text()).toBe(
      'Nickname must be 2–20 characters.',
    );
    expect(
      (wrapper.get('[data-testid="profile-editor-save"]').element as HTMLButtonElement).disabled,
    ).toBe(true);

    await wrapper.get('[data-testid="profile-editor-save"]').trigger('click');
    await flushPromises();

    expect(service.updateMyProfile).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('blocks a 21-character nickname even when maxlength is bypassed', async () => {
    const service = accountService();
    const { wrapper } = mountDialog(service);
    await flushPromises();

    await wrapper.get('[data-testid="profile-editor-nickname"]').setValue('A'.repeat(21));
    await wrapper
      .get('[data-testid="profile-editor-nickname"]')
      .trigger('keydown', { key: 'Enter' });

    expect(wrapper.find('[data-testid="profile-editor-nickname-hint"]').exists()).toBe(true);
    expect(
      (wrapper.get('[data-testid="profile-editor-save"]').element as HTMLButtonElement).disabled,
    ).toBe(true);

    await wrapper.get('[data-testid="profile-editor-save"]').trigger('click');
    await flushPromises();

    expect(service.updateMyProfile).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it.each([2, 20])('saves a %i-character nickname at the boundary', async (length) => {
    const service = accountService();
    const { wrapper } = mountDialog(service);
    await flushPromises();

    const nickname = 'A'.repeat(length);
    await wrapper.get('[data-testid="profile-editor-nickname"]').setValue(nickname);
    await wrapper
      .get('[data-testid="profile-editor-nickname"]')
      .trigger('keydown', { key: 'Enter' });

    expect(wrapper.find('[data-testid="profile-editor-nickname-hint"]').exists()).toBe(false);
    const save = wrapper.get('[data-testid="profile-editor-save"]');
    expect((save.element as HTMLButtonElement).disabled).toBe(false);

    await save.trigger('click');
    await flushPromises();

    expect(service.updateMyProfile).toHaveBeenCalledWith({ nickname });
  });
});
