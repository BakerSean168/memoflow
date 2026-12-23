<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import { Link2, MessageSquare, Server, X } from '@lucide/vue';
import { Button, Textarea, useConfirm } from '@memoflow/ui-vue-shadcn';
import { useAuthenticationStore } from '@memoflow/account-ui';
import {
  MOBILE_PAIRING_DEEPLINK_KEY,
  MOBILE_PAIRING_HANDSHAKE_KEY,
  MOBILE_PAIRING_PARSER_KEY,
  MOBILE_PAIRING_STORE_KEY,
  MOBILE_T3_SESSION_PORT_KEY,
  RUNTIME_SERVER_ADDRESS_KEY,
  type MobilePairingDeepLinkEvent,
  type MobilePairingHandshakeOutcome,
  type MobilePairingHandshakePort,
  type MobilePairingSessionStore,
  type MobileT3ReadOnlySessionPort,
  type MobileT3SessionAvailability,
  type PairingScope,
  type PairingSecretRecord,
} from '../../di/keys';
import { resolveMobileServerAddress } from './mobile-me-page';
import { resolveMobileAiConnectionState, resolveMobileAiLoginTarget } from './mobile-ai-guide';
import {
  createPairingInviteSecretRecord,
  detectPairingInviteInputKind,
  looksLikePairingInviteInput,
  resolveMobilePairingScope,
  type MobileAiPairingInviteRecord,
  type PairingInviteFailureView,
} from './mobile-ai-desktop';
import {
  applyMobileAiPairingBusy,
  applyMobileAiPairingCancel,
  applyMobileAiPairingDisconnect,
  mobileAiPairingIssueMessageKey,
  mobileAiPairingUnpairErrorKey,
  resolveMobileAiPairingActionForRecord,
  resolveMobileAiPairingView,
  resolveMobileAiT3ReadonlyView,
  type MobileAiPairingUnpairError,
  type MobileAiPairingView,
  type MobileAiT3ReadonlyView,
} from './mobile-ai-pairing-view';

const { t } = useI18n();
const route = useRoute();
const router = useRouter();

/** 当前服务器地址来源（切片 4 的宿主端口；打包壳的 https://localhost 不算真实服务器）。 */
const runtimeServer = inject(RUNTIME_SERVER_ADDRESS_KEY, null);
/** 配对凭据安全存储端口（#1690 B2-b；浏览器宿主可能不 provide）。 */
const pairingStore: unknown = inject(MOBILE_PAIRING_STORE_KEY, null);
/** 配对码严格解析端口（由 web 平台 pairing-invite.ts 实现）。 */
const pairingParser = inject(MOBILE_PAIRING_PARSER_KEY, null);
/** 配对深链结果端口（#1690 B2-b3；宿主把冷/热启动结果交过来，页面不碰 Capacitor）。 */
const pairingDeepLink = inject(MOBILE_PAIRING_DEEPLINK_KEY, null);
/** 真实配对握手服务端口（#1690 B2-b2-2/3；动作只调用既有 connect/retry/disconnect/forget）。 */
const handshake = inject<MobilePairingHandshakePort | null>(MOBILE_PAIRING_HANDSHAKE_KEY, null);
/** 只读 T3 会话可用性端口（#1690 C-a-4b；仅移动端平台装配，页面只读 resolveSession）。 */
const t3SessionPort = inject<MobileT3ReadOnlySessionPort | null>(MOBILE_T3_SESSION_PORT_KEY, null);

/** 会话状态来源：既有账号/认证状态 store，不另造状态。 */
const authStore = useAuthenticationStore();

const serverAddress = computed(() =>
  resolveMobileServerAddress({
    pageOrigin: typeof window === 'undefined' ? null : window.location.origin,
    runtimeBaseUrl: runtimeServer?.baseUrl ?? null,
  }),
);

const connectionState = computed(() =>
  resolveMobileAiConnectionState({
    serverAddress: serverAddress.value,
    hasSession: authStore.isAuthenticated,
  }),
);

