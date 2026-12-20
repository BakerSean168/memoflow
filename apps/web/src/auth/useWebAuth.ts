import type { CloudSignInRequest, CloudSignUpRequest } from '@memoflow/cloud-auth-contracts';
import type { ResultError } from '@memoflow/transport-contracts/result';
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { startGithubPopupSignIn } from './github-popup-sign-in';
import { startMobileGithub } from './mobile-github';
import { translateAuthResultError } from './result-error';
import { getWebRuntime } from '../platform/mobile/runtime';
import { useAuthService } from './service';

export type AuthSuccessOutcome = 'authenticated' | 'needs-email-verification';

export function useWebAuth() {
  const service = useAuthService();
  const { t } = useI18n();
  const isLoading = ref(false);
  const error = ref<ResultError | null>(null);
  const successMessage = ref<string | null>(null);
  const pendingVerificationEmail = ref<string | null>(null);
  const attemptedEmail = ref('');
  const errorMessage = computed(() => {
    const runtime = getWebRuntime();
    const failure = error.value;
    if (runtime.mode === 'bundled' && failure) {
      const { status, requestId, path } = failure.context ?? {};
      const url = runtime.authBaseUrl + '/api/auth' + (path ?? '');
      const detail = [url, status && 'HTTP ' + status, requestId && '请求 ID ' + requestId]
        .filter(Boolean)
        .join(' · ');
      if (failure.code === 'MOBILE_GITHUB_FAILED')
        return translateAuthResultError(failure, t, { scope: 'auth' });
      if (failure.code === 'NETWORK_ERROR')
        return `无法连接 ${url}。请检查服务器地址、TLS 证书及反向代理是否允许来自 ${window.location.origin} 的跨域请求。`;
      if (failure.code === 'SESSION_NOT_FOUND')
        return `${runtime.authBaseUrl}/api/auth/get-session 未识别新会话，请检查代理是否转发 Authorization 请求头，然后重新登录。`;
      if (failure.code === 'TOKEN_STORAGE_FAILED')
        return '无法写入系统安全存储，请检查安装包是否包含 SecureStoragePlugin，修复后重新登录。';
      if (failure.code === 'INVALID_AUTH_RESPONSE')
        return `认证接口未返回用户信息，请检查反向代理是否将 /api/auth 转发到 API。${detail}`;
      if (failure.code === 'USER_ALREADY_EXISTS')
        return `${attemptedEmail.value} 已注册，请登录或重置密码。${detail}`;
      if (status === 409)
        return `请求与服务器现有数据冲突（${failure.code}），请核对 ${attemptedEmail.value || '当前账号'} 或尝试登录。${detail}`;
      if (status === 403)
        return `服务器拒绝请求，请核对受信任来源 ${window.location.origin} 和回调地址。${detail}`;
      if (status) return translateAuthResultError(failure, t, { scope: 'auth' }) + ' · ' + detail;
    }
    return error.value
      ? translateAuthResultError(error.value, t, {
          scope: 'auth',
          fallbackKey: 'auth.errors.UNKNOWN',
        })
      : null;
  });

  async function run<T>(
    operation: () => Promise<{ ok: true; data: T } | { ok: false; error: ResultError }>,
  ) {
    isLoading.value = true;
    error.value = null;
    try {
      const result = await operation();
      if (!result.ok) {
        error.value = result.error;
        return null;
      }
      return result.data;
    } finally {
      isLoading.value = false;
    }
  }

  async function loginByEmail(
    input: CloudSignInRequest,
    successUrl = '/',
  ): Promise<AuthSuccessOutcome | false> {
    isLoading.value = true;
    error.value = null;
    attemptedEmail.value = input.email;
    pendingVerificationEmail.value = null;
    try {
      const result = await service.signIn(input);
      if (!result.ok) {
        if (result.error.code === 'EMAIL_VERIFICATION_REQUIRED') {
          pendingVerificationEmail.value = input.email;
          return 'needs-email-verification';
        }
        error.value = result.error;
        return false;
      }
      if (!result.data.session) {
        pendingVerificationEmail.value = input.email;
        return 'needs-email-verification';
      }
      window.location.replace(successUrl);
      return 'authenticated';
    } finally {
      isLoading.value = false;
    }
  }

  async function registerByEmail(
    input: CloudSignUpRequest,
    successUrl = '/',
  ): Promise<AuthSuccessOutcome | false> {
    attemptedEmail.value = input.email;
    const data = await run(() => service.signUp(input));
    if (!data) return false;
    if (!data.session) {
      pendingVerificationEmail.value = input.email;
      successMessage.value = '验证邮件已发送，请通过邮件中的链接完成验证。';
      return 'needs-email-verification';
    }
    window.location.replace(successUrl);
    return 'authenticated';
  }

  async function forgotPassword(input: { email: string }): Promise<boolean> {
    const data = await run(() => service.forgotPassword(input.email));
    if (data === null) return false;
    successMessage.value = t('auth.forgot.sent');
    return true;
  }

  async function resetPassword(input: { token: string; newPassword: string }): Promise<boolean> {
    const data = await run(() => service.resetPassword(input));
    if (data === null) return false;
    successMessage.value = t('auth.reset.success');
    return true;
  }

  const deviceCode = ref('');
  let attempt: AbortController | undefined;
  async function startGithubLogin(successUrl = '/'): Promise<boolean> {
    isLoading.value = true;
    error.value = null;
    try {
      const runtime = getWebRuntime();
      attempt = new AbortController();
      const result =
        runtime.mode === 'bundled'
          ? await startMobileGithub(runtime, attempt.signal, (code) => {
              deviceCode.value = code;
            })
          : await startGithubPopupSignIn(service);
      if (result.kind === 'failed') {
        error.value = result.error;
        return false;
      }
      if (result.kind === 'cancelled') return false;

      window.location.replace(successUrl);
      return true;
    } finally {
      attempt = undefined;
      deviceCode.value = '';
      isLoading.value = false;
    }
  }

  return {
    deviceCode,
    cancelGithub: () => attempt?.abort(),
    loginByEmail,
    registerByEmail,
    forgotPassword,
    resetPassword,
    startGithubLogin,
    isLoading,
    errorMessage,
    successMessage,
    pendingVerificationEmail,
    clearError: () => {
      error.value = null;
    },
    clearSuccessMessage: () => {
      successMessage.value = null;
    },
  };
}
