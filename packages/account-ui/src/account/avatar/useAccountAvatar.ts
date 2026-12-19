import { computed, inject, onScopeDispose, ref, watch, type Ref } from 'vue';
import { toast } from 'vue-sonner';
import { useAccountUiHost } from '../../account-ui-host';
import type { DesktopAccessSnapshot } from '@memoflow/desktop-contracts';
import type { CloudAvatarScope } from '@memoflow/account-contracts';
import type { AccountClientPort } from '@memoflow/account-client';
import { useAccountStore } from '../stores/account-store';
import { processAvatarFile } from './avatar-image';
import {
  dataUrlToPngBlob,
  EMPTY_CLOUD_AVATAR_SYNC_STATE,
  planCloudAvatarSync,
  registerCloudAvatarRetry,
  type CloudAvatarSyncState,
} from './cloud-avatar-sync';

/**
 * Bumped after a successful save so every mounted surface re-reads the same
 * account avatar without a global event bus. Issue #858.
 */
const avatarRevision = ref(0);

/**
 * Resolve the current account's local avatar and expose the upload action.
 *
 * The local file always wins; `fallbackUrl` is the one-time compatibility read
 * for legacy URL avatars stored before Issue #858.
 *
 * Issue #859: cloud-bound accounts additionally reconcile with the server.
 * Uploads happen in the background after the local write succeeds; failures
 * mark a pending flag and retry on the next mount or `online` event. A pull
 * replaces the local cache only when the server timestamp is newer
 * (last-write-wins, no merge). Local accounts never call these endpoints.
 */