// ── 配对凭据：只通过端口读写安全存储，不进入普通持久化状态 ──
// 存储定位 = 当前 MemoFlow 服务器 origin + 已解析账号身份；身份未解析时等待登录稳定。
const pairingIdentity = computed(
  () => authStore.getIdentityId ?? authStore.currentIdentity?.id ?? null,
);
const pairingScope = computed<PairingScope | null>(() =>
  resolveMobilePairingScope({
    serverOrigin: serverAddress.value ?? runtimeServer?.baseUrl ?? null,
    identityId: pairingIdentity.value,
  }),
);

function resolveSessionPairingStore(store: unknown): MobilePairingSessionStore | null {
  if (!store || typeof store !== 'object') return null;
  const candidate = store as Partial<MobilePairingSessionStore>;
  return typeof candidate.load === 'function' &&
    typeof candidate.replace === 'function' &&
    typeof candidate.clear === 'function'
    ? (candidate as MobilePairingSessionStore)
    : null;
}

const sessionPairingStore = resolveSessionPairingStore(pairingStore);
const hasPairingStore = sessionPairingStore !== null;

const pairingState = ref<MobileAiPairingView>(resolveMobileAiPairingView());
const pairingLoaded = ref(false);
const pairingBusy = ref(false);
const pairingError = ref<PairingInviteFailureView | null>(null);
const pairingUnpairError = ref<MobileAiPairingUnpairError | null>(null);
/** True only after an explicit unpair succeeded, until the next pairing attempt/scope change. */
const pairingUnpairedNotice = ref(false);
const pairingErrorField = computed(() =>
  pairingError.value !== null && 'field' in pairingError.value
    ? pairingError.value.field
    : undefined,
);
const pairingInput = ref('');

const t3Readonly = ref<MobileAiT3ReadonlyView>(resolveMobileAiT3ReadonlyView(null));
let t3ReadonlyRevision = 0;

/** 只读查询当前配对会话可用性；迟到响应不覆盖新账号/新状态。 */
async function refreshT3Readonly(): Promise<void> {
  const revision = ++t3ReadonlyRevision;
  if (!t3SessionPort) {
    t3Readonly.value = resolveMobileAiT3ReadonlyView(null);
    return;
  }
  let availability: MobileT3SessionAvailability | null = null;
  let failed = false;
  try {
    availability = await t3SessionPort.resolveSession();
  } catch {
    failed = true;
  }
  if (revision !== t3ReadonlyRevision) return;
  t3Readonly.value = resolveMobileAiT3ReadonlyView(failed ? null : availability, {
    portError: failed,
  });
}

const pairingView = computed(() => applyMobileAiPairingBusy(pairingState.value, pairingBusy.value));
const desktopGuideState = computed(() =>
  authStore.isAuthenticated ? pairingView.value.state : 'sign-in-required',
);

const inputKind = computed(() => detectPairingInviteInputKind(pairingInput.value));
const canSubmitPairing = computed(
  () => looksLikePairingInviteInput(pairingInput.value) && !pairingBusy.value,
);
const issueMessage = computed(() => {
  const key = mobileAiPairingIssueMessageKey(pairingView.value.issue);
  return key ? t(key) : '';
});
const connectionStatusKey = computed(() => {
  switch (pairingView.value.connectionStatus) {
    case 'connected':
      return 'shell.mobile.ai.pairingStatusConnected';
    case 'verifying':
      return 'shell.mobile.ai.pairingStatusVerifying';
    case 'disconnected':
      return 'shell.mobile.ai.pairingStatusDisconnected';
    default:
      return null;
  }
});
const showInviteForm = computed(() =>
  ['unpaired', 'invalid', 'uncertain'].includes(pairingView.value.state),
);
const inviteFormTitleKey = computed(() => {
  if (pairingView.value.state === 'invalid') return 'shell.mobile.ai.pairingInvalidTitle';
  if (pairingView.value.state === 'uncertain') return 'shell.mobile.ai.pairingUncertainTitle';
  return 'shell.mobile.ai.pairTitle';
});
const inviteFormActionKey = computed(() =>
  pairingView.value.state === 'unpaired'
    ? 'shell.mobile.ai.pairAction'
    : 'shell.mobile.ai.pairingRepairAction',
);

