/** @vitest-environment happy-dom */

import { flushPromises, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { describe, expect, it, vi } from 'vitest';
import { ok } from '@memoflow/transport-contracts/result';
import type { DesktopSyncSnapshotDTO, ProfileCloudState } from '@memoflow/desktop-contracts';
import { DESKTOP_SYNC_STATUS_SERVICE_KEY } from '../../di/keys';
import type { DesktopSyncStatusService } from '../../di/types';
import SyncStatusIndicator from './SyncStatusIndicator.vue';
import { installShellTestCleanup } from '../../test/shell-cleanup';
import enShell from '../../locales/en-US/shell';
import zhShell from '../../locales/zh-CN/shell';

installShellTestCleanup();

function createTestI18n(locale: 'en-US' | 'zh-CN' = 'en-US') {
  return createI18n({
    legacy: false,
    locale,
    messages: {
      'en-US': { shell: enShell },
      'zh-CN': { shell: zhShell },
    },
  });
}

const popoverStubs = {
  Popover: {
    props: ['open'],
    emits: ['update:open'],
    template: '<div data-testid="popover"><slot /></div>',
  },
  PopoverTrigger: {
    template: '<div><slot /></div>',
  },
  PopoverContent: {
    template: '<div><slot /></div>',
  },
};

function snapshot(
  overrides: {
    business?: Partial<DesktopSyncSnapshotDTO['business']>;
    profile?: Partial<DesktopSyncSnapshotDTO['profile']>;
  } = {},
): DesktopSyncSnapshotDTO {
  return {
    business: {
      phase: 'synced',
      hasSynced: true,
      lastSyncedAt: 1_700_000_000_000,
      errorCategory: null,
      pending: false,
      upload: {
        pendingCount: 0,
        lastUploadedAt: null,
        lastFailureAt: null,
        failureCategory: null,
        failureCode: null,
      },
      ...overrides.business,
    },
    profile: {
      pendingFields: [],
      lastSyncedAt: null,
      failureCategory: null,
      ...overrides.profile,
    },
  };
}

function createService(initial: DesktopSyncSnapshotDTO) {
  const listeners = new Set<(value: DesktopSyncSnapshotDTO) => void>();
  const service: DesktopSyncStatusService = {
    getSnapshot: vi.fn(async () => ok(initial)),
    syncNow: vi.fn(async () => ok(initial)),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    service,
    emit(next: DesktopSyncSnapshotDTO) {
      for (const listener of listeners) listener(next);
    },
  };
}

function mountIndicator(
  options: {
    snapshot?: DesktopSyncSnapshotDTO;
    service?: DesktopSyncStatusService | null;
    cloudAccountBound?: boolean;
    cloudState?: ProfileCloudState;
    avatarPending?: boolean;
    avatarAlignedAt?: number | null;
    locale?: 'en-US' | 'zh-CN';
  } = {},
) {
  const harness = createService(options.snapshot ?? snapshot());
  return {
    harness,
    wrapper: mount(SyncStatusIndicator, {
      props: {
        cloudAccountBound: options.cloudAccountBound ?? true,
        cloudState: options.cloudState ?? 'ONLINE',
        avatarPending: options.avatarPending ?? false,
        avatarAlignedAt: options.avatarAlignedAt ?? null,
      },
      global: {
        plugins: [createTestI18n(options.locale)],
        provide: {
          ...(options.service === null
            ? {}
            : {
                [DESKTOP_SYNC_STATUS_SERVICE_KEY as symbol]: options.service ?? harness.service,
              }),
        },
        stubs: popoverStubs,
      },
    }),
  };
}

describe('SyncStatusIndicator', () => {
  it('offers cloud connection for a local account and shows unavailable capability honestly', async () => {
    const local = mountIndicator({ cloudAccountBound: false });
    await flushPromises();
    expect(
      local.wrapper.get('[data-testid="sync-status-indicator"]').attributes('data-state'),
    ).toBe('unbound');
    await local.wrapper.get('[data-testid="sync-status-indicator"]').trigger('click');
    expect(local.wrapper.emitted('connect-cloud')).toHaveLength(1);
    expect(local.harness.service.syncNow).not.toHaveBeenCalled();

    const web = mountIndicator({ service: null });
    await flushPromises();
    expect(
      web.wrapper.get('[data-testid="sync-status-indicator"]').attributes('disabled'),
    ).toBeDefined();
    expect(web.wrapper.get('[data-testid="sync-status-indicator"]').attributes('data-state')).toBe(
      'unavailable',
    );
  });

  it('shows the synced state without a badge and the latest sync time', async () => {
    const { wrapper } = mountIndicator();
    await flushPromises();

    const button = wrapper.get('[data-testid="sync-status-indicator"]');
    expect(button.attributes('data-state')).toBe('synced');
    expect(wrapper.find('[data-testid="sync-status-badge"]').exists()).toBe(false);
    expect(button.attributes('title')).toContain('last sync');
    expect(wrapper.get('[data-testid="sync-status-all-synced"]').text()).toContain(
      'Everything is synced',
    );
  });

  it('shows a numeric badge and both profile and business pending entries', async () => {
    const { wrapper } = mountIndicator({
      snapshot: snapshot({
        business: {
          phase: 'connecting',
          hasSynced: false,
          lastSyncedAt: null,
          pending: true,
        },
        profile: {
          pendingFields: [
            { field: 'nickname', value: 'Next Name' },
            { field: 'bio', value: '' },
          ],
        },
      }),
      avatarPending: true,
    });
    await flushPromises();

    expect(wrapper.get('[data-testid="sync-status-indicator"]').attributes('data-state')).toBe(
      'pending',
    );
    expect(wrapper.get('[data-testid="sync-status-badge"]').text()).toBe('4');
    expect(wrapper.get('[data-testid="sync-status-profile-item-nickname"]').text()).toContain(
      'Next Name',
    );
    expect(wrapper.get('[data-testid="sync-status-profile-item-bio"]').text()).toContain('Changed');
    expect(wrapper.get('[data-testid="sync-status-profile-item-avatar"]').text()).toContain(
      'New avatar waiting to upload',
    );
    expect(wrapper.get('[data-testid="sync-status-business-phase"]').text()).toBe('Connecting');
  });

  it('renders the offline note while keeping pending items visible', async () => {
    const { wrapper } = mountIndicator({
      cloudState: 'OFFLINE',
      snapshot: snapshot({
        profile: { pendingFields: [{ field: 'nickname', value: 'Next Name' }] },
      }),
    });
    await flushPromises();

    expect(wrapper.get('[data-testid="sync-status-indicator"]').attributes('data-state')).toBe(
      'offline',
    );
    expect(wrapper.get('[data-testid="sync-status-offline-note"]').text()).toContain(
      'Server unreachable',
    );
    expect(wrapper.find('[data-testid="sync-status-profile-item-nickname"]').exists()).toBe(true);
  });

  it('renders the error category and retries through the canonical sync action', async () => {
    const { wrapper, harness } = mountIndicator({
      snapshot: snapshot({
        business: { phase: 'download_error', errorCategory: 'authorization' },
      }),
    });
    await flushPromises();

    expect(wrapper.get('[data-testid="sync-status-indicator"]').attributes('data-state')).toBe(
      'error',
    );
    expect(wrapper.get('[data-testid="sync-status-error"]').text()).toContain('Sign-in expired');

    await wrapper.get('[data-testid="sync-status-sync-now"]').trigger('click');
    await flushPromises();

    expect(harness.service.syncNow).toHaveBeenCalledOnce();
    expect(wrapper.emitted('request-avatar-refresh')).toHaveLength(1);
  });

  it('shows queued upload rows and the last upload failure instead of claiming synced', async () => {
    const { wrapper } = mountIndicator({
      snapshot: snapshot({
        business: {
          phase: 'upload_error',
          hasSynced: true,
          errorCategory: 'server',
          pending: true,
          upload: {
            pendingCount: 3,
            lastUploadedAt: 1_700_000_100_000,
            lastFailureAt: 1_700_000_200_000,
            failureCategory: 'server',
            failureCode: 'PSYNC_UPLOAD_HTTP',
          },
        },
      }),
    });
    await flushPromises();

    expect(wrapper.get('[data-testid="sync-status-indicator"]').attributes('data-state')).toBe(
      'error',
    );
    expect(wrapper.get('[data-testid="sync-status-badge"]').text()).toBe('3');
    expect(wrapper.get('[data-testid="sync-status-upload-pending"]').text()).toContain('3 changes');
    expect(wrapper.get('[data-testid="sync-status-last-uploaded"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="sync-status-business-error"]').text()).toContain(
      'Server temporarily unavailable',
    );
    expect(wrapper.get('[data-testid="sync-status-business-error"]').text()).toContain(
      'PSYNC_UPLOAD_HTTP',
    );
  });

  it('renders and dismisses the cloud-aligned record', async () => {
    const alignedAt = Date.parse('2026-11-07T09:30:00.000Z');
    const { wrapper } = mountIndicator({ avatarAlignedAt: alignedAt });
    await flushPromises();

    expect(wrapper.get('[data-testid="sync-status-aligned"]').text()).toContain(
      'Aligned with a newer cloud version',
    );

    await wrapper.get('[data-testid="sync-status-dismiss-aligned"]').trigger('click');
    expect(wrapper.emitted('dismiss-avatar-alignment')).toHaveLength(1);
  });

  it('guides re-authentication when the cloud state requires reauth', async () => {
    const { wrapper, harness } = mountIndicator({ cloudState: 'REAUTH_REQUIRED' });
    await flushPromises();

    expect(wrapper.get('[data-testid="sync-status-indicator"]').attributes('data-state')).toBe(
      'error',
    );
    expect(wrapper.find('[data-testid="sync-status-alert-dot"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="sync-status-error"]').text()).toContain('Sign-in expired');
    expect(wrapper.get('[data-testid="sync-status-reauth-note"]').text()).toContain(
      'Sign-in has expired. Reauthenticate to resume sync.',
    );
    expect(wrapper.find('[data-testid="sync-status-sync-now"]').exists()).toBe(false);

    const button = wrapper.get('[data-testid="sync-status-reauthenticate"]');
    expect(button.text()).toContain('Reauthenticate this account');

    await button.trigger('click');
    expect(wrapper.emitted('reauthenticate')).toHaveLength(1);
    expect(harness.service.syncNow).not.toHaveBeenCalled();
  });

  it('renders the re-authentication guidance in the active locale', async () => {
    const { wrapper } = mountIndicator({ cloudState: 'REAUTH_REQUIRED', locale: 'zh-CN' });
    await flushPromises();

    expect(wrapper.get('[data-testid="sync-status-reauth-note"]').text()).toContain(
      '登录状态已失效，重新登录后才能继续同步。',
    );
    expect(wrapper.get('[data-testid="sync-status-reauthenticate"]').text()).toContain(
      '重新认证此账号',
    );
  });

  it('returns to retry sync once re-authentication restores the cloud state', async () => {
    const { wrapper, harness } = mountIndicator({ cloudState: 'REAUTH_REQUIRED' });
    await flushPromises();

    await wrapper.get('[data-testid="sync-status-reauthenticate"]').trigger('click');
    await wrapper.setProps({ cloudState: 'ONLINE' });
    harness.emit(snapshot({ business: { phase: 'synced', errorCategory: null } }));
    await flushPromises();

    expect(wrapper.find('[data-testid="sync-status-reauth-note"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="sync-status-reauthenticate"]').exists()).toBe(false);
    await wrapper.get('[data-testid="sync-status-sync-now"]').trigger('click');
    await flushPromises();
    expect(harness.service.syncNow).toHaveBeenCalledOnce();
  });

  it('keeps the local profile and retry entry when re-authentication is cancelled or fails', async () => {
    const { wrapper, harness } = mountIndicator({ cloudState: 'REAUTH_REQUIRED' });
    await flushPromises();

    await wrapper.get('[data-testid="sync-status-reauthenticate"]').trigger('click');
    await flushPromises();

    // The dialog closing without a state change leaves the profile and retry entry intact.
    expect(wrapper.get('[data-testid="sync-status-reauth-note"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="sync-status-reauthenticate"]').isVisible()).toBe(true);
    expect(harness.service.syncNow).not.toHaveBeenCalled();
  });

  it('keeps retrying sync for offline and network failures without asking to sign in again', async () => {
    const offline = mountIndicator({ cloudState: 'OFFLINE' });
    await flushPromises();
    expect(offline.wrapper.find('[data-testid="sync-status-reauthenticate"]').exists()).toBe(false);
    expect(offline.wrapper.find('[data-testid="sync-status-reauth-note"]').exists()).toBe(false);
    await offline.wrapper.get('[data-testid="sync-status-sync-now"]').trigger('click');
    await flushPromises();
    expect(offline.harness.service.syncNow).toHaveBeenCalledOnce();

    const network = mountIndicator({
      snapshot: snapshot({ business: { phase: 'download_error', errorCategory: 'network' } }),
    });
    await flushPromises();
    expect(
      network.wrapper.get('[data-testid="sync-status-indicator"]').attributes('data-state'),
    ).toBe('offline');
    expect(network.wrapper.find('[data-testid="sync-status-reauthenticate"]').exists()).toBe(false);
    await network.wrapper.get('[data-testid="sync-status-sync-now"]').trigger('click');
    await flushPromises();
    expect(network.harness.service.syncNow).toHaveBeenCalledOnce();
  });

  it('keeps the closed-account state disabled without a re-authentication action', async () => {
    const { wrapper, harness } = mountIndicator({ cloudState: 'ACCOUNT_CLOSED' });
    await flushPromises();

    expect(wrapper.find('[data-testid="sync-status-reauthenticate"]').exists()).toBe(false);
    expect(
      wrapper.get('[data-testid="sync-status-sync-now"]').attributes('disabled'),
    ).toBeDefined();
    await wrapper.get('[data-testid="sync-status-sync-now"]').trigger('click');
    expect(harness.service.syncNow).not.toHaveBeenCalled();
  });
});
