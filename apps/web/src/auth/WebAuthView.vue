<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { APP_DISPLAY_NAME, logo128 } from '@memoflow/assets';
import { Button } from '@memoflow/ui-vue-shadcn/components/ui/button';
import { Input } from '@memoflow/ui-vue-shadcn/components/ui/input';
import { Label } from '@memoflow/ui-vue-shadcn/components/ui/label';
import { Loader2 } from '@lucide/vue';
import { usePassword, useAuthenticationStore } from '@memoflow/account-ui';
import MobileServerPicker from './MobileServerPicker.vue';
import { OFFICIAL_SERVER_URL } from '../platform/mobile/server-selection';
import { loadWebAuthCapabilities } from './capabilities';
import { useWebAuth } from './useWebAuth';
import { getWebRuntime } from '../platform/mobile/runtime';
import {
  enterGuestMode,
  readGuestLoginOrigin,
  recordGuestLoginOrigin,
  returnToGuestMode,
} from '../platform/mobile/guest-profile';
import {
  applyAuthLocale,
  applyAuthTheme,
  normalizeLocale,
  readPresentationPreferenceState,
  writePresentationPreferenceState,
  type AuthLocale,
} from './presentation';
import {
  firstInvalidField,
  validateForgotPassword,
  validateLogin,
  validateRegistration,
  validateResetPassword,
  type ForgotField,
  type LoginField,
  type RegisterField,
  type ResetField,
  type ValidationErrors,
} from './validation';

type Scene = 'login' | 'register' | 'forgot' | 'reset' | 'verify';

const { t, locale } = useI18n();
const initialPresentation = readPresentationPreferenceState();
const currentLocale = ref<AuthLocale>(initialPresentation.locale);
applyAuthTheme();
applyAuthLocale(currentLocale.value);
locale.value = currentLocale.value;

const query = new URLSearchParams(window.location.search);
const resetToken = query.get('token') ?? '';
function normalizeReturnTo(value: string | null): string {
  if (!value || !value.startsWith('/')) return '/';
  try {
    const resolved = new URL(value, window.location.origin);
    if (resolved.origin !== window.location.origin) return '/';
    if (resolved.pathname === '/auth' || resolved.pathname.startsWith('/auth/')) {
      return ['/auth/device', '/auth/external-agent'].includes(resolved.pathname)
        ? `${resolved.pathname}${resolved.search}${resolved.hash}`
        : '/';
    }
    return `${resolved.pathname}${resolved.search}${resolved.hash}`;
  } catch {
    return '/';
  }
}
const returnTo = normalizeReturnTo(query.get('returnTo') ?? query.get('redirect'));
const scene = ref<Scene>(
  query.get('scene') === 'reset' && resetToken
    ? 'reset'
    : query.get('scene') === 'verify-email'
      ? 'verify'
      : query.get('scene') === 'forgot'
        ? 'forgot'
        : 'login',
);
const email = ref(query.get('email') ?? '');
const password = ref('');
const confirmPassword = ref('');
const name = ref('');
const newPassword = ref('');
const confirmNewPassword = ref('');
const action = ref<Scene | 'github' | null>(null);

const probeFailed = ref(false);

// Bitwarden-style server selection, only meaningful in the bundled Capacitor
// shell. A browser tab keeps the same-origin cookie lane and never shows this.
const runtime = getWebRuntime();
const isBundled = runtime.mode === 'bundled';
const showLocalFixture =
  import.meta.env.DEV &&
  import.meta.env.MODE === 'local-fixture' &&
  !isBundled &&
  location.hostname === '127.0.0.1';
const hasKnownGithubProvider = () => isBundled && runtime.authBaseUrl === OFFICIAL_SERVER_URL;
const githubLoginAvailable = ref(hasKnownGithubProvider());
let generation = 0;
async function refreshCapabilities() {
  const current = ++generation;
  githubLoginAvailable.value = hasKnownGithubProvider();
  probeFailed.value = false;
  const capabilities = await loadWebAuthCapabilities();
  if (current !== generation) return;
  githubLoginAvailable.value = capabilities.github;
  probeFailed.value = !!capabilities.probeFailed;
}
function serverChanged() {
  password.value = '';
  confirmPassword.value = '';
  switchScene(scene.value);
  void refreshCapabilities();
}