function scopeKeyOf(scope: PairingScope | null): string | null {
  return scope ? `${scope.serverOrigin}\u0000${scope.identityId}` : null;
}

const activePairingKey = computed(() =>
  authStore.isAuthenticated ? scopeKeyOf(pairingScope.value) : null,
);

let stateRevision = 0;

async function loadPairing(): Promise<void> {
  const revision = ++stateRevision;
  const scope = pairingScope.value;
  if (!sessionPairingStore || !scope || !authStore.isAuthenticated) {
    if (revision === stateRevision) {
      pairingState.value = resolveMobileAiPairingView();
      pairingLoaded.value = true;
      pairingBusy.value = false;
    }
    return;
  }
  pairingLoaded.value = false;
  let record: PairingSecretRecord | null = null;
  let loadFailed = false;
  try {
    record = await sessionPairingStore.load(scope);
  } catch {
    loadFailed = true;
  }
  if (
    revision !== stateRevision ||
    scopeKeyOf(pairingScope.value) !== scopeKeyOf(scope) ||
    !authStore.isAuthenticated
  ) {
    return;
  }
  pairingLoaded.value = true;
  if (loadFailed) {
    pairingState.value = resolveMobileAiPairingView({
      previous: pairingState.value,
      outcome: { status: 'retryable', code: 'storage-error' },
    });
    return;
  }
  pairingState.value = resolveMobileAiPairingView({ record });
  if (record) pairingUnpairedNotice.value = false;
  const action = resolveMobileAiPairingActionForRecord(record);
  if (!action) return;
  if (!handshake) {
    pairingState.value = resolveMobileAiPairingView({
      previous: pairingState.value,
      outcome: { status: 'unavailable', code: 'native-unavailable' },
    });
    return;
  }
  void runHandshake(action);
}

async function runHandshake(action: 'connect' | 'retry'): Promise<void> {
  if (pairingBusy.value) return;
  const scope = pairingScope.value;
  if (!scope || !authStore.isAuthenticated) return;
  if (!handshake) {
    pairingState.value = resolveMobileAiPairingView({
      previous: pairingState.value,
      outcome: { status: 'unavailable', code: 'native-unavailable' },
    });
    return;
  }
  const revision = ++stateRevision;
  pairingBusy.value = true;
  pairingError.value = null;
  pairingUnpairError.value = null;
  pairingUnpairedNotice.value = false;
  let outcome: MobilePairingHandshakeOutcome;
  try {
    outcome = action === 'connect' ? await handshake.connect(scope) : await handshake.retry(scope);
  } catch {
    outcome = { status: 'retryable', code: 'transport-error' };
  }
  if (
    revision !== stateRevision ||
    scopeKeyOf(pairingScope.value) !== scopeKeyOf(scope) ||
    !authStore.isAuthenticated
  ) {
    return;
  }
  pairingBusy.value = false;
  if (outcome.status === 'cancelled') {
    void refreshT3Readonly();
    return;
  }
  pairingState.value = resolveMobileAiPairingView({
    previous: pairingState.value,
    outcome,
  });
  void refreshT3Readonly();
}

async function submitPairingCode(): Promise<void> {
  if (pairingBusy.value) return;
  const raw = pairingInput.value.trim();
  if (raw.length === 0) return;
  pairingError.value = null;
  pairingUnpairError.value = null;
  pairingUnpairedNotice.value = false;
  const scope = pairingScope.value;
  if (!sessionPairingStore || !scope) {
    pairingError.value = { kind: 'format' };
    return;
  }
  const parsed = pairingParser
    ? pairingParser.parse(raw, { now: Date.now() })
    : { ok: false as const, failure: { kind: 'format' as const } };
  if (!parsed.ok) {
    pairingError.value = parsed.failure;
    return;
  }
  const invite: MobileAiPairingInviteRecord = {
    version: 1,
    baseUrl: parsed.invite.baseUrl,
    environmentId: parsed.invite.environmentId,
    identityId: parsed.invite.identityId,
    profileId: parsed.invite.profileId,
    grantId: parsed.invite.grantId,
    credential: parsed.invite.credential,
    ...(parsed.invite.label !== undefined ? { label: parsed.invite.label } : {}),
    expiresAt: parsed.invite.expiresAt,
  };
  const revision = ++stateRevision;
  pairingBusy.value = true;
  try {
    await sessionPairingStore.replace(scope, createPairingInviteSecretRecord(invite));
  } catch {
    if (revision === stateRevision) {
      pairingError.value = { kind: 'format' };
      pairingBusy.value = false;
    }
    return;
  }
  if (revision !== stateRevision) return;
  pairingInput.value = '';
  pairingBusy.value = false;
  void refreshT3Readonly();
  await loadPairing();
}

