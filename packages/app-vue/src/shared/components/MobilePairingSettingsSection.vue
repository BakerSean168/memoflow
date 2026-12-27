<script setup lang="ts">
/**
 * 手机配对设置分区（#1690 B2-a2）.
 *
 * Desktop-only LAN pairing UI over the B2-a1 IPC surface. The pairing
 * credential returned by CREATE_INVITE stays in this component's memory only:
 * it is never persisted or logged, and closing/expiring/unmounting drops it.
 */
import { computed, inject, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { Copy, LoaderCircle } from '@lucide/vue';
import { toast } from 'vue-sonner';
import { Button, Skeleton, Switch, useConfirm } from '@memoflow/ui-vue-shadcn';
import type {
  MobilePairingGrantDTO,
  MobilePairingInviteDTO,
  MobilePairingStatusDTO,
} from '@memoflow/desktop-contracts';
import { formatLocaleMediumDateTime } from '@memoflow/time';
import { decodeMobilePairingInvite, encodeMobilePairingInvite } from '@memoflow/desktop-contracts';
import { DESKTOP_ACCESS_SNAPSHOT_KEY, MOBILE_PAIRING_SERVICE_KEY } from '../../di/keys';
import { useStrictInject } from '../utils/useStrictInject';
import {
  SettingsObjectCard,
  SettingsPropertyRow,
  SettingsSection,
  SettingsStatusBlock,
} from '../../components/shared/settings';
import {
  deriveMobilePairingSettingsView,
  formatMobilePairingRemaining,
  normalizeMobilePairingError,
  presentMobilePairingError,
  type MobilePairingErrorInfo,
} from './mobile-pairing-settings.presentation';

const { t, locale } = useI18n();
const service = useStrictInject(MOBILE_PAIRING_SERVICE_KEY, 'MobilePairingService');
const accessSnapshot = inject(DESKTOP_ACCESS_SNAPSHOT_KEY, ref(null));

const profileId = computed(() => accessSnapshot.value?.profile?.profileId ?? null);

const status = ref<MobilePairingStatusDTO | null>(null);
const invite = ref<MobilePairingInviteDTO | null>(null);
const grants = ref<MobilePairingGrantDTO[]>([]);
const loadError = ref<MobilePairingErrorInfo | null>(null);
const actionError = ref<MobilePairingErrorInfo | null>(null);
const loading = ref(true);
const pending = ref(false);
const inviteExpiredNotice = ref(false);
const now = ref(Date.now());

const view = computed(() =>
  deriveMobilePairingSettingsView({
    status: status.value,
    invite: invite.value,
    now: now.value,
    loading: loading.value,
    hasLoadError: loadError.value !== null,
    inviteExpiredNotice: inviteExpiredNotice.value,
  }),
);
const activeInvite = computed(() => view.value.invite);

function describeError(error: MobilePairingErrorInfo): string {
  const fallback =
    error.code === 'PROFILE_UNAVAILABLE'
      ? t('setting.mobilePairing.errors.unlockRequired')
      : t('setting.mobilePairing.errors.unknownReason');
  const presented = presentMobilePairingError(error, fallback);
  return t(presented.key, { reason: presented.reason });
}

const loadErrorText = computed(() => (loadError.value ? describeError(loadError.value) : ''));
const actionErrorText = computed(() => (actionError.value ? describeError(actionError.value) : ''));

let disposed = false;
let unsubscribe: (() => void) | null = null;
let statusGeneration = 0;
let grantsGeneration = 0;
let tickTimer: ReturnType<typeof setInterval> | null = null;

function errorInfo(error: unknown): MobilePairingErrorInfo {
  const info = normalizeMobilePairingError(error);
  return info;
}

function clearInviteState(): void {
  invite.value = null;
  inviteExpiredNotice.value = false;
}

function resetPairingState(): void {
  status.value = null;
  clearInviteState();
  grants.value = [];
  loadError.value = null;
  actionError.value = null;
  grantsGeneration += 1;
}

function clearGrants(): void {
  grants.value = [];
  grantsGeneration += 1;
}

function startTicker(): void {
  if (tickTimer !== null) return;
  tickTimer = setInterval(() => {
    now.value = Date.now();
  }, 1000);
}

function stopTicker(): void {
  if (tickTimer === null) return;
  clearInterval(tickTimer);
  tickTimer = null;
}

async function refreshGrants(id: string): Promise<void> {
  const generation = ++grantsGeneration;
  const result = await service.listGrants(id);
  if (disposed || generation !== grantsGeneration || id !== profileId.value) return;
  if (!result.ok) {
    actionError.value = { code: result.error.code, message: result.error.message };
    return;
  }
  if (!status.value?.remoteAccessEnabled) return;
  grants.value = result.data;
}

async function refreshStatus(options: { initial?: boolean } = {}): Promise<void> {
  const id = profileId.value;
  if (!id) {
    status.value = null;
    clearInviteState();
    clearGrants();
    loadError.value = { code: 'PROFILE_UNAVAILABLE', message: '' };
    loading.value = false;
    return;
  }

  const generation = ++statusGeneration;
  if (options.initial || !status.value) {
    loading.value = true;
    loadError.value = null;
  }

  try {
    const result = await service.getStatus(id);
    if (disposed || generation !== statusGeneration || id !== profileId.value) return;
    if (!result.ok) {
      const failure = { code: result.error.code, message: result.error.message };
      if (!status.value) loadError.value = failure;
      else actionError.value = failure;
      return;
    }
    loadError.value = null;
    status.value = result.data;
    if (!result.data.remoteAccessEnabled) {
      clearInviteState();
      clearGrants();
      return;
    }
    await refreshGrants(id);
  } catch (error) {
    if (disposed || generation !== statusGeneration) return;
    const failure = errorInfo(error);
    if (!status.value) loadError.value = failure;
    else actionError.value = failure;
  } finally {
    if (!disposed && generation === statusGeneration) loading.value = false;
  }
}

async function handleRemoteAccessToggle(enabled: boolean): Promise<void> {
  if (pending.value || loading.value || !profileId.value) return;
  if (enabled === (status.value?.remoteAccessEnabled ?? false)) return;
  actionError.value = null;
  pending.value = true;
  try {
    if (!enabled) {
      const confirmed = await useConfirm({
        title: t('setting.mobilePairing.confirm.disableTitle'),
        description: t('setting.mobilePairing.confirm.disableDescription'),
        confirmText: t('setting.mobilePairing.confirm.disableConfirm'),
        cancelText: t('setting.mobilePairing.confirm.cancel'),
        variant: 'destructive',
      });
      if (!confirmed) return;
    }
    const id = profileId.value;
    if (!id) return;
    const result = await service.setRemoteAccess(id, enabled);
    if (disposed || id !== profileId.value) return;
    if (!result.ok) {
      actionError.value = { code: result.error.code, message: result.error.message };
      await refreshStatus();
      return;
    }
    if (!enabled) {
      clearInviteState();
      clearGrants();
    }
    await refreshStatus();
  } catch (error) {
    if (!disposed) {
      actionError.value = errorInfo(error);
      await refreshStatus();
    }
  } finally {
    if (!disposed) pending.value = false;
  }
}

async function handleCreateInvite(): Promise<void> {
  if (pending.value || loading.value || !profileId.value) return;
  actionError.value = null;
  pending.value = true;
  try {
    const id = profileId.value;
    const result = await service.createInvite(id);
    if (disposed || id !== profileId.value) return;
    if (!result.ok) {
      actionError.value = { code: result.error.code, message: result.error.message };
      return;
    }
    inviteExpiredNotice.value = false;
    invite.value = result.data;
    now.value = Date.now();
    await refreshStatus();
  } catch (error) {
    if (!disposed) actionError.value = errorInfo(error);
  } finally {
    if (!disposed) pending.value = false;
  }
}

function closeInvite(): void {
  if (pending.value) return;
  clearInviteState();
  now.value = Date.now();
}

async function handleRevokeGrant(grant: MobilePairingGrantDTO): Promise<void> {
  if (pending.value || loading.value || !profileId.value) return;
  actionError.value = null;
  pending.value = true;
  try {
    const confirmed = await useConfirm({
      title: t('setting.mobilePairing.confirm.revokeGrantTitle'),
      description: t('setting.mobilePairing.confirm.revokeGrantDescription'),
      confirmText: t('setting.mobilePairing.confirm.revokeGrantConfirm'),
      cancelText: t('setting.mobilePairing.confirm.cancel'),
      variant: 'destructive',
    });
    if (!confirmed) return;
    const id = profileId.value;
    if (!id) return;
    const result = await service.revokeGrant(id, grant.id);
    if (disposed || id !== profileId.value) return;
    if (!result.ok) {
      actionError.value = { code: result.error.code, message: result.error.message };
      await refreshStatus();
      return;
    }
    await refreshStatus();
  } catch (error) {
    if (!disposed) {
      actionError.value = errorInfo(error);
      await refreshStatus();
    }
  } finally {
    if (!disposed) pending.value = false;
  }
}

async function handleRevokeAll(): Promise<void> {
  if (pending.value || loading.value || !profileId.value || grants.value.length === 0) return;
  actionError.value = null;
  pending.value = true;
  try {
    const confirmed = await useConfirm({
      title: t('setting.mobilePairing.confirm.revokeAllTitle'),
      description: t('setting.mobilePairing.confirm.revokeAllDescription'),
      confirmText: t('setting.mobilePairing.confirm.revokeAllConfirm'),
      cancelText: t('setting.mobilePairing.confirm.cancel'),
      variant: 'destructive',
    });
    if (!confirmed) return;
    const id = profileId.value;
    if (!id) return;
    const result = await service.revokeAll(id);
    if (disposed || id !== profileId.value) return;
    if (!result.ok) {
      actionError.value = { code: result.error.code, message: result.error.message };
      await refreshStatus();
      return;
    }
    await refreshStatus();
  } catch (error) {
    if (!disposed) {
      actionError.value = errorInfo(error);
      await refreshStatus();
    }
  } finally {
    if (!disposed) pending.value = false;
  }
}

async function copyBrowserCode(code: string): Promise<void> {
  try {
    const payload = decodeMobilePairingInvite(code);
    const local = new URL(payload.baseUrl);
    local.hostname = '127.0.0.1';
    await copyText(encodeMobilePairingInvite({ ...payload, baseUrl: local.origin }));
  } catch {
    toast.error(t('setting.mobilePairing.copy.failure'));
  }
}

async function copyText(text: string): Promise<void> {
  if (!text) return;
  try {
    if (typeof navigator === 'undefined' || !navigator.clipboard) {
      throw new Error('Clipboard unavailable');
    }
    await navigator.clipboard.writeText(text);
    toast.success(t('setting.mobilePairing.copy.success'));
  } catch {
    toast.error(t('setting.mobilePairing.copy.failure'));
  }
}

function grantLabel(grant: MobilePairingGrantDTO): string {
  const label = grant.label?.trim();
  return label && label.length > 0 ? label : t('setting.mobilePairing.grants.unnamed');
}

function formatDateTime(value: string): string {
  try {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return value;
    return formatLocaleMediumDateTime(date, locale.value);
  } catch {
    return value;
  }
}

watch(
  invite,
  (current) => {
    now.value = Date.now();
    if (current) startTicker();
    else stopTicker();
  },
  { immediate: true },
);

watch(
  () => view.value.inviteExpired && invite.value !== null,
  (expired) => {
    if (!expired || disposed) return;
    invite.value = null;
    inviteExpiredNotice.value = true;
  },
  { immediate: true },
);

watch(profileId, (next, previous) => {
  if (next === previous) return;
  resetPairingState();
  void refreshStatus({ initial: true });
});

onMounted(() => {
  unsubscribe = service.subscribe(() => {
    void refreshStatus();
  });
  void refreshStatus({ initial: true });
});

onBeforeUnmount(() => {
  disposed = true;
  statusGeneration += 1;
  grantsGeneration += 1;
  unsubscribe?.();
  unsubscribe = null;
  stopTicker();
  invite.value = null;
  inviteExpiredNotice.value = false;
});
</script>

<template>
  <SettingsSection
    :title="t('setting.mobilePairing.title')"
    :description="t('setting.mobilePairing.description')"
    test-id="mobile-pairing-settings-section"
  >
    <div class="flex min-w-0 flex-col gap-6">
      <SettingsObjectCard v-if="view.phase === 'loading'" test-id="mobile-pairing-loading">
        <div
          class="flex flex-col gap-3"
          role="status"
          :aria-label="t('setting.mobilePairing.loading')"
        >
          <Skeleton class="h-4 w-full" />
          <Skeleton class="h-8 w-full" />
        </div>
      </SettingsObjectCard>

      <SettingsStatusBlock
        v-else-if="view.phase === 'error'"
        kind="error"
        :title="t('setting.mobilePairing.loadErrorTitle')"
        :description="loadErrorText"
        test-id="mobile-pairing-load-error"
      />

      <template v-else>
        <SettingsObjectCard test-id="mobile-pairing-toggle-card">
          <SettingsPropertyRow
            :label="t('setting.mobilePairing.remoteAccess.label')"
            html-for="mobile-pairing-remote-access"
            layout="toggle"
          >
            <Switch
              id="mobile-pairing-remote-access"
              data-testid="mobile-pairing-remote-access"
              :model-value="view.status?.remoteAccessEnabled ?? false"
              :disabled="pending || loading"
              @update:model-value="handleRemoteAccessToggle"
            />
          </SettingsPropertyRow>
        </SettingsObjectCard>

        <SettingsStatusBlock
          v-if="actionErrorText"
          kind="error"
          :title="t('setting.mobilePairing.actionErrorTitle')"
          :description="actionErrorText"
          test-id="mobile-pairing-action-error"
        />

        <template v-if="view.phase === 'enabled-idle' || view.phase === 'invite'">
          <SettingsStatusBlock
            v-if="view.inviteExpired"
            kind="info"
            :title="t('setting.mobilePairing.invite.expiredTitle')"
            :description="t('setting.mobilePairing.invite.expiredDescription')"
            test-id="mobile-pairing-invite-expired"
          />

          <SettingsObjectCard test-id="mobile-pairing-invite-card">
            <div v-if="view.phase === 'invite' && activeInvite" class="flex min-w-0 flex-col gap-4">
              <h3 class="text-sm font-semibold">{{ t('setting.mobilePairing.invite.title') }}</h3>

              <div class="flex min-w-0 flex-col gap-2">
                <p class="text-xs text-muted-foreground">
                  {{ t('setting.mobilePairing.invite.codeLabel') }}
                </p>
                <div class="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-start">
                  <pre
                    class="min-w-0 flex-1 overflow-x-auto rounded-md border border-border bg-muted/30 p-3 font-mono text-xs break-all whitespace-pre-wrap select-all"
                    data-testid="mobile-pairing-invite-code"
                    >{{ activeInvite.code }}</pre>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    class="shrink-0"
                    :disabled="pending"
                    data-testid="mobile-pairing-copy-code"
                    @click="copyText(activeInvite.code)"
                  >
                    <Copy class="size-3" aria-hidden="true" />
                    {{ t('setting.mobilePairing.copy.code') }}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    :disabled="pending"
                    data-testid="copy-browser-code"
                    @click="copyBrowserCode(activeInvite.code)"
                  >
                    {{ t('setting.mobilePairing.copy.browser') }}
                  </Button>
                </div>
              </div>

              <div class="flex min-w-0 flex-col gap-2">
                <p class="text-xs text-muted-foreground">
                  {{ t('setting.mobilePairing.invite.uriLabel') }}
                </p>
                <div class="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-start">
                  <pre
                    class="min-w-0 flex-1 overflow-x-auto rounded-md border border-border bg-muted/30 p-3 font-mono text-xs break-all whitespace-pre-wrap select-all"
                    data-testid="mobile-pairing-invite-uri"
                    >{{ activeInvite.qrUri }}</pre>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    class="shrink-0"
                    :disabled="pending"
                    data-testid="mobile-pairing-copy-uri"
                    @click="copyText(activeInvite.qrUri)"
                  >
                    <Copy class="size-3" aria-hidden="true" />
                    {{ t('setting.mobilePairing.copy.uri') }}
                  </Button>
                </div>
              </div>

              <div
                class="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted-foreground"
                data-testid="mobile-pairing-invite-expiry"
              >
                <span>
                  {{
                    t('setting.mobilePairing.invite.expiresAt', {
                      time: formatDateTime(activeInvite.expiresAt),
                    })
                  }}
                </span>
                <span>
                  {{
                    t('setting.mobilePairing.invite.remaining', {
                      remaining: formatMobilePairingRemaining(activeInvite.remainingSeconds),
                    })
                  }}
                </span>
              </div>

              <div class="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  :disabled="pending"
                  data-testid="mobile-pairing-close-invite"
                  @click="closeInvite"
                >
                  {{ t('setting.mobilePairing.invite.close') }}
                </Button>
              </div>
            </div>

            <div v-else class="flex min-w-0 flex-col gap-4">
              <div class="flex flex-col gap-1">
                <h3 class="text-sm font-semibold">{{ t('setting.mobilePairing.lan.title') }}</h3>
                <p class="text-xs text-muted-foreground">
                  {{ t('setting.mobilePairing.lan.description') }}
                </p>
              </div>

              <div data-testid="mobile-pairing-lan-addresses">
                <ul v-if="view.lanBaseUrls.length > 0" class="flex flex-col gap-1.5">
                  <li
                    v-for="url in view.lanBaseUrls"
                    :key="url"
                    class="font-mono text-xs break-all"
                  >
                    {{ url }}
                  </li>
                </ul>
                <p
                  v-else
                  class="text-sm text-muted-foreground"
                  data-testid="mobile-pairing-no-lan-addresses"
                >
                  {{ t('setting.mobilePairing.lan.none') }}
                </p>
              </div>

              <div>
                <Button
                  type="button"
                  :disabled="pending || loading"
                  data-testid="mobile-pairing-generate"
                  @click="handleCreateInvite"
                >
                  <LoaderCircle v-if="pending" class="size-4 animate-spin" aria-hidden="true" />
                  {{ t('setting.mobilePairing.invite.generate') }}
                </Button>
              </div>
            </div>
          </SettingsObjectCard>

          <SettingsObjectCard test-id="mobile-pairing-grants-card">
            <div class="flex min-w-0 flex-col gap-4">
              <div class="flex flex-wrap items-start justify-between gap-3">
                <div class="flex min-w-0 flex-col gap-1">
                  <h3 class="text-sm font-semibold">
                    {{ t('setting.mobilePairing.grants.title') }}
                  </h3>
                  <p class="text-xs text-muted-foreground">
                    {{ t('setting.mobilePairing.grants.description') }}
                  </p>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  :disabled="pending || loading || grants.length === 0"
                  data-testid="mobile-pairing-revoke-all"
                  @click="handleRevokeAll"
                >
                  {{ t('setting.mobilePairing.grants.revokeAll') }}
                </Button>
              </div>

              <ul v-if="grants.length > 0" class="flex flex-col gap-2">
                <li
                  v-for="grant in grants"
                  :key="grant.id"
                  class="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border p-3"
                  :data-testid="`mobile-pairing-grant-${grant.id}`"
                >
                  <div class="flex min-w-0 flex-col gap-1">
                    <p class="text-sm font-medium break-all">{{ grantLabel(grant) }}</p>
                    <p class="text-xs text-muted-foreground">
                      {{
                        t('setting.mobilePairing.grants.createdAt', {
                          time: formatDateTime(grant.createdAt),
                        })
                      }}
                    </p>
                    <p class="text-xs text-muted-foreground">
                      {{
                        t('setting.mobilePairing.grants.expiresAt', {
                          time: formatDateTime(grant.expiresAt),
                        })
                      }}
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    :disabled="pending"
                    :data-testid="`mobile-pairing-revoke-${grant.id}`"
                    @click="handleRevokeGrant(grant)"
                  >
                    {{ t('setting.mobilePairing.grants.revoke') }}
                  </Button>
                </li>
              </ul>
              <p
                v-else
                class="text-sm text-muted-foreground"
                data-testid="mobile-pairing-grants-empty"
              >
                {{ t('setting.mobilePairing.grants.empty') }}
              </p>
            </div>
          </SettingsObjectCard>
        </template>
      </template>
    </div>
  </SettingsSection>
</template>