const loginErrors = reactive<ValidationErrors<LoginField>>({});
const registerErrors = reactive<ValidationErrors<RegisterField>>({});
const forgotErrors = reactive<ValidationErrors<ForgotField>>({});
const resetErrors = reactive<ValidationErrors<ResetField>>({});

const {
  loginByEmail,
  registerByEmail,
  startGithubLogin,
  deviceCode,
  cancelGithub,
  isLoading,
  errorMessage,
  successMessage,
  pendingVerificationEmail,
  clearError,
  clearSuccessMessage,
} = useWebAuth();

// Forgot/reset-password go through the unified password mutation receipt path
// (usePassword + authentication store). Failures persist a structured, safe
// receipt (localized allowlist message + request id + retryability) that is
// restored from localStorage when the page is unmounted and remounted. The
// reset token itself is never persisted — a reset-password failure retries by
// re-issuing a fresh reset link.
const passwordActions = usePassword();
const authStore = useAuthenticationStore();
const receipt = computed(() => authStore.passwordMutationError);
const passwordLoading = computed(() => passwordActions.isLoading.value);
const localSuccessMessage = ref<string | null>(null);

const hasGuestOrigin = ref(false);
function enterLocalGuestMode() {
  enterGuestMode();
  window.location.replace(returnTo);
}
function returnToLocalGuest() {
  returnToGuestMode();
  window.location.replace('/');
}

onMounted(() => {
  if (isBundled && runtime.selection.kind === 'guest') {
    recordGuestLoginOrigin();
  }
  hasGuestOrigin.value = isBundled && readGuestLoginOrigin() !== null;
  void refreshCapabilities();
});

const INPUT_CLASS =
  'h-10 rounded-md border-white/10 bg-white/[0.05] px-3 text-sm text-white placeholder:text-white/25 focus-visible:border-blue-400/60 focus-visible:ring-1 focus-visible:ring-blue-400/40 aria-[invalid=true]:border-red-400/70';

const localeOptions = computed(() => [
  { value: 'zh-CN' as const, label: t('auth.page.locales.zhCN') },
  { value: 'en-US' as const, label: t('auth.page.locales.enUS') },
]);
const legalTermsHref = computed(() =>
  currentLocale.value === 'zh-CN' ? '/legal/terms.zh-CN.html' : '/legal/terms.en-US.html',
);
const legalPrivacyHref = computed(() =>
  currentLocale.value === 'zh-CN' ? '/legal/privacy.zh-CN.html' : '/legal/privacy.en-US.html',
);
const title = computed(
  () =>
    ({
      login: t('auth.login.heading', { app: APP_DISPLAY_NAME }),
      register: t('auth.register.heading', { app: APP_DISPLAY_NAME }),
      forgot: t('auth.forgot.heading'),
      reset: t('auth.reset.heading'),
      verify: t('auth.verify.heading'),
    })[scene.value],
);
const description = computed(
  () =>
    ({
      login: t('auth.page.description'),
      register: t('auth.register.description'),
      forgot: t('auth.forgot.description'),
      reset: t('auth.reset.description'),
      verify: t('auth.verify.description', {
        email: pendingVerificationEmail.value || email.value,
      }),
    })[scene.value],
);

function setLocale(next: AuthLocale) {
  const normalized = normalizeLocale(next);
  currentLocale.value = normalized;
  locale.value = normalized;
  applyAuthLocale(normalized);
  writePresentationPreferenceState({ locale: normalized });
}

function replaceErrors<T extends string>(target: ValidationErrors<T>, next: ValidationErrors<T>) {
  for (const key of Object.keys(target)) delete target[key as T];
  Object.assign(target, next);
}

function clearValidationErrors() {
  replaceErrors(loginErrors, {});
  replaceErrors(registerErrors, {});
  replaceErrors(forgotErrors, {});
  replaceErrors(resetErrors, {});
}

function switchScene(next: Scene, options?: { keepSuccess?: boolean }) {
  action.value = null;
  clearError();
  if (!options?.keepSuccess) {
    clearSuccessMessage();
    localSuccessMessage.value = null;
  }
  clearValidationErrors();
  scene.value = next;
}

