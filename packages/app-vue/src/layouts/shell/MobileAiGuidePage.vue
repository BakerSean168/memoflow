<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import { Link2, MessageSquare, Server, X } from '@lucide/vue';
import { Button, Textarea } from '@memoflow/ui-vue-shadcn';
import { useAuthenticationStore } from '@memoflow/account-ui';
import {
  MOBILE_PAIRING_DEEPLINK_KEY,
  MOBILE_PAIRING_PARSER_KEY,
  MOBILE_PAIRING_STORE_KEY,
  RUNTIME_SERVER_ADDRESS_KEY,
  type MobilePairingDeepLinkEvent,
  type MobilePairingSessionStore,
  type PairingScope,
} from '../../di/keys';
import { resolveMobileServerAddress } from './mobile-me-page';
import { resolveMobileAiConnectionState, resolveMobileAiLoginTarget } from './mobile-ai-guide';
import {
  createPairingInviteSecretRecord,
  detectPairingInviteInputKind,
  isPairingExpired,
  looksLikePairingInviteInput,
  presentMobileAiPairing,
  resolveMobileAiGuideStateFromPairing,
  resolveMobilePairingScope,
  type MobileAiPairingInviteRecord,
  type MobileAiPairingRecordLike,
  type MobileAiPairingView,
  type PairingInviteFailureView,
} from './mobile-ai-desktop';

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

interface LegacyPairingStore {
  load(baseUrl: string, profile?: string): Promise<MobileAiPairingRecordLike | null>;
  save(record: MobileAiPairingInviteRecord, profile?: string): Promise<void>;
  clear(baseUrl: string, profile?: string): Promise<void>;
}

function resolveSessionPairingStore(store: unknown): MobilePairingSessionStore | null {
  if (!store || typeof store !== 'object') return null;
  const candidate = store as Partial<MobilePairingSessionStore>;
  return typeof candidate.load === 'function' &&
    typeof candidate.replace === 'function' &&
    typeof candidate.clear === 'function'
    ? (candidate as MobilePairingSessionStore)
    : null;
}

function resolveLegacyPairingStore(store: unknown): LegacyPairingStore | null {
  if (!store || typeof store !== 'object') return null;
  const candidate = store as Partial<LegacyPairingStore>;
  if (typeof (store as { replace?: unknown }).replace === 'function') return null;
  return typeof candidate.load === 'function' &&
    typeof candidate.save === 'function' &&
    typeof candidate.clear === 'function'
    ? (candidate as LegacyPairingStore)
    : null;
}

const sessionPairingStore = resolveSessionPairingStore(pairingStore);
const legacyPairingStore = resolveLegacyPairingStore(pairingStore);
const hasPairingStore = sessionPairingStore !== null || legacyPairingStore !== null;

const pairingView = ref<MobileAiPairingView>(presentMobileAiPairing(null));
const pairingLoaded = ref(false);
const pairingBusy = ref(false);
const pairingError = ref<PairingInviteFailureView | null>(null);
const pairingErrorField = computed(() =>
  pairingError.value !== null && 'field' in pairingError.value
    ? pairingError.value.field
    : undefined,
);
const pairingInput = ref('');

const desktopGuideState = computed(() =>
  resolveMobileAiGuideStateFromPairing({
    hasSession: authStore.isAuthenticated,
    pairing: { paired: pairingView.value.added },
  }),
);

const pairingExpired = computed(() => isPairingExpired(pairingView.value));
const inputKind = computed(() => detectPairingInviteInputKind(pairingInput.value));
const canSubmitPairing = computed(
  () => looksLikePairingInviteInput(pairingInput.value) && !pairingBusy.value,
);

let loadRevision = 0;
async function loadPairing(): Promise<void> {
  const revision = ++loadRevision;
  const scope = pairingScope.value;
  if (!hasPairingStore || !scope) {
    pairingView.value = presentMobileAiPairing(null);
    pairingLoaded.value = true;
    return;
  }
  try {
    if (sessionPairingStore) {
      const record = await sessionPairingStore.load(scope);
      if (revision === loadRevision) pairingView.value = presentMobileAiPairing(record);
    } else if (legacyPairingStore) {
      const record = await legacyPairingStore.load(scope.serverOrigin, scope.identityId);
      if (revision === loadRevision) pairingView.value = presentMobileAiPairing(record);
    }
  } catch {
    if (revision === loadRevision) pairingView.value = presentMobileAiPairing(null);
  } finally {
    if (revision === loadRevision) pairingLoaded.value = true;
  }
}

watch(
  pairingScope,
  () => {
    pairingError.value = null;
    void loadPairing();
  },
  { immediate: true },
);