function pairWithCode(): void {
  void submitPairingCode();
}

function clearPairingCode(): void {
  pairingInput.value = '';
  pairingError.value = null;
}

function applyDeepLinkEvent(event: MobilePairingDeepLinkEvent): void {
  if (event.kind === 'failed') {
    pairingError.value = event.failure;
    return;
  }
  pairingError.value = null;
  pairingUnpairError.value = null;
  pairingUnpairedNotice.value = false;
  handshake?.disconnect();
  void refreshT3Readonly();
  void loadPairing();
}

let stopDeepLink: (() => void) | null = null;
onMounted(() => {
  const pending = pairingDeepLink?.take();
  if (pending) applyDeepLinkEvent(pending);
  stopDeepLink = pairingDeepLink?.subscribe(applyDeepLinkEvent) ?? null;
});
onBeforeUnmount(() => {
  stopDeepLink?.();
  stopDeepLink = null;
});

function cancelPairingWait(): void {
  if (pairingView.value.state !== 'exchange-pending') return;
  ++stateRevision;
  pairingBusy.value = false;
  pairingUnpairError.value = null;
  handshake?.disconnect();
  pairingState.value = applyMobileAiPairingCancel(pairingState.value);
}

function disconnectPairing(): void {
  if (pairingBusy.value || pairingView.value.state !== 'ready') return;
  ++stateRevision;
  pairingBusy.value = false;
  pairingUnpairError.value = null;
  handshake?.disconnect();
  pairingState.value = applyMobileAiPairingDisconnect(pairingState.value);
}

function retryPairing(): void {
  void runHandshake('retry');
}

/** Unpair: confirm through the shared styled dialog, then clear the stored grant. */
async function forgetPairing(): Promise<void> {
  if (pairingBusy.value || pairingView.value.state !== 'ready') return;
  const scope = pairingScope.value;
  const confirmed = await useConfirm({
    title: t('shell.mobile.ai.pairingUnpairConfirmTitle'),
    description: t('shell.mobile.ai.pairingUnpairConfirmDescription'),
    confirmText: t('shell.mobile.ai.pairingUnpairConfirmAction'),
    cancelText: t('shell.mobile.ai.pairingUnpairConfirmCancel'),
    variant: 'destructive',
  });
  if (!confirmed) return;
  if (pairingBusy.value) return;
  if (!handshake) {
    pairingUnpairError.value = 'native-unavailable';
    return;
  }
  if (!scope || !authStore.isAuthenticated) {
    pairingUnpairError.value = 'storage-error';
    return;
  }
  if (scopeKeyOf(pairingScope.value) !== scopeKeyOf(scope)) return;
  const revision = ++stateRevision;
  pairingError.value = null;
  pairingUnpairError.value = null;
  pairingUnpairedNotice.value = false;
  pairingBusy.value = true;
  try {
    await handshake.forget(scope);
  } catch {
    if (revision !== stateRevision) return;
    pairingBusy.value = false;
    pairingUnpairError.value = 'storage-error';
    return;
  }
  if (revision !== stateRevision) return;
  pairingBusy.value = false;
  pairingUnpairedNotice.value = true;
  pairingState.value = resolveMobileAiPairingView();
  void refreshT3Readonly();
}

/** 连接动作：进入既有登录入口，并带回本页地址。 */
function connectServer(): void {
  const target = resolveMobileAiLoginTarget(route.fullPath);
  void router.push(target).catch(() => {});
}