async function focusField<T extends string>(field: T | null, ids: Record<T, string>) {
  if (!field) return;
  await nextTick();
  document.getElementById(ids[field])?.focus();
}

async function submitLogin() {
  if (isLoading.value) return;
  const errors = validateLogin({ email: email.value, password: password.value });
  replaceErrors(loginErrors, errors);
  const invalid = firstInvalidField(errors, ['email', 'password']);
  if (invalid) return focusField(invalid, { email: 'email', password: 'password' });

  action.value = 'login';
  const outcome = await loginByEmail(
    { email: email.value.trim(), password: password.value },
    returnTo,
  );
  action.value = null;
  if (outcome === 'needs-email-verification') switchScene('verify', { keepSuccess: true });
}

async function submitRegistration() {
  if (isLoading.value) return;
  const errors = validateRegistration({
    email: email.value,
    password: password.value,
    confirmPassword: confirmPassword.value,
  });
  replaceErrors(registerErrors, errors);
  const invalid = firstInvalidField(errors, ['email', 'password', 'confirmPassword']);
  if (invalid) {
    return focusField(invalid, {
      email: 'reg-email',
      password: 'reg-password',
      confirmPassword: 'confirm-password',
    });
  }

  action.value = 'register';
  const outcome = await registerByEmail(
    {
      email: email.value.trim(),
      password: password.value,
      name: name.value.trim() || undefined,
    },
    returnTo,
  );
  action.value = null;
  if (outcome === 'needs-email-verification') switchScene('verify', { keepSuccess: true });
}

async function submitForgotPassword() {
  const errors = validateForgotPassword({ email: email.value });
  replaceErrors(forgotErrors, errors);
  const invalid = firstInvalidField(errors, ['email']);
  if (invalid) return focusField(invalid, { email: 'forgot-email' });
  action.value = 'forgot';
  const sent = await passwordActions.forgotPassword({ email: email.value.trim() });
  action.value = null;
  if (sent) {
    localSuccessMessage.value = t('auth.forgot.sent');
    clearError();
  }
}

async function submitResetPassword() {
  const errors = validateResetPassword({
    newPassword: newPassword.value,
    confirmPassword: confirmNewPassword.value,
  });
  replaceErrors(resetErrors, errors);
  const invalid = firstInvalidField(errors, ['newPassword', 'confirmPassword']);
  if (invalid) {
    return focusField(invalid, {
      newPassword: 'new-password',
      confirmPassword: 'confirm-new-password',
    });
  }
  if (!resetToken) return;
  action.value = 'reset';
  const success = await passwordActions.resetPassword({
    token: resetToken,
    newPassword: newPassword.value,
  });
  action.value = null;
  if (success) {
    localSuccessMessage.value = t('auth.reset.success');
    switchScene('login', { keepSuccess: true });
  }
}

/** Recover from a persisted receipt. The reset token is never stored, so a
 * reset-password receipt recovers by re-issuing a fresh reset link (forgot
 * flow with the email pre-filled); a forgot-password receipt re-sends the
 * reset email directly. */
async function handleReceiptRetry() {
  const current = receipt.value;
  if (!current) {
    return;
  }
  if (current.operation === 'reset-password') {
    switchScene('forgot');
    return;
  }
  await submitForgotPassword();
}

function handleReceiptDismiss() {
  authStore.clearPasswordMutationError();
}

/** Support handle only: the request id sits in the expandable receipt detail
 * and is copyable, so the failed action's main copy stays actionable. */
const receiptRequestIdCopied = ref(false);
let receiptRequestIdCopiedTimer: ReturnType<typeof setTimeout> | null = null;

function clearReceiptRequestIdCopiedTimer() {
  if (receiptRequestIdCopiedTimer) {
    clearTimeout(receiptRequestIdCopiedTimer);
    receiptRequestIdCopiedTimer = null;
  }
}

async function copyReceiptRequestId() {
  const requestId = receipt.value?.requestId;
  if (!requestId) {
    return;
  }
  try {
    await navigator.clipboard.writeText(requestId);
  } catch {
    receiptRequestIdCopied.value = false;
    return;
  }
  receiptRequestIdCopied.value = true;
  clearReceiptRequestIdCopiedTimer();
  receiptRequestIdCopiedTimer = setTimeout(() => {
    receiptRequestIdCopied.value = false;
    receiptRequestIdCopiedTimer = null;
  }, 2000);
}

