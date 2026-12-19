<script setup lang="ts">
// Ported from pingdotgg/t3code (MIT License, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
// apps/web/src/components/settings/ProviderAuthenticationSection.tsx.
// MemoFlow's local Desktop auth port replaces T3's environment RPC commands.
import { computed, inject, onBeforeUnmount, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { Button, Input } from '@memoflow/ui-vue-shadcn';
import {
  LocalAgentAuthStateSchema,
  type LocalAgentAccountSummary,
  type LocalAgentAuthFailure,
  type LocalAgentAuthState,
  type LocalAgentConnection,
  type LocalAgentDriver,
  type LocalAgentStatus,
} from '@memoflow/ai-contracts';
import { SystemChannels } from '@memoflow/desktop-contracts';
import { useSettingUiHost } from '../setting-ui-host';
const settingHost = useSettingUiHost();

const props = withDefaults(
  defineProps<{
    connection?: LocalAgentConnection | null | undefined;
    driver: LocalAgentDriver;
    instanceId?: string | undefined;
    enabled?: boolean | undefined;
    status?: LocalAgentStatus | undefined;
    account?: LocalAgentAccountSummary | undefined;
    draftDirty?: boolean | undefined;
    launchChanged?: boolean | undefined;
    busy: boolean;
    readOnly?: boolean | undefined;
  }>(),
  {
    connection: null,
    instanceId: undefined,
    enabled: true,
    status: undefined,
    account: undefined,
    draftDirty: false,
    launchChanged: false,
    readOnly: false,
  },
);
const emit = defineEmits<{
  verified: [status: LocalAgentStatus];
  check: [];
}>();

const { t } = useI18n();
const local = inject(settingHost.AI_LOCAL_AGENT_KEY, undefined);
const bridge = inject(settingHost.DESKTOP_BRIDGE_KEY, undefined);
const isAntigravity = computed(() => props.driver === 'antigravity');
const connectionId = computed(() => props.connection?.id);
const showAccount = ref(false);

watch(
  () => [props.connection?.id, props.instanceId, props.driver, props.status, props.launchChanged],
  () => {
    showAccount.value = false;
  },
);

const accountLabel = computed(() => {
  const current = props.account;
  if (!current) return '';
  if (current.email) {
    if (showAccount.value) return current.email;
    const at = current.email.indexOf('@');
    return `${current.email[0]}***${current.email.slice(at)}`;
  }
  return t(
    current.type === 'chatgpt'
      ? 'setting.ai.chatgptAccount'
      : current.type === 'api_key'
        ? 'setting.ai.apiKeyAccount'
        : 'setting.ai.connectedAccount',
  );
});
const accountPlan = computed(() => {
  const current = props.account;
  if (current?.type !== 'chatgpt' || !current.planType || current.planType === 'free')
    return undefined;
  return `ChatGPT ${current.planType[0].toUpperCase()}${current.planType.slice(1)}`;
});

const auth = ref<LocalAgentAuthState | null>(null);
const authFailure = ref<LocalAgentAuthFailure | null>(null);
const authBusy = ref(false);
const callbackOpen = ref(false);
const callbackValue = ref('');
const copied = ref(false);
const openFailed = ref(false);
const signingIn = computed(
  () => authBusy.value || ['starting', 'waiting', 'verifying'].includes(auth.value?.phase ?? ''),
);
let pollTimer: ReturnType<typeof setTimeout> | undefined;
let pollGeneration = 0;
let openedUrl: string | undefined;

function stopPolling() {
  pollGeneration++;
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = undefined;
}
function failureMessage(failure: LocalAgentAuthFailure) {
  return t(`setting.agentInstances.antigravityAuthFailure.${failure}`);
}
const loginMessage = computed(() => {
  if (authFailure.value) return failureMessage(authFailure.value);
  if (isAntigravity.value && props.draftDirty)
    return t('setting.agentInstances.antigravityLoginSaveFirst');
  if (isAntigravity.value && props.status?.status === 'not_installed')
    return t('setting.agentInstances.antigravityExecutableMissing');
  const state = auth.value;
  if (state?.phase === 'starting') return t('setting.agentInstances.antigravityLoginStarting');
  if (state?.phase === 'waiting') {
    if (!state.authorizationUrl) return t('setting.agentInstances.antigravityLoginBrowserPending');
    if (openFailed.value) return t('setting.agentInstances.antigravityLoginOpenFailed');
    return t('setting.agentInstances.antigravityLoginWaiting');
  }
  if (state?.phase === 'verifying') return t('setting.agentInstances.antigravityLoginVerifying');
  if (state?.phase === 'succeeded') return t('setting.agentInstances.antigravityLoginSucceeded');
  if (state?.phase === 'cancelled') return t('setting.agentInstances.antigravityLoginCancelled');
  if (!isAntigravity.value) return '';
  if (props.status?.status === 'login_required')
    return t('setting.agentInstances.antigravityLoginRequired');
  if (props.status?.status === 'unavailable')
    return t('setting.agentInstances.antigravityUnavailable');
  return '';
});
const showLoginAction = computed(
  () =>
    isAntigravity.value &&
    Boolean(local) &&
    Boolean(connectionId.value) &&
    props.enabled !== false &&
    !signingIn.value &&
    auth.value?.phase !== 'succeeded' &&
    props.status?.status !== 'not_installed' &&
    (props.status?.status !== 'ready' ||
      auth.value?.phase === 'failed' ||
      auth.value?.phase === 'cancelled'),
);
const showSignedInActions = computed(
  () =>
    isAntigravity.value &&
    Boolean(connectionId.value) &&
    !signingIn.value &&
    (auth.value?.phase === 'succeeded' || props.status?.status === 'ready'),
);
const showLoginLink = computed(
  () => auth.value?.phase === 'waiting' && Boolean(auth.value.authorizationUrl),
);
const authorizationUrl = computed(() => auth.value?.authorizationUrl ?? '');

async function openAuthorization(url: string) {
  if (!bridge) {
    openFailed.value = true;
    return;
  }
  try {
    const result = await bridge.invoke(SystemChannels.OPEN_EXTERNAL_URL, { url });
    openFailed.value = !(
      result &&
      typeof result === 'object' &&
      'ok' in result &&
      (result as { ok?: unknown }).ok === true
    );
  } catch {
    openFailed.value = true;
  }
}
function applyAuth(raw: unknown, options: { keepFailure?: boolean; restore?: boolean } = {}) {
  const parsed = LocalAgentAuthStateSchema.safeParse(raw);
  if (!parsed.success) {
    stopPolling();
    auth.value = null;
    authFailure.value = 'unavailable';
    return;
  }
  const state = parsed.data;
  auth.value = state;
  if (state.failure && !options.keepFailure) authFailure.value = state.failure;
  if (state.authorizationUrl && state.authorizationUrl !== openedUrl) {
    openedUrl = state.authorizationUrl;
    if (!options.restore) void openAuthorization(state.authorizationUrl);
  }
  if (['failed', 'cancelled', 'idle', 'succeeded'].includes(state.phase)) {
    stopPolling();
    if (state.phase === 'succeeded') {
      if (state.status?.status === 'ready') emit('verified', state.status);
      else emit('check');
    } else if (state.phase === 'idle') emit('check');
  }
}
function schedulePoll() {
  stopPolling();
  const generation = pollGeneration;
  const tick = async () => {
    const client = local;
    const id = connectionId.value;
    if (!client || !id || generation !== pollGeneration) return;
    try {
      const state = await client.loginStatus(id);
      if (generation !== pollGeneration) return;
      applyAuth(state, { keepFailure: true });
    } catch {
      if (generation !== pollGeneration) return;
    }
    if (generation === pollGeneration && signingIn.value) pollTimer = setTimeout(tick, 1_000);
  };
  pollTimer = setTimeout(tick, 1_000);
}
async function restoreLogin() {
  const client = local;
  const id = connectionId.value;
  const generation = pollGeneration;
  if (!isAntigravity.value || !client || !id) return;
  try {
    const state = await client.loginStatus(id);
    if (generation !== pollGeneration || id !== connectionId.value) return;
    applyAuth(state, { restore: true });
    if (signingIn.value) schedulePoll();
  } catch {
    // A transient status failure must not start an authorization flow.
  }
}
async function startLogin() {
  const client = local;
  const id = connectionId.value;
  if (!client || !id || authBusy.value) return;
  stopPolling();
  authBusy.value = true;
  authFailure.value = null;
  copied.value = false;
  openFailed.value = false;
  callbackOpen.value = false;
  callbackValue.value = '';
  openedUrl = undefined;
  try {
    applyAuth(await client.startLogin(id));
    if (signingIn.value) schedulePoll();
  } catch {
    authFailure.value = 'unavailable';
  } finally {
    authBusy.value = false;
  }
}
async function cancelLogin() {
  const client = local;
  const id = connectionId.value;
  const flowId = auth.value?.flowId;
  if (!client || !id || !flowId) return;
  try {
    applyAuth(await client.cancelLogin(id, flowId));
  } catch {
    authFailure.value = 'unavailable';
  }
}
async function signOut() {
  const client = local;
  const id = connectionId.value;
  if (!client || !id || authBusy.value) return;
  authBusy.value = true;
  authFailure.value = null;
  try {
    applyAuth(await client.signOut(id));
    auth.value = null;
  } catch {
    authFailure.value = 'unavailable';
  } finally {
    authBusy.value = false;
  }
}
async function copyAuthorization() {
  const url = auth.value?.authorizationUrl;
  if (!url || typeof navigator === 'undefined' || !navigator.clipboard) {
    copied.value = false;
    return;
  }
  try {
    await navigator.clipboard.writeText(url);
    copied.value = true;
  } catch {
    copied.value = false;
  }
}
function selectAuthorization(event: Event) {
  const input = event.target as HTMLInputElement;
  input.select();
}
async function submitCallback() {
  const client = local;
  const id = connectionId.value;
  const flowId = auth.value?.flowId;
  const value = callbackValue.value.trim();
  if (!client || !id || !flowId || !value) return;
  try {
    const state = await client.completeLogin(id, flowId, value);
    applyAuth(state, { keepFailure: true });
    if (state.failure) authFailure.value = state.failure;
    else callbackValue.value = '';
  } catch {
    authFailure.value = 'unavailable';
  }
}
watch(
  () => [connectionId.value, props.driver],
  () => {
    stopPolling();
    auth.value = null;
    authFailure.value = null;
    copied.value = false;
    openFailed.value = false;
    callbackOpen.value = false;
    callbackValue.value = '';
    openedUrl = undefined;
    void restoreLogin();
  },
  { immediate: true },
);
onBeforeUnmount(stopPolling);
</script>

<template>
  <div class="min-w-0 space-y-3">
    <div
      v-if="account"
      class="flex flex-wrap items-center gap-2 px-3 text-xs text-muted-foreground"
      data-testid="ai-native-auth-summary"
    >
      <span>{{ t('setting.ai.authenticatedAs') }}</span>
      <span
        class="min-w-0 break-all font-medium text-foreground"
        data-testid="ai-native-auth-identity"
      >
        {{ accountLabel }}
      </span>
      <span v-if="accountPlan" data-testid="ai-native-auth-plan">· {{ accountPlan }}</span>
      <Button
        v-if="account.email"
        type="button"
        variant="ghost"
        size="sm"
        class="h-6 px-1.5 text-xs"
        :aria-label="t(showAccount ? 'setting.ai.hideAccount' : 'setting.ai.revealAccount')"
        :disabled="busy"
        data-testid="ai-native-auth-toggle"
        @click="showAccount = !showAccount"
        >{{ t(showAccount ? 'setting.ai.hideAccount' : 'setting.ai.revealAccount') }}</Button
      >
    </div>

    <section v-if="isAntigravity" class="space-y-3" data-testid="ai-agy-account">
      <h4 class="px-3 text-xs font-medium text-muted-foreground">
        {{ t('setting.agentInstances.antigravityLoginTitle') }}
      </h4>
      <div class="border-t border-border pt-5">
        <p
          v-if="loginMessage"
          class="min-w-0 truncate text-xs leading-5 text-muted-foreground"
          role="status"
          :title="loginMessage"
          data-testid="ai-agy-login-status"
        >
          {{ loginMessage }}
        </p>
        <p
          v-if="isAntigravity && !connectionId && !signingIn"
          class="mt-1 min-w-0 truncate text-[11px] leading-4 text-muted-foreground"
          :title="t('setting.agentInstances.antigravityLoginNoConnection')"
          data-testid="ai-agy-login-no-connection"
        >
          {{ t('setting.agentInstances.antigravityLoginNoConnection') }}
        </p>
        <div v-if="local" class="mt-2 flex flex-wrap items-center gap-1.5">
          <Button
            v-if="showLoginAction"
            type="button"
            size="sm"
            class="h-8"
            :disabled="busy || readOnly || authBusy || !connectionId || draftDirty"
            data-testid="ai-agy-login"
            @click="startLogin"
            >{{
              auth?.phase === 'failed' || auth?.phase === 'cancelled'
                ? t('setting.agentInstances.antigravityLoginRetry')
                : t('setting.agentInstances.antigravityLoginAction')
            }}</Button
          >
          <template v-if="showLoginLink">
            <Button
              type="button"
              size="sm"
              variant="outline"
              class="h-8"
              :disabled="readOnly"
              data-testid="ai-agy-login-open"
              @click="openAuthorization(authorizationUrl)"
              >{{ t('setting.agentInstances.antigravityLoginOpen') }}</Button
            >
            <Button
              type="button"
              size="sm"
              variant="ghost"
              class="h-8"
              :disabled="readOnly"
              data-testid="ai-agy-login-copy"
              @click="copyAuthorization"
              >{{
                copied
                  ? t('setting.agentInstances.antigravityLoginCopied')
                  : t('setting.agentInstances.antigravityLoginCopy')
              }}</Button
            >
          </template>
          <Button
            v-if="signingIn"
            type="button"
            size="sm"
            variant="ghost"
            class="h-8"
            :disabled="readOnly"
            data-testid="ai-agy-login-cancel"
            @click="cancelLogin"
            >{{ t('setting.agentInstances.antigravityLoginCancel') }}</Button
          >
          <template v-if="showSignedInActions">
            <Button
              type="button"
              size="sm"
              variant="outline"
              class="h-8"
              :disabled="busy || readOnly || authBusy"
              data-testid="ai-agy-login-switch"
              @click="startLogin"
              >{{ t('setting.agentInstances.antigravityLoginSwitch') }}</Button
            >
            <Button
              type="button"
              size="sm"
              variant="ghost"
              class="h-8"
              :disabled="busy || readOnly || authBusy"
              data-testid="ai-agy-sign-out"
              @click="signOut"
              >{{ t('setting.agentInstances.antigravityLoginSignOut') }}</Button
            >
          </template>
        </div>
        <div v-if="showLoginLink" class="mt-2 min-w-0 space-y-2">
          <Input
            :model-value="authorizationUrl"
            readonly
            class="h-8 min-w-0 text-[11px]"
            data-testid="ai-agy-login-link"
            :aria-label="t('setting.agentInstances.antigravityLoginCopy')"
            @focus="selectAuthorization"
          />
          <Button
            type="button"
            variant="link"
            class="h-auto p-0 text-[11px] font-normal leading-4 text-muted-foreground underline-offset-2"
            data-testid="ai-agy-callback-toggle"
            @click="callbackOpen = !callbackOpen"
          >
            {{ t('setting.agentInstances.antigravityLoginCallbackHint') }}
          </Button>
          <form
            v-if="callbackOpen"
            class="flex min-w-0 items-center gap-2"
            @submit.prevent="submitCallback"
          >
            <Input
              v-model="callbackValue"
              class="h-8 min-w-0 flex-1 text-[11px]"
              :placeholder="t('setting.agentInstances.antigravityLoginCallbackPlaceholder')"
              data-testid="ai-agy-callback-input"
            />
            <Button
              type="submit"
              size="sm"
              variant="outline"
              class="h-8"
              :disabled="!callbackValue.trim()"
              data-testid="ai-agy-callback-submit"
              >{{ t('setting.agentInstances.antigravityLoginCallbackAction') }}</Button
            >
          </form>
        </div>
      </div>
    </section>
  </div>
</template>