async function submitPairingCode(): Promise<void> {
  if (pairingBusy.value) return;
  const raw = pairingInput.value.trim();
  if (raw.length === 0) return;
  pairingError.value = null;
  const scope = pairingScope.value;
  if (!hasPairingStore || !scope) {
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
  pairingBusy.value = true;
  try {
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
    if (sessionPairingStore) {
      const record = createPairingInviteSecretRecord(invite);
      await sessionPairingStore.replace(scope, record);
      pairingView.value = presentMobileAiPairing(record);
    } else if (legacyPairingStore) {
      await legacyPairingStore.save(invite, scope.identityId);
      pairingView.value = presentMobileAiPairing(invite);
    }
    pairingInput.value = '';
  } catch {
    pairingError.value = { kind: 'format' };
  } finally {
    pairingBusy.value = false;
  }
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

async function unpair(): Promise<void> {
  if (pairingBusy.value) return;
  pairingError.value = null;
  const scope = pairingScope.value;
  if (!hasPairingStore || !scope) {
    pairingView.value = presentMobileAiPairing(null);
    return;
  }
  pairingBusy.value = true;
  try {
    if (sessionPairingStore) {
      await sessionPairingStore.clear(scope);
    } else if (legacyPairingStore) {
      await legacyPairingStore.clear(scope.serverOrigin, scope.identityId);
    }
  } catch {
    // 清除失败按仍保留处理，不伪造已解除。
  } finally {
    pairingView.value = presentMobileAiPairing(null);
    pairingBusy.value = false;
  }
}

/** 连接动作：进入既有登录入口，并带回本页地址。 */
function connectServer(): void {
  const target = resolveMobileAiLoginTarget(route.fullPath);
  void router.push(target).catch(() => {});
}

// 登录会话就绪后重新读取当前作用域的配对凭据（页面首次挂载时可能尚未有 scope）。
watch(
  () => authStore.isAuthenticated,
  (signedIn) => {
    if (signedIn) void loadPairing();
  },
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
  >
    <div class="min-h-0 flex-1 overflow-y-auto" data-testid="mobile-ai-scroll">
      <div class="flex flex-col gap-4 px-4 py-4">
        <div data-testid="mobile-ai-desktop-guide">
          <p
            v-if="pairingError"
            id="mobile-ai-pairing-error"
            class="mb-3 text-xs text-destructive"
            role="alert"
            data-testid="mobile-ai-pairing-error"
            :data-pairing-error-kind="pairingError.kind"
            :data-pairing-error-field="pairingErrorField"
          >
            {{ t(pairingErrorKey(pairingError)) }}
          </p>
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
            v-else-if="desktopGuideState === 'unpaired'"
            class="flex flex-col gap-3"
            data-testid="mobile-ai-pairing"
          >
            <div class="flex flex-col gap-2">
              <h1 class="text-base font-semibold" data-testid="mobile-ai-title">
                {{ t('shell.mobile.ai.pairTitle') }}
              </h1>
              <p class="text-sm text-muted-foreground" data-testid="mobile-ai-description">
                {{ t('shell.mobile.ai.pairDescription') }}
              </p>
            </div>
            <form
              class="flex flex-col gap-2"
              data-testid="mobile-ai-pairing-form"
              @submit.prevent="pairWithCode"
            >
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
                  {{ t('shell.mobile.ai.pairAction') }}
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

          <section
            v-else-if="desktopGuideState === 'connecting'"
            class="flex flex-col gap-3"
            data-testid="mobile-ai-connecting"
          >
            <div class="flex flex-col gap-2">
              <h1 class="text-base font-semibold" data-testid="mobile-ai-title">
                {{ t('shell.mobile.ai.connectingTitle') }}
              </h1>
              <p class="text-sm text-muted-foreground" data-testid="mobile-ai-description">
                {{ t('shell.mobile.ai.connectingDescription') }}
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
                v-if="pairingExpired"
                class="text-xs text-destructive"
                role="status"
                data-testid="mobile-ai-pairing-expired"
              >
                {{ t('shell.mobile.ai.pairingExpired') }}
              </p>
            </section>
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
              variant="outline"
              class="h-12 w-full"
              data-testid="mobile-ai-unpair"
              :disabled="pairingBusy"
              @click="unpair"
            >
              <X class="size-4" aria-hidden="true" />
              {{ t('shell.mobile.ai.unpairAction') }}
            </Button>
          </section>

          <section
            v-else-if="desktopGuideState === 'unavailable'"
            class="flex flex-col gap-3"
            data-testid="mobile-ai-not-ready"
          >
            <div class="flex flex-col gap-2">
              <h1 class="text-base font-semibold" data-testid="mobile-ai-title">
                {{ t('shell.mobile.ai.connectedTitle') }}
              </h1>
              <p class="text-sm text-muted-foreground" data-testid="mobile-ai-description">
                {{ t('shell.mobile.ai.unavailableDescription') }}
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
            v-else
            class="flex flex-col gap-3"
            data-testid="mobile-ai-desktop-status"
            :data-mobile-ai-desktop-state="desktopGuideState"
          >
            <div class="flex flex-col gap-2">
              <h1 class="text-base font-semibold" data-testid="mobile-ai-title">
                {{ t('shell.mobile.ai.connectedTitle') }}
              </h1>
              <p class="text-sm text-muted-foreground" data-testid="mobile-ai-description">
                {{ t('shell.mobile.ai.unavailableDescription') }}
              </p>
            </div>
            <Button
              v-if="pairingView.added"
              type="button"
              variant="outline"
              class="h-12 w-full"
              data-testid="mobile-ai-unpair"
              :disabled="pairingBusy"
              @click="unpair"
            >
              <X class="size-4" aria-hidden="true" />
              {{ t('shell.mobile.ai.unpairAction') }}
            </Button>
          </section>
        </div>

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