// 账户切换/退出/服务器切换：旧任务失效，页面回到未配对或新身份状态。
watch(
  activePairingKey,
  (key, previousKey) => {
    if (key === previousKey) return;
    ++stateRevision;
    pairingBusy.value = false;
    pairingError.value = null;
    pairingUnpairError.value = null;
    pairingUnpairedNotice.value = false;
    pairingState.value = resolveMobileAiPairingView();
    pairingLoaded.value = false;
    handshake?.disconnect();
    void refreshT3Readonly();
    if (key === null) {
      pairingLoaded.value = true;
      return;
    }
    void loadPairing();
  },
  { immediate: true },
);

const PAIRING_ERROR_FIELDS = new Set([
  'version',
  'baseUrl',
  'environmentId',
  'identityId',
  'profileId',
  'grantId',
  'credential',
  'label',
  'expiresAt',
]);

function pairingErrorKey(error: PairingInviteFailureView): string {
  if (error.kind === 'expired') return 'shell.mobile.ai.pairingErrorExpired';
  if (error.kind === 'missing-fields') {
    const fieldKey =
      error.field && PAIRING_ERROR_FIELDS.has(error.field)
        ? `shell.mobile.ai.pairingField.${error.field}`
        : null;
    return fieldKey ?? 'shell.mobile.ai.pairingErrorMissing';
  }
  return 'shell.mobile.ai.pairingErrorFormat';
}
</script>