watch(
  () => receipt.value?.requestId,
  () => {
    clearReceiptRequestIdCopiedTimer();
    receiptRequestIdCopied.value = false;
  },
);

onBeforeUnmount(() => {
  clearReceiptRequestIdCopiedTimer();
  cancelGithub?.();
});

async function handleGithubLogin() {
  action.value = 'github';
  await startGithubLogin(returnTo);
  action.value = null;
}

watch([email, password], () => {
  clearError();
  const next = validateLogin({ email: email.value, password: password.value });
  if (loginErrors.email && !next.email) delete loginErrors.email;
  if (loginErrors.password && !next.password) delete loginErrors.password;
  const forgot = validateForgotPassword({ email: email.value });
  if (forgotErrors.email && !forgot.email) delete forgotErrors.email;
});
watch([email, password, confirmPassword], () => {
  const next = validateRegistration({
    email: email.value,
    password: password.value,
    confirmPassword: confirmPassword.value,
  });
  for (const field of ['email', 'password', 'confirmPassword'] as const) {
    if (registerErrors[field] && !next[field]) delete registerErrors[field];
  }
});
watch([newPassword, confirmNewPassword], () => {
  clearError();
  const next = validateResetPassword({
    newPassword: newPassword.value,
    confirmPassword: confirmNewPassword.value,
  });
  for (const field of ['newPassword', 'confirmPassword'] as const) {
    if (resetErrors[field] && !next[field]) delete resetErrors[field];
  }
});
</script>