export function useAccountAvatar(fallbackUrl?: () => string | null) {
  const host = useAccountUiHost();
  const store = host ? inject(host.ACCOUNT_AVATAR_STORE_KEY, null) : null;
  const syncStateStore = host ? inject(host.CLOUD_AVATAR_SYNC_STORE_KEY, null) : null;
  const accountService = host
    ? inject<AccountClientPort | null>(host.ACCOUNT_SERVICE_KEY, null)
    : null;
  const snapshot = host
    ? inject<Ref<DesktopAccessSnapshot | null>>(host.DESKTOP_ACCESS_SNAPSHOT_KEY, ref(null))
    : ref<DesktopAccessSnapshot | null>(null);
  const accountStore = useAccountStore();

  const profileId = computed(() => snapshot.value?.profile?.profileId ?? null);
  const accountKey = computed(() => profileId.value ?? accountStore.currentAccount?.id ?? null);

  /**
   * Cloud identity for the active account. Desktop exposes it on the Profile
   * snapshot; the web shell has no desktop snapshot and is always cloud-backed.
   */
  const cloudAccountKey = computed(() => {
    const profile = snapshot.value?.profile;
    if (profile) return profile.cloudAccountId ?? null;
    return accountStore.currentAccount?.id ?? null;
  });
  const isCloudAccount = computed(() => cloudAccountKey.value !== null);

  const localUrl = ref<string | null>(null);
  const isUploading = ref(false);
  /** Incremented on every background cloud-sync failure (short-lived toast hook). */
  const cloudSyncFailed = ref(0);
  /** True while the local avatar still needs to reach the cloud (Issue #874). */
  const cloudSyncPending = ref(false);
  /** Last cloud-newer download that replaced this device's cached avatar. */
  const cloudAlignedAt = ref<number | null>(null);

  // A fresh object per selection also invalidates late A → B → A receipts.
  // The profile and cloud keys are deliberately distinct on Desktop.
  const owner = computed(() => ({
    localKey: accountKey.value,
    cloud: cloudAccountKey.value
      ? { accountKey: cloudAccountKey.value, profileId: profileId.value }
      : null,
  }));
  type Owner = typeof owner.value;
  let disposed = false;
  const active = (selection: Owner) => !disposed && selection === owner.value;

  async function readState(scope: CloudAvatarScope): Promise<CloudAvatarSyncState> {
    return (await syncStateStore?.read(scope)) ?? EMPTY_CLOUD_AVATAR_SYNC_STATE;
  }

  function showState(state: CloudAvatarSyncState): void {
    cloudSyncPending.value = state.pending;
    cloudAlignedAt.value = state.lastAlignedAt;
  }

  async function dismissCloudAlignment(): Promise<void> {
    const selection = owner.value;
    const scope = selection.cloud;
    if (!scope) return;
    const current = await readState(scope);
    if (!active(selection)) return;
    await syncStateStore?.write(scope, { ...current, lastAlignedAt: null });
    if (active(selection)) cloudAlignedAt.value = null;
  }

  async function reconcile(selection: Owner): Promise<void> {
    if (!store) return;
    const revision = avatarRevision.value;
    const unchanged = () =>
      active(selection) && revision === avatarRevision.value && !isUploading.value;
    const local = await store.load(selection.localKey);
    if (!unchanged()) return;
    localUrl.value = local;
    const scope = selection.cloud;
    if (!scope || !accountService) return;
    const state = await readState(scope);
    if (!unchanged()) return;
    showState(state);

    // An unsent edit is authoritative. A metadata outage must not prevent
    // delivery. Failed requests leave the durable pending revision untouched.
    if (state.pending) {
      if (!local) throw new Error('PENDING_AVATAR_MISSING');
      const result = await accountService.uploadMyAvatar(scope, { dataUrl: local });
      if (!active(selection)) return;
      if (!result.ok) throw new Error('AVATAR_UPLOAD_FAILED');
      const latest = await readState(scope);
      if (!unchanged() || latest.pendingRevision !== state.pendingRevision) return;
      const receipt = {
        ...latest,
        lastSyncedAt: result.data.updatedAt,
        pending: false,
        lastAlignedAt: null,
      };
      await syncStateStore?.write(scope, receipt);
      if (unchanged()) showState(receipt);
      return;
    }

    const meta = await accountService.getMyAvatarMeta(scope);
    if (!unchanged()) return;
    if (!meta.ok) throw new Error('AVATAR_META_FAILED');
    if (
      planCloudAvatarSync({
        ...state,
        isCloudAccount: true,
        serverUpdatedAt: meta.data.updatedAt,
      }) !== 'download'
    )
      return;
    const content = await accountService.downloadMyAvatar(scope);
    if (!unchanged()) return;
    if (!content.ok) throw new Error('AVATAR_DOWNLOAD_FAILED');
    const blob = dataUrlToPngBlob(content.data.dataUrl);
    if (!blob) throw new Error('AVATAR_CONTENT_INVALID');
    const latest = await readState(scope);
    if (!unchanged() || latest.pending || latest.pendingRevision !== state.pendingRevision) return;
    const url = await store.save(selection.localKey, blob);
    if (!unchanged()) return;
    const alignedAt = state.lastSyncedAt !== null && local !== null ? Date.now() : null;
    const receipt = { ...latest, lastSyncedAt: content.data.updatedAt, lastAlignedAt: alignedAt };
    await syncStateStore?.write(scope, receipt);
    if (!unchanged()) return;
    localUrl.value = url;
    showState(receipt);
    if (alignedAt !== null) {
      let message = '';
      try {
        message = host.getI18nGlobal().t('account.toast.avatarAlignedWithCloud') ?? '';
      } catch {
        // Non-renderer hosts may not install i18n; still surface the notice.
      }
      toast.info(message);
    }
    avatarRevision.value += 1;
  }

  // Coalesce retries within one selection only. A different profile never
  // waits for an old network call, and an edit during delivery gets a new pass.
  let inFlight: Owner | null = null;
  let rerun = false;
  async function refresh(): Promise<void> {
    const selection = owner.value;
    if (inFlight === selection) {
      rerun = true;
      return;
    }
    inFlight = selection;
    rerun = false;
    try {
      await reconcile(selection);
    } catch {
      if (active(selection) && selection.cloud) cloudSyncFailed.value += 1;
    } finally {
      if (active(selection)) {
        inFlight = null;
        if (rerun) void refresh();
      }
    }
  }

  const avatarUrl = computed(() => localUrl.value ?? fallbackUrl?.() ?? null);

  async function upload(file: Blob): Promise<string | null> {
    if (!store) throw new Error('AVATAR_STORE_UNAVAILABLE');
    const selection = owner.value;
    isUploading.value = true;
    try {
      const png = await processAvatarFile(file);
      if (!active(selection)) return null;
      const url = await store.save(selection.localKey, png);
      if (!active(selection)) return null;
      localUrl.value = url;
      const scope = selection.cloud;
      if (scope) {
        const current = await readState(scope);
        if (!active(selection)) return null;
        const pending = {
          lastSyncedAt: current.lastSyncedAt,
          pending: true,
          pendingRevision: current.pendingRevision + 1,
          lastAlignedAt: null,
        };
        await syncStateStore?.write(scope, pending);
        if (!active(selection)) return null;
        showState(pending);
      }
      avatarRevision.value += 1;
      return url;
    } catch (error) {
      if (!active(selection)) return null;
      throw error;
    } finally {
      if (active(selection)) isUploading.value = false;
    }
  }

  const unregisterRetry = registerCloudAvatarRetry(() => void refresh());
  onScopeDispose(() => {
    disposed = true;
    unregisterRetry();
  });

  watch(
    owner,
    () => {
      localUrl.value = null;
      isUploading.value = false;
      showState(EMPTY_CLOUD_AVATAR_SYNC_STATE);
      void refresh();
    },
    { immediate: true, flush: 'sync' },
  );
  watch(avatarRevision, () => void refresh());

  return {
    avatarUrl,
    localUrl,
    isUploading,
    hasStore: store !== null,
    accountKey,
    owner,
    isCloudAccount,
    cloudSyncFailed,
    cloudSyncPending,
    cloudAlignedAt,
    dismissCloudAlignment,
    refresh,
    upload,
  };
}