<template>
  <div
    class="flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
    data-testid="mobile-ai-guide"
    :data-mobile-ai-state="connectionState"
    :data-mobile-ai-desktop-state="desktopGuideState"
    :data-mobile-ai-pairing-state="pairingView.state"
    :data-mobile-ai-pairing-issue="pairingView.issue ?? undefined"
  >
    <div class="min-h-0 flex-1 overflow-y-auto" data-testid="mobile-ai-scroll">
      <div class="flex flex-col gap-4 px-4 py-4">
        <div data-testid="mobile-ai-desktop-guide">
          <section
            v-if="desktopGuideState === 'sign-in-required'"
            class="flex flex-col gap-3"
            data-testid="mobile-ai-connect-guide"
          >
            <div class="flex flex-col gap-2">
              <h1 class="text-base font-semibold" data-testid="mobile-ai-title">
                {{ t('shell.mobile.ai.connectTitle') }}
              </h1>
              <p class="text-sm text-muted-foreground" data-testid="mobile-ai-description">
                {{ t('shell.mobile.ai.connectDescription') }}
              </p>
            </div>
            <Button
              type="button"
              class="h-12 w-full"
              data-testid="mobile-ai-connect"
              @click="connectServer"
            >
              <MessageSquare class="size-4" aria-hidden="true" />
              {{ t('shell.mobile.ai.connectAction') }}
            </Button>
          </section>

          <section
            v-else-if="pairingView.state === 'exchange-pending'"
            class="flex flex-col gap-3"
            data-testid="mobile-ai-pairing-pending"
          >
            <div class="flex flex-col gap-2">
              <h1 class="text-base font-semibold" data-testid="mobile-ai-title">
                {{ t('shell.mobile.ai.connectingTitle') }}
              </h1>
              <p class="text-sm text-muted-foreground" data-testid="mobile-ai-description">
                {{ t('shell.mobile.ai.pairingPendingDescription') }}
              </p>
            </div>
            <section
              class="flex flex-col gap-2 rounded-xl border border-border bg-card p-3"
              data-testid="mobile-ai-pairing-summary"
            >
              <p class="text-sm font-medium" data-testid="mobile-ai-pairing-label">
                {{ pairingView.label ?? t('shell.mobile.ai.pairingUnnamedLabel') }}
              </p>
              <p
                class="min-w-0 break-all text-xs text-muted-foreground"
                data-testid="mobile-ai-pairing-base-url"
              >
                {{ pairingView.baseUrl }}
              </p>
              <p
                v-if="pairingView.environmentId"
                class="min-w-0 break-all text-xs text-muted-foreground"
                data-testid="mobile-ai-pairing-environment"
              >
                {{ t('shell.mobile.ai.pairingEnvironmentLabel') }}: {{ pairingView.environmentId }}
              </p>
            </section>
            <p
              v-if="pairingView.pending"
              class="text-xs text-muted-foreground"
              role="status"
              data-testid="mobile-ai-pairing-progress"
            >
              {{ t('shell.mobile.ai.pairingPendingProgress') }}
            </p>
            <Button
              v-if="pairingView.canCancel"
              type="button"
              variant="outline"
              class="h-12 w-full"
              data-testid="mobile-ai-pairing-cancel"
              :disabled="!pairingView.canCancel"
              @click="cancelPairingWait"
            >
              <X class="size-4" aria-hidden="true" />
              {{ t('shell.mobile.ai.pairingPendingCancelAction') }}
            </Button>
          </section>

          <section
            v-else-if="pairingView.state === 'ready'"
            class="flex flex-col gap-3"
            data-testid="mobile-ai-pairing-ready"
          >
            <div class="flex flex-col gap-2">
              <h1 class="text-base font-semibold" data-testid="mobile-ai-title">
                {{ t('shell.mobile.ai.pairingReadyTitle') }}
              </h1>
              <p class="text-sm text-muted-foreground" data-testid="mobile-ai-description">
                {{ t('shell.mobile.ai.pairingReadyDescription') }}
              </p>
            </div>
            <section
              class="flex flex-col gap-2 rounded-xl border border-border bg-card p-3"
              data-testid="mobile-ai-pairing-summary"
            >
              <p class="text-sm font-medium" data-testid="mobile-ai-pairing-label">
                {{ pairingView.label ?? t('shell.mobile.ai.pairingUnnamedLabel') }}
              </p>
              <p
                class="min-w-0 break-all text-xs text-muted-foreground"
                data-testid="mobile-ai-pairing-base-url"
              >
                {{ pairingView.baseUrl }}
              </p>
              <p
                v-if="pairingView.environmentId"
                class="min-w-0 break-all text-xs text-muted-foreground"
                data-testid="mobile-ai-pairing-environment"
              >
                {{ t('shell.mobile.ai.pairingEnvironmentLabel') }}: {{ pairingView.environmentId }}
              </p>
              <div
                class="flex items-center justify-between gap-2"
                data-testid="mobile-ai-pairing-connection-status"
                :data-connection-status="pairingView.connectionStatus ?? ''"
              >
                <span class="text-xs text-muted-foreground">
                  {{ t('shell.mobile.ai.pairingConnectionStatusLabel') }}
                </span>
                <span class="text-xs font-medium">
                  {{ connectionStatusKey ? t(connectionStatusKey) : '' }}
                </span>
              </div>
            </section>
            <Button
              v-if="pairingView.canConnect"
              type="button"
              class="h-12 w-full"
              data-testid="mobile-ai-pairing-reconnect"
              :disabled="!pairingView.canConnect"
              @click="retryPairing"
            >
              <Link2 class="size-4" aria-hidden="true" />
              {{ t('shell.mobile.ai.pairingReconnectAction') }}
            </Button>
            <Button
              v-if="pairingView.canDisconnect"
              type="button"
              variant="outline"
              class="h-12 w-full"
              data-testid="mobile-ai-pairing-disconnect"
              :disabled="!pairingView.canDisconnect"
              @click="disconnectPairing"
            >
              {{ t('shell.mobile.ai.pairingDisconnectAction') }}
            </Button>
            <p
              v-if="pairingUnpairError"
              id="mobile-ai-pairing-unpair-error"
              class="text-xs text-destructive"
              role="alert"
              data-testid="mobile-ai-pairing-unpair-error"
              :data-unpair-error-kind="pairingUnpairError"
            >
              {{ t(mobileAiPairingUnpairErrorKey(pairingUnpairError)) }}
            </p>
            <Button
              v-if="pairingView.canForget"
              type="button"
              variant="outline"
              class="h-12 w-full"
              data-testid="mobile-ai-pairing-forget"
              :disabled="!pairingView.canForget"
              :aria-describedby="pairingUnpairError ? 'mobile-ai-pairing-unpair-error' : undefined"
              @click="forgetPairing"
            >
              <X class="size-4" aria-hidden="true" />
              {{ t('shell.mobile.ai.unpairAction') }}
            </Button>
          </section>

          <section
            v-else-if="
              pairingView.state === 'retryable' || pairingView.state === 'permission-required'
            "
            class="flex flex-col gap-3"
            data-testid="mobile-ai-pairing-retry"
          >
            <div class="flex flex-col gap-2">
              <h1 class="text-base font-semibold" data-testid="mobile-ai-title">
                {{ t('shell.mobile.ai.connectingTitle') }}
              </h1>
              <p
                class="text-sm text-destructive"
                role="alert"
                data-testid="mobile-ai-pairing-issue"
              >
                {{ issueMessage }}
              </p>
            </div>
            <section
              class="flex flex-col gap-1 rounded-xl border border-border bg-card p-3"
              data-testid="mobile-ai-prepare"
            >
              <p class="text-xs font-medium" data-testid="mobile-ai-prepare-title">
                {{ t('shell.mobile.ai.prepareTitle') }}
              </p>
              <p class="text-xs text-muted-foreground" data-testid="mobile-ai-prepare-steps">
                {{ t('shell.mobile.ai.prepareSteps') }}
              </p>
            </section>
            <Button
              type="button"
              class="h-12 w-full"
              data-testid="mobile-ai-pairing-retry"
              :disabled="!pairingView.canConnect"
              @click="retryPairing"
            >
              <Link2 class="size-4" aria-hidden="true" />
              {{ t('shell.mobile.ai.pairingRetryAction') }}
            </Button>
          </section>

          <section
            v-else-if="pairingView.state === 'unavailable'"
            class="flex flex-col gap-3"
            data-testid="mobile-ai-not-ready"
          >
            <div class="flex flex-col gap-2">
              <h1 class="text-base font-semibold" data-testid="mobile-ai-title">
                {{ t('shell.mobile.ai.connectedTitle') }}
              </h1>
              <p class="text-sm text-muted-foreground" data-testid="mobile-ai-description">
                {{ issueMessage || t('shell.mobile.ai.unavailableDescription') }}
              </p>
            </div>
            <section
              class="flex flex-col gap-1 rounded-xl border border-border bg-card p-3"
              data-testid="mobile-ai-prepare"
            >
              <p class="text-xs font-medium" data-testid="mobile-ai-prepare-title">
                {{ t('shell.mobile.ai.prepareTitle') }}
              </p>
              <p class="text-xs text-muted-foreground" data-testid="mobile-ai-prepare-steps">
                {{ t('shell.mobile.ai.prepareSteps') }}
              </p>
            </section>
          </section>

          <section
            v-else-if="showInviteForm"
            class="flex flex-col gap-3"
            data-testid="mobile-ai-pairing"
          >
            <div class="flex flex-col gap-2">
              <h1 class="text-base font-semibold" data-testid="mobile-ai-title">
                {{ t(inviteFormTitleKey) }}
              </h1>
              <p
                v-if="pairingView.state === 'unpaired'"
                class="text-sm text-muted-foreground"
                data-testid="mobile-ai-description"
              >
                {{ t('shell.mobile.ai.pairDescription') }}
              </p>
              <p
                v-else
                class="text-sm text-destructive"
                role="alert"
                data-testid="mobile-ai-pairing-issue"
              >
                {{ issueMessage }}
              </p>
            </div>
            <section
              v-if="pairingView.state === 'unpaired' && pairingUnpairedNotice"
              class="flex flex-col gap-1 rounded-xl border border-border bg-card p-3"
              role="status"
              data-testid="mobile-ai-pairing-unpair-notice"
            >
              <p class="text-xs font-medium" data-testid="mobile-ai-pairing-unpair-notice-title">
                {{ t('shell.mobile.ai.pairingUnpairNoticeTitle') }}
              </p>
              <p
                class="text-xs text-muted-foreground"
                data-testid="mobile-ai-pairing-unpair-notice-description"
              >
                {{ t('shell.mobile.ai.pairingUnpairNoticeDescription') }}
              </p>
            </section>
            <form
              class="flex flex-col gap-2"
              data-testid="mobile-ai-pairing-form"
              @submit.prevent="pairWithCode"
            >
              <p
                v-if="pairingError"
                id="mobile-ai-pairing-error"
                class="text-xs text-destructive"
                role="alert"
                data-testid="mobile-ai-pairing-error"
                :data-pairing-error-kind="pairingError.kind"
                :data-pairing-error-field="pairingErrorField"
              >
                {{ t(pairingErrorKey(pairingError)) }}
              </p>
              <label class="text-xs text-muted-foreground" for="mobile-ai-pairing-input">
                {{ t('shell.mobile.ai.pairInputLabel') }}
              </label>
              <Textarea
                id="mobile-ai-pairing-input"
                v-model="pairingInput"
                class="min-h-20 w-full"
                data-testid="mobile-ai-pairing-input"
                :placeholder="t('shell.mobile.ai.pairInputPlaceholder')"
                :disabled="pairingBusy"
                :aria-invalid="pairingError !== null ? 'true' : undefined"
                :aria-describedby="pairingError !== null ? 'mobile-ai-pairing-error' : undefined"
                spellcheck="false"
                autocomplete="off"
                autocapitalize="off"
                rows="3"
              />
              <p
                v-if="pairingInput.length > 0 && inputKind === 'deep-link'"
                class="text-xs text-muted-foreground"
                data-testid="mobile-ai-pairing-input-hint"
              >
                {{ t('shell.mobile.ai.pairInputHintDeepLink') }}
              </p>
              <div class="flex flex-col gap-2">
                <Button
                  type="submit"
                  class="h-12 w-full"
                  data-testid="mobile-ai-pairing-submit"
                  :disabled="!canSubmitPairing"
                  @click="pairWithCode"
                >
                  <Link2 class="size-4" aria-hidden="true" />
                  {{ t(inviteFormActionKey) }}
                </Button>
                <Button
                  v-if="pairingInput.length > 0"
                  type="button"
                  variant="ghost"
                  class="h-10 w-full"
                  data-testid="mobile-ai-pairing-clear"
                  :disabled="pairingBusy"
                  @click="clearPairingCode"
                >
                  {{ t('shell.mobile.ai.pairClearAction') }}
                </Button>
              </div>
              <p class="text-xs text-muted-foreground" data-testid="mobile-ai-pairing-manual-hint">
                {{ t('shell.mobile.ai.pairManualHint') }}
              </p>
            </form>
          </section>
        </div>

        <section
          class="flex flex-col gap-1 rounded-xl border border-border bg-card p-3"
          data-testid="mobile-ai-t3-readonly"
          :data-t3-readonly-state="t3Readonly.state"
          :data-t3-readonly-reason="t3Readonly.reason ?? undefined"
        >
          <p class="text-xs font-medium" data-testid="mobile-ai-t3-readonly-label">
            {{ t(t3Readonly.labelKey) }}
          </p>
          <p class="text-xs text-muted-foreground" data-testid="mobile-ai-t3-readonly-reason">
            {{ t(t3Readonly.reasonKey) }}
          </p>
          <p class="text-xs text-muted-foreground" data-testid="mobile-ai-t3-readonly-next-step">
            {{ t(t3Readonly.nextStepKey) }}
          </p>
        </section>

        <section
          v-if="pairingLoaded && !hasPairingStore"
          class="flex flex-col gap-1 rounded-xl border border-border bg-card p-3"
          data-testid="mobile-ai-pairing-unavailable"
        >
          <p class="text-xs text-muted-foreground">
            {{ t('shell.mobile.ai.pairingUnavailableHint') }}
          </p>
        </section>

        <section
          class="flex flex-col gap-2 rounded-xl border border-border bg-card p-3"
          data-testid="mobile-ai-server"
          :aria-label="t('shell.mobile.ai.serverSection')"
        >
          <div class="flex items-center gap-2">
            <Server class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span class="text-xs text-muted-foreground">
              {{ t('shell.mobile.ai.serverLabel') }}
            </span>
          </div>
          <p
            v-if="serverAddress"
            class="min-w-0 break-all text-sm font-medium"
            data-testid="mobile-ai-server-address"
          >
            {{ serverAddress }}
          </p>
          <p v-else class="text-sm text-muted-foreground" data-testid="mobile-ai-server-unknown">
            {{ t('shell.mobile.ai.serverUnknown') }}
          </p>
        </section>
      </div>
    </div>
  </div>
</template>
