import { defineComponent, h, nextTick, ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fail, ok, type Result } from '@memoflow/transport-contracts/result';
import { decodeMobilePairingInvite, encodeMobilePairingInvite } from '@memoflow/desktop-contracts';
import type {
  MobilePairingGrantDTO,
  MobilePairingInviteDTO,
  MobilePairingStatusDTO,
} from '@memoflow/desktop-contracts';
import { DESKTOP_ACCESS_SNAPSHOT_KEY, MOBILE_PAIRING_SERVICE_KEY } from '../../di/keys';
import enSetting from '../../locales/en-US/setting';
import zhSetting from '../../locales/zh-CN/setting';
import MobilePairingSettingsSection from './MobilePairingSettingsSection.vue';

const confirmMock = vi.hoisted(() => vi.fn(async () => true));
const toastMocks = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
}));

vi.mock('@memoflow/ui-vue-shadcn', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@memoflow/ui-vue-shadcn')>()),
  useConfirm: confirmMock,
}));
vi.mock('vue-sonner', () => ({ toast: toastMocks }));

const disabledStatus = (): MobilePairingStatusDTO => ({
  profileId: 'profile-a',
  remoteAccessEnabled: false,
  lanBaseUrls: [],
});

const enabledStatus = (): MobilePairingStatusDTO => ({
  profileId: 'profile-a',
  remoteAccessEnabled: true,
  lanBaseUrls: ['http://192.168.1.20:4001'],
});

const futureInvite = (): MobilePairingInviteDTO => ({
  code: 'MFPAIR1:pairing-code',
  qrUri: 'memoflow://pair?code=MFPAIR1%3Apairing-code',
  baseUrl: 'http://192.168.1.20:4001',
  expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
  label: 'Phone',
});

const grant = (id: string, label?: string): MobilePairingGrantDTO => ({
  id,
  scopes: ['orchestration:read'],
  ...(label ? { label } : {}),
  createdAt: '2026-12-23T11:00:00.000Z',
  expiresAt: '2026-12-23T12:10:00.000Z',
  profileId: 'profile-a',
  identityId: 'identity-a',
  environmentId: 'environment-a',
});

interface HarnessOptions {
  locale?: string;
  status?: MobilePairingStatusDTO;
  grants?: MobilePairingGrantDTO[];
  profileId?: string | null;
  failFirstStatus?: { code: string; message: string };
  holdFirstStatus?: boolean;
}