<template>
  <main
    data-testid="web-auth-page"
    :style="
      isBundled
        ? {
            paddingBottom: 'calc(64px + env(safe-area-inset-bottom))',
            paddingTop: 'calc(64px + env(safe-area-inset-top))',
          }
        : undefined
    "
    class="flex min-h-screen flex-col items-center justify-center overflow-x-hidden overflow-y-auto scrollbar-gutter-stable bg-neutral-950 px-4 py-16 text-white"
  >
    <div
      role="group"
      :aria-label="t('auth.page.languageSelector')"
      data-testid="auth-language-selector"
      :style="isBundled ? { top: 'calc(16px + env(safe-area-inset-top))' } : undefined"
      class="fixed right-4 top-4 flex border border-white/10 bg-neutral-900 p-0.5"
    >
      <Button
        v-for="option in localeOptions"
        :key="option.value"
        size="sm"
        :variant="currentLocale === option.value ? 'default' : 'ghost'"
        :aria-pressed="currentLocale === option.value"
        :data-testid="`auth-locale-${option.value}`"
        class="h-7 px-2 text-xs"
        @click="setLocale(option.value)"
      >
        {{ option.label }}
      </Button>
    </div>

    <section class="w-full max-w-sm" aria-labelledby="auth-title">
      <header class="mb-6 text-center">
        <img :src="logo128" :alt="APP_DISPLAY_NAME" class="mx-auto mb-4 h-16 w-16" />
        <h1 id="auth-title" class="text-2xl font-semibold">{{ title }}</h1>
        <p class="mt-2 text-sm leading-6 text-white/55">{{ description }}</p>
      </header>

      <p
        v-if="errorMessage"
        data-testid="auth-error-banner"
        class="mb-4 border border-red-400/20 bg-red-400/10 px-3 py-2 text-sm text-red-200"
        role="alert"
      >
        {{ errorMessage }}
      </p>
      <p
        v-if="successMessage || localSuccessMessage"
        data-testid="auth-success-banner"
        class="mb-4 border border-emerald-400/20 bg-emerald-400/10 px-3 py-2 text-sm text-emerald-200"
        role="status"
      >
        {{ successMessage || localSuccessMessage }}
      </p>

      <div
        v-if="receipt && (scene === 'forgot' || scene === 'reset')"
        role="alert"
        data-testid="web-auth-password-receipt"
        class="mb-4 flex flex-col gap-2 border border-red-400/20 bg-red-400/10 px-3 py-2 text-sm text-red-200"
      >
        <p data-testid="web-auth-password-receipt-message">{{ receipt.message }}</p>
        <details
          v-if="receipt.requestId"
          data-testid="web-auth-password-receipt-request-id-details"
          class="text-xs text-white/55"
        >
          <summary class="cursor-pointer select-none">
            {{ t('auth.receipt.requestIdDetails') }}
          </summary>
          <div class="mt-2 flex flex-wrap items-center gap-3">
            <span class="shrink-0">{{ t('auth.receipt.requestId') }}</span>
            <code
              data-testid="web-auth-password-receipt-request-id"
              class="min-w-0 break-all font-mono"
            >
              {{ receipt.requestId }}
            </code>
            <Button
              type="button"
              variant="link"
              data-testid="web-auth-password-receipt-copy-request-id"
              class="h-auto p-0 text-inherit underline underline-offset-2 hover:text-white"
              @click="copyReceiptRequestId"
            >
              {{
                receiptRequestIdCopied
                  ? t('auth.receipt.copiedRequestId')
                  : t('auth.receipt.copyRequestId')
              }}
            </Button>
          </div>
          <p class="mt-1">{{ t('auth.receipt.requestIdPurpose') }}</p>
        </details>
        <div class="flex gap-3">
          <Button
            v-if="receipt.retryable"
            type="button"
            variant="link"
            data-testid="web-auth-password-receipt-retry"
            class="h-auto p-0 text-inherit underline underline-offset-2 hover:text-white"
            @click="handleReceiptRetry"
          >
            {{ t('auth.receipt.retry') }}
          </Button>
          <Button
            type="button"
            variant="link"
            data-testid="web-auth-password-receipt-dismiss"
            class="h-auto p-0 text-inherit underline underline-offset-2 hover:text-white"
            @click="handleReceiptDismiss"
          >
            {{ t('auth.receipt.dismiss') }}
          </Button>
        </div>
      </div>

      <form
        v-if="scene === 'login'"
        data-testid="login-form"
        class="grid gap-4"
        novalidate
        @submit.prevent="submitLogin"
      >
        <div data-testid="login-username-input" class="grid gap-1.5">
          <Label for="email">{{ t('auth.field.email') }}</Label>
          <Input
            id="email"
            v-model="email"
            type="email"
            autocomplete="email"
            :class="INPUT_CLASS"
            :aria-invalid="Boolean(loginErrors.email)"
            :aria-describedby="loginErrors.email ? 'email-error' : undefined"
          />
          <p
            v-if="loginErrors.email"
            id="email-error"
            data-testid="login-email-error"
            class="text-xs text-red-300"
          >
            {{ t(loginErrors.email) }}
          </p>
        </div>
        <div data-testid="login-password-input" class="grid gap-1.5">
          <Label for="password">{{ t('auth.field.password') }}</Label>
          <Input
            id="password"
            v-model="password"
            type="password"
            autocomplete="current-password"
            :class="INPUT_CLASS"
            :aria-invalid="Boolean(loginErrors.password)"
            :aria-describedby="loginErrors.password ? 'password-error' : undefined"
          />
          <p
            v-if="loginErrors.password"
            id="password-error"
            data-testid="login-password-error"
            class="text-xs text-red-300"
          >
            {{ t(loginErrors.password) }}
          </p>
        </div>
        <Button
          data-testid="login-forgot-link"
          type="button"
          variant="link"
          class="h-auto justify-self-end p-0 text-xs text-white/55 hover:text-white"
          :disabled="isLoading"
          @click="switchScene('forgot')"
        >
          {{ t('auth.login.forgotLink') }}
        </Button>
        <Button data-testid="login-submit-button" type="submit" :disabled="isLoading">
          <Loader2 v-if="isLoading && action === 'login'" class="mr-2 h-4 w-4 animate-spin" />
          {{ t(isLoading && action === 'login' ? 'auth.login.submitting' : 'auth.login.submit') }}
        </Button>
        <a
          v-if="showLocalFixture"
          href="/local/"
          class="rounded-md border border-amber-300/40 py-2 text-center text-sm text-amber-200 hover:bg-amber-300/10"
        >
          {{
            currentLocale === 'zh-CN'
              ? '本机模式演示 · 仅示例数据'
              : 'Local demo · Sample data only'
          }}
        </a>
        <Button
          v-if="isBundled"
          data-testid="guest-mode-button"
          type="button"
          variant="outline"
          :disabled="isLoading"
          @click="enterLocalGuestMode"
        >
          {{ t('auth.guest.modeAction', '暂不登录，使用本机模式') }}
        </Button>
        <Button v-if="probeFailed" type="button" variant="outline" @click="refreshCapabilities">
          无法获取 GitHub 登录状态，点击重试
        </Button>
        <Button
          v-if="githubLoginAvailable && !deviceCode"
          data-testid="login-github-button"
          type="button"
          variant="outline"
          :disabled="isLoading"
          @click="handleGithubLogin"
        >
          {{ t('auth.login.github', 'Continue with GitHub') }}
        </Button>
        <div v-if="deviceCode" role="status" class="grid gap-2 text-center text-sm">
          <p>请在系统浏览器核对授权码并允许连接</p>
          <strong class="tracking-widest">{{ deviceCode }}</strong>
          <Button type="button" variant="outline" @click="cancelGithub">取消登录</Button>
        </div>
      </form>

      <form
        v-else-if="scene === 'register'"
        data-testid="register-form"
        class="grid gap-4"
        novalidate
        @submit.prevent="submitRegistration"
      >
        <div class="grid gap-1.5">
          <Label for="name">{{ t('auth.field.name', 'Name') }}</Label>
          <Input id="name" v-model="name" autocomplete="name" :class="INPUT_CLASS" />
        </div>
        <div class="grid gap-1.5">
          <Label for="reg-email">{{ t('auth.field.email') }}</Label>
          <Input
            id="reg-email"
            v-model="email"
            type="email"
            autocomplete="email"
            :class="INPUT_CLASS"
            :aria-invalid="Boolean(registerErrors.email)"
          />
          <p
            v-if="registerErrors.email"
            data-testid="register-email-error"
            class="text-xs text-red-300"
          >
            {{ t(registerErrors.email) }}
          </p>
        </div>
        <div class="grid gap-1.5">
          <Label for="reg-password">{{ t('auth.field.password') }}</Label>
          <Input
            id="reg-password"
            v-model="password"
            type="password"
            autocomplete="new-password"
            :class="INPUT_CLASS"
            :aria-invalid="Boolean(registerErrors.password)"
          />
          <p
            v-if="registerErrors.password"
            data-testid="register-password-error"
            class="text-xs text-red-300"
          >
            {{ t(registerErrors.password) }}
          </p>
        </div>
        <div class="grid gap-1.5">
          <Label for="confirm-password">{{ t('auth.field.confirmPassword') }}</Label>
          <Input
            id="confirm-password"
            v-model="confirmPassword"
            type="password"
            autocomplete="new-password"
            :class="INPUT_CLASS"
            :aria-invalid="Boolean(registerErrors.confirmPassword)"
          />
          <p
            v-if="registerErrors.confirmPassword"
            data-testid="register-confirm-password-error"
            class="text-xs text-red-300"
          >
            {{ t(registerErrors.confirmPassword) }}
          </p>
        </div>
        <Button data-testid="register-submit-button" type="submit" :disabled="isLoading">
          <Loader2 v-if="isLoading && action === 'register'" class="mr-2 h-4 w-4 animate-spin" />
          {{
            t(
              isLoading && action === 'register'
                ? 'auth.register.submitting'
                : 'auth.register.submit',
            )
          }}
        </Button>
      </form>

      <form
        v-else-if="scene === 'forgot'"
        data-testid="forgot-form"
        class="grid gap-4"
        novalidate
        @submit.prevent="submitForgotPassword"
      >
        <div class="grid gap-1.5">
          <Label for="forgot-email">{{ t('auth.field.email') }}</Label>
          <Input
            id="forgot-email"
            v-model="email"
            type="email"
            autocomplete="email"
            :class="INPUT_CLASS"
            :aria-invalid="Boolean(forgotErrors.email)"
          />
          <p v-if="forgotErrors.email" class="text-xs text-red-300">{{ t(forgotErrors.email) }}</p>
        </div>
        <Button data-testid="forgot-submit-button" type="submit" :disabled="passwordLoading">
          <Loader2
            v-if="passwordLoading && action === 'forgot'"
            class="mr-2 h-4 w-4 animate-spin"
          />
          {{
            t(
              passwordLoading && action === 'forgot'
                ? 'auth.forgot.submitting'
                : 'auth.forgot.submit',
            )
          }}
        </Button>
      </form>

      <form
        v-else-if="scene === 'reset'"
        data-testid="reset-form"
        class="grid gap-4"
        novalidate
        @submit.prevent="submitResetPassword"
      >
        <div class="grid gap-1.5">
          <Label for="new-password">{{ t('auth.field.newPassword') }}</Label>
          <Input
            id="new-password"
            v-model="newPassword"
            type="password"
            autocomplete="new-password"
            :class="INPUT_CLASS"
            :aria-invalid="Boolean(resetErrors.newPassword)"
          />
          <p v-if="resetErrors.newPassword" class="text-xs text-red-300">
            {{ t(resetErrors.newPassword) }}
          </p>
        </div>
        <div class="grid gap-1.5">
          <Label for="confirm-new-password">{{ t('auth.field.confirmPassword') }}</Label>
          <Input
            id="confirm-new-password"
            v-model="confirmNewPassword"
            type="password"
            autocomplete="new-password"
            :class="INPUT_CLASS"
            :aria-invalid="Boolean(resetErrors.confirmPassword)"
          />
          <p v-if="resetErrors.confirmPassword" class="text-xs text-red-300">
            {{ t(resetErrors.confirmPassword) }}
          </p>
        </div>
        <Button data-testid="reset-submit-button" type="submit" :disabled="passwordLoading">{{
          t('auth.reset.submit')
        }}</Button>
      </form>

      <section
        v-else
        data-testid="verify-email-form"
        class="border border-white/10 bg-white/[0.03] p-4 text-center text-sm leading-6 text-white/65"
      >
        {{
          t(
            'auth.verify.linkInstruction',
            'Open the verification link in your email. You can close this page afterward.',
          )
        }}
      </section>

      <div class="mt-5 flex justify-center text-sm text-white/55">
        <Button
          v-if="scene === 'login'"
          type="button"
          variant="link"
          class="h-auto p-0 text-inherit"
          :disabled="isLoading"
          @click="switchScene('register')"
        >
          {{ t('auth.login.registerLink') }}
        </Button>
        <Button
          v-else
          type="button"
          variant="link"
          data-testid="auth-back-to-login"
          class="h-auto p-0 text-inherit"
          @click="switchScene('login')"
        >
          {{ t('auth.verify.backToLogin') }}
        </Button>
      </div>
      <div v-if="isBundled && hasGuestOrigin" class="mt-2 flex justify-center">
        <Button
          type="button"
          variant="link"
          data-testid="return-to-guest-button"
          class="h-auto p-0 text-sm text-white/55 hover:text-white"
          :disabled="isLoading"
          @click="returnToLocalGuest"
        >
          {{ t('auth.guest.returnAction', '返回本机访客') }}
        </Button>
      </div>
    </section>

    <footer
      data-testid="auth-legal-footer"
      class="mt-6 max-w-sm text-center text-xs leading-5 text-white/40"
    >
      <span>{{ t('auth.page.legalNoticePrefix') }}</span>
      <a
        :href="legalTermsHref"
        target="_blank"
        rel="noopener noreferrer"
        data-testid="auth-terms-link"
        class="underline underline-offset-2"
        >{{ t('auth.page.termsOfService') }}</a
      >
      <span>{{ t('auth.page.legalNoticeMid') }}</span>
      <a
        :href="legalPrivacyHref"
        target="_blank"
        rel="noopener noreferrer"
        data-testid="auth-privacy-link"
        class="underline underline-offset-2"
        >{{ t('auth.page.privacyPolicy') }}</a
      >
      <span>{{ t('auth.page.legalNoticeSuffix') }}</span>
    </footer>
    <MobileServerPicker
      v-if="isBundled && (scene === 'login' || scene === 'register' || scene === 'forgot')"
      :disabled="isLoading || passwordLoading"
      @changed="serverChanged"
    />
  </main>
</template>