function createHarness(options: HarnessOptions = {}) {
  let currentStatus = structuredClone(options.status ?? disabledStatus());
  let currentGrants = structuredClone(options.grants ?? []);
  let changedListener: ((...args: unknown[]) => void) | null = null;
  let failFirstStatus = options.failFirstStatus;
  let heldResolved = false;
  let resolveHeld: ((value: Result<MobilePairingStatusDTO>) => void) | null = null;
  const heldPromise = options.holdFirstStatus
    ? new Promise<Result<MobilePairingStatusDTO>>((resolve) => {
        resolveHeld = resolve;
      })
    : null;
  const off = vi.fn();

  const service = {
    getStatus: vi.fn(async (_profileId: string): Promise<Result<MobilePairingStatusDTO>> => {
      if (heldPromise && !heldResolved) {
        heldResolved = true;
        return heldPromise;
      }
      if (failFirstStatus) {
        const failure = failFirstStatus;
        failFirstStatus = undefined;
        return fail(failure);
      }
      return ok(structuredClone(currentStatus));
    }),
    setRemoteAccess: vi.fn(async (_profileId: string, enabled: boolean) => {
      currentStatus = {
        ...currentStatus,
        remoteAccessEnabled: enabled,
        lanBaseUrls: enabled ? ['http://192.168.1.20:4001'] : [],
      };
      return ok(structuredClone(currentStatus));
    }),
    createInvite: vi.fn(async (_profileId: string): Promise<Result<MobilePairingInviteDTO>> =>
      ok(futureInvite()),
    ),
    listGrants: vi.fn(async (_profileId: string) => ok(structuredClone(currentGrants))),
    revokeGrant: vi.fn(async (_profileId: string, grantId: string) => {
      const before = currentGrants.length;
      currentGrants = currentGrants.filter((entry) => entry.id !== grantId);
      return ok({ revoked: currentGrants.length < before });
    }),
    revokeAll: vi.fn(async (_profileId: string) => {
      const revoked = currentGrants.length;
      currentGrants = [];
      return ok({ revoked, failed: 0 });
    }),
    subscribe: vi.fn((listener: (...args: unknown[]) => void) => {
      changedListener = listener;
      return off;
    }),
  };

  const profileId = options.profileId === undefined ? 'profile-a' : options.profileId;
  const accessSnapshot = ref(
    profileId
      ? {
          profile: { profileId },
          unlockState: 'UNLOCKED' as const,
        }
      : null,
  );

  const i18n = createI18n({
    legacy: false,
    locale: options.locale ?? 'en-US',
    messages: {
      'en-US': { setting: enSetting },
      'zh-CN': { setting: zhSetting },
    },
  });

  const wrapper = mount(MobilePairingSettingsSection, {
    global: {
      plugins: [i18n],
      provide: {
        [MOBILE_PAIRING_SERVICE_KEY as symbol]: service,
        [DESKTOP_ACCESS_SNAPSHOT_KEY as symbol]: accessSnapshot,
      },
      stubs: {
        Button: defineComponent({
          inheritAttrs: false,
          props: { disabled: { type: Boolean, default: false } },
          emits: ['click'],
          setup(props, { attrs, emit, slots }) {
            return () =>
              h(
                'button',
                {
                  ...attrs,
                  disabled: props.disabled,
                  onClick: () => {
                    if (!props.disabled) emit('click');
                  },
                },
                slots.default?.(),
              );
          },
        }),
        Switch: defineComponent({
          inheritAttrs: false,
          props: {
            modelValue: { type: Boolean, default: false },
            disabled: { type: Boolean, default: false },
          },
          emits: ['update:modelValue'],
          setup(props, { attrs, emit }) {
            return () =>
              h('button', {
                ...attrs,
                role: 'switch',
                'aria-checked': props.modelValue ? 'true' : 'false',
                disabled: props.disabled,
                onClick: () => {
                  if (!props.disabled) emit('update:modelValue', !props.modelValue);
                },
              });
          },
        }),
        Skeleton: defineComponent({
          inheritAttrs: false,
          setup(_, { attrs }) {
            return () => h('div', attrs);
          },
        }),
      },
    },
  });

  return {
    wrapper,
    service,
    off,
    accessSnapshot,
    setServerStatus(value: MobilePairingStatusDTO) {
      currentStatus = structuredClone(value);
    },
    emitChanged(payload: unknown) {
      changedListener?.(payload);
    },
    resolveHeldStatus(value: Result<MobilePairingStatusDTO>) {
      resolveHeld?.(value);
    },
  };
}

const mounted: Array<ReturnType<typeof createHarness>['wrapper']> = [];

function harness(options?: HarnessOptions) {
  const h = createHarness(options);
  mounted.push(h.wrapper);
  return h;
}

let clipboardWriteText: ReturnType<typeof vi.fn>;

beforeEach(() => {
  confirmMock.mockReset();
  confirmMock.mockResolvedValue(true);
  toastMocks.success.mockReset();
  toastMocks.error.mockReset();
  clipboardWriteText = vi.fn(async () => {});
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: clipboardWriteText },
    configurable: true,
  });
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  vi.useRealTimers();
});

describe('MobilePairingSettingsSection', () => {
  it('shows loading skeleton while the status is pending', async () => {
    const h = harness({ holdFirstStatus: true });
    await nextTick();
    expect(h.wrapper.find('[data-testid="mobile-pairing-loading"]').exists()).toBe(true);
    expect(h.wrapper.find('[data-testid="mobile-pairing-remote-access"]').exists()).toBe(false);

    h.resolveHeldStatus(ok(disabledStatus()));
    await flushPromises();
    expect(h.wrapper.find('[data-testid="mobile-pairing-loading"]').exists()).toBe(false);
    expect(h.wrapper.find('[data-testid="mobile-pairing-remote-access"]').exists()).toBe(true);
  });

  it('explains the default-off state and hides invite and grant areas while off', async () => {
    const h = harness({ locale: 'zh-CN' });
    await flushPromises();

    expect(h.service.getStatus).toHaveBeenCalledWith('profile-a');
    expect(h.service.listGrants).not.toHaveBeenCalled();
    expect(h.wrapper.text()).toContain(
      '开启后，同一局域网内的手机可凭一次性配对码连接本机。默认关闭。',
    );
    expect(
      h.wrapper.get('[data-testid="mobile-pairing-remote-access"]').attributes('aria-checked'),
    ).toBe('false');
    expect(h.wrapper.find('[data-testid="mobile-pairing-invite-card"]').exists()).toBe(false);
    expect(h.wrapper.find('[data-testid="mobile-pairing-grants-card"]').exists()).toBe(false);
  });

  it('enables remote access without confirmation and loads LAN candidates and grants', async () => {
    const h = harness({ status: disabledStatus() });
    await flushPromises();

    await h.wrapper.get('[data-testid="mobile-pairing-remote-access"]').trigger('click');
    await flushPromises();

    expect(confirmMock).not.toHaveBeenCalled();
    expect(h.service.setRemoteAccess).toHaveBeenCalledWith('profile-a', true);
    expect(h.service.getStatus.mock.calls.length).toBeGreaterThan(1);
    expect(h.service.listGrants).toHaveBeenCalledWith('profile-a');
    expect(h.wrapper.find('[data-testid="mobile-pairing-generate"]').exists()).toBe(true);
    expect(h.wrapper.get('[data-testid="mobile-pairing-lan-addresses"]').text()).toContain(
      'http://192.168.1.20:4001',
    );
  });

  it('shows a clear empty LAN message when no addresses are returned', async () => {
    const h = harness({
      locale: 'zh-CN',
      status: { profileId: 'profile-a', remoteAccessEnabled: true, lanBaseUrls: [] },
    });
    await flushPromises();
    expect(h.wrapper.get('[data-testid="mobile-pairing-no-lan-addresses"]').text()).toContain(
      '未检测到局域网地址',
    );
    expect(h.wrapper.find('[data-testid="mobile-pairing-grants-empty"]').exists()).toBe(true);
    expect(
      h.wrapper.get('[data-testid="mobile-pairing-revoke-all"]').attributes('disabled'),
    ).toBeDefined();
  });

  it('requires confirmation before disabling and disables related controls while pending', async () => {
    const h = harness({
      locale: 'zh-CN',
      status: enabledStatus(),
      grants: [grant('grant-1', 'Phone')],
    });
    await flushPromises();

    let resolveConfirm!: (value: boolean) => void;
    confirmMock.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        resolveConfirm = resolve;
      }),
    );

    await h.wrapper.get('[data-testid="mobile-pairing-remote-access"]').trigger('click');
    await nextTick();

    expect(confirmMock).toHaveBeenCalledOnce();
    expect(confirmMock.mock.calls[0]?.[0]).toMatchObject({ variant: 'destructive' });
    expect(confirmMock.mock.calls[0]?.[0]?.description).toContain(
      '关闭将撤销未消费配对码，并回到仅本机监听',
    );
    expect(h.service.setRemoteAccess).not.toHaveBeenCalled();
    expect(
      h.wrapper.get('[data-testid="mobile-pairing-revoke-grant-1"]').attributes('disabled'),
    ).toBeDefined();

    resolveConfirm(false);
    await flushPromises();
    expect(h.service.setRemoteAccess).not.toHaveBeenCalled();
    expect(
      h.wrapper.get('[data-testid="mobile-pairing-remote-access"]').attributes('aria-checked'),
    ).toBe('true');

    confirmMock.mockImplementationOnce(async () => true);
    await h.wrapper.get('[data-testid="mobile-pairing-remote-access"]').trigger('click');
    await flushPromises();

    expect(h.service.setRemoteAccess).toHaveBeenCalledWith('profile-a', false);
    expect(
      h.wrapper.get('[data-testid="mobile-pairing-remote-access"]').attributes('aria-checked'),
    ).toBe('false');
    expect(h.wrapper.find('[data-testid="mobile-pairing-invite-card"]').exists()).toBe(false);
    expect(h.wrapper.find('[data-testid="mobile-pairing-grants-card"]').exists()).toBe(false);
  });

  it('generates a code, copies code and URI with transient toast feedback, and closes it in memory', async () => {
    const h = harness({ status: enabledStatus() });
    await flushPromises();

    await h.wrapper.get('[data-testid="mobile-pairing-generate"]').trigger('click');
    await flushPromises();

    const invite = futureInvite();
    expect(h.service.createInvite).toHaveBeenCalledWith('profile-a');
    expect(h.wrapper.get('[data-testid="mobile-pairing-invite-code"]').text()).toBe(invite.code);
    expect(h.wrapper.get('[data-testid="mobile-pairing-invite-uri"]').text()).toBe(invite.qrUri);
    expect(h.wrapper.get('[data-testid="mobile-pairing-invite-expiry"]').text()).toContain(
      'Expires at:',
    );
    expect(h.wrapper.get('[data-testid="mobile-pairing-invite-expiry"]').text()).toMatch(
      /\d{2}:\d{2}/,
    );

    await h.wrapper.get('[data-testid="mobile-pairing-copy-code"]').trigger('click');
    await flushPromises();
    expect(clipboardWriteText).toHaveBeenCalledWith(invite.code);
    expect(toastMocks.success).toHaveBeenCalledWith('Copied to clipboard');

    clipboardWriteText.mockRejectedValueOnce(new Error('denied'));
    await h.wrapper.get('[data-testid="mobile-pairing-copy-uri"]').trigger('click');
    await flushPromises();
    expect(toastMocks.error).toHaveBeenCalledWith(
      'Copy failed. Select the text and copy manually.',
    );

    await h.wrapper.get('[data-testid="mobile-pairing-close-invite"]').trigger('click');
    await flushPromises();
    expect(h.wrapper.find('[data-testid="mobile-pairing-invite-code"]').exists()).toBe(false);
    expect(h.wrapper.find('[data-testid="mobile-pairing-generate"]').exists()).toBe(true);
    expect(h.service.revokeGrant).not.toHaveBeenCalled();
  });

  it('copies a loopback invitation for the same desktop without changing the grant', async () => {
    const fixture = harness({ status: enabledStatus() });
    await flushPromises();
    const invite = futureInvite();
    const payload = {
      version: 1 as const,
      baseUrl: invite.baseUrl,
      expiresAt: invite.expiresAt,
      identityId: 'identity-a',
      profileId: 'profile-a',
      environmentId: 'env',
      grantId: 'grant',
      credential: 'test-invite',
    };
    fixture.service.createInvite.mockResolvedValueOnce(
      ok({ ...invite, code: encodeMobilePairingInvite(payload) }),
    );
    await fixture.wrapper.get('[data-testid="mobile-pairing-generate"]').trigger('click');
    await flushPromises();
    await fixture.wrapper.get('[data-testid="copy-browser-code"]').trigger('click');
    expect(decodeMobilePairingInvite(clipboardWriteText.mock.calls[0]![0])).toEqual({
      ...payload,
      baseUrl: 'http://127.0.0.1:4001',
    });
  });

  it('falls back to the enabled idle state with an expired notice when the invite expires', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date('2026-12-23T12:00:00.000Z'));
    const h = harness({ status: enabledStatus(), locale: 'zh-CN' });
    await flushPromises();

    const expiring = {
      ...futureInvite(),
      expiresAt: '2026-12-23T12:00:02.000Z',
    };
    h.service.createInvite.mockResolvedValueOnce(ok(expiring));

    await h.wrapper.get('[data-testid="mobile-pairing-generate"]').trigger('click');
    await flushPromises();
    expect(h.wrapper.find('[data-testid="mobile-pairing-invite-code"]').exists()).toBe(true);

    vi.advanceTimersByTime(3000);
    await nextTick();
    await flushPromises();
    await nextTick();

    expect(h.wrapper.find('[data-testid="mobile-pairing-invite-code"]').exists()).toBe(false);
    expect(h.wrapper.get('[data-testid="mobile-pairing-invite-expired"]').text()).toContain(
      '配对码已过期',
    );
    expect(h.wrapper.find('[data-testid="mobile-pairing-generate"]').exists()).toBe(true);
  });

  it('confirms single and all grant revocations before invoking IPC and shows the empty state', async () => {
    const h = harness({
      locale: 'zh-CN',
      status: enabledStatus(),
      grants: [grant('grant-1', 'Alice Phone'), grant('grant-2')],
    });
    await flushPromises();

    expect(h.wrapper.get('[data-testid="mobile-pairing-grant-grant-1"]').text()).toContain(
      'Alice Phone',
    );
    expect(h.wrapper.get('[data-testid="mobile-pairing-grant-grant-2"]').text()).toContain(
      '未命名设备',
    );
    expect(h.wrapper.get('[data-testid="mobile-pairing-grant-grant-1"]').text()).toContain(
      '创建时间：',
    );

    confirmMock.mockResolvedValueOnce(false);
    await h.wrapper.get('[data-testid="mobile-pairing-revoke-grant-1"]').trigger('click');
    await flushPromises();
    expect(h.service.revokeGrant).not.toHaveBeenCalled();

    confirmMock.mockResolvedValueOnce(true);
    await h.wrapper.get('[data-testid="mobile-pairing-revoke-grant-1"]').trigger('click');
    await flushPromises();
    expect(h.service.revokeGrant).toHaveBeenCalledWith('profile-a', 'grant-1');
    expect(h.wrapper.find('[data-testid="mobile-pairing-grant-grant-1"]').exists()).toBe(false);

    expect(confirmMock.mock.calls.at(-1)?.[0]?.description).toContain('未消费配对码');
    expect(confirmMock.mock.calls.at(-1)?.[0]?.description).not.toContain('解除');

    confirmMock.mockResolvedValueOnce(false);
    await h.wrapper.get('[data-testid="mobile-pairing-revoke-all"]').trigger('click');
    await flushPromises();
    expect(h.service.revokeAll).not.toHaveBeenCalled();

    confirmMock.mockResolvedValueOnce(true);
    await h.wrapper.get('[data-testid="mobile-pairing-revoke-all"]').trigger('click');
    await flushPromises();
    expect(h.service.revokeAll).toHaveBeenCalledWith('profile-a');
    expect(h.wrapper.get('[data-testid="mobile-pairing-grants-empty"]').text()).toContain(
      '当前没有未消费的配对码',
    );
  });

  it('reloads authoritative status on CHANGED events and unsubscribes on unmount', async () => {
    const h = harness({ status: disabledStatus() });
    await flushPromises();
    const initialCalls = h.service.getStatus.mock.calls.length;

    h.emitChanged(enabledStatus());
    await flushPromises();
    expect(h.service.getStatus.mock.calls.length).toBeGreaterThan(initialCalls);
    expect(h.wrapper.find('[data-testid="mobile-pairing-generate"]').exists()).toBe(false);

    h.setServerStatus(enabledStatus());
    h.emitChanged(disabledStatus());
    await flushPromises();
    expect(h.wrapper.find('[data-testid="mobile-pairing-generate"]').exists()).toBe(true);

    h.wrapper.unmount();
    expect(h.off).toHaveBeenCalledOnce();
  });

  it('surfaces IPC errors with the backend reason instead of staying silent', async () => {
    const loadingError = harness({
      locale: 'zh-CN',
      failFirstStatus: { code: 'PROFILE_UNAVAILABLE', message: '当前账户不可用' },
    });
    await flushPromises();
    expect(loadingError.wrapper.get('[data-testid="mobile-pairing-load-error"]').text()).toContain(
      '无法访问手机配对：当前账户不可用',
    );

    const actionError = harness({ status: enabledStatus(), locale: 'en-US' });
    await flushPromises();
    actionError.service.createInvite.mockResolvedValueOnce(
      fail({ code: 'LAN_ADDRESS_UNAVAILABLE', message: '未找到可用的局域网地址' }),
    );
    await actionError.wrapper.get('[data-testid="mobile-pairing-generate"]').trigger('click');
    await flushPromises();
    expect(actionError.wrapper.get('[data-testid="mobile-pairing-action-error"]').text()).toContain(
      'Could not generate a pairing code: 未找到可用的局域网地址',
    );
  });

  it('shows an explicit error when no active profile is available', async () => {
    const h = harness({ locale: 'zh-CN', profileId: null });
    await flushPromises();
    expect(h.service.getStatus).not.toHaveBeenCalled();
    expect(h.wrapper.get('[data-testid="mobile-pairing-load-error"]').text()).toContain(
      '无法访问手机配对：请先解锁并进入账户',
    );
  });
});
