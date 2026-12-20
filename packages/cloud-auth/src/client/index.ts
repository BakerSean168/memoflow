import type {
  CloudAccountSecurityPort,
  AccountVerificationPurpose,
  AccountVerificationChallenge,
  AccountSecuritySession,
  CloudAuthClientPort,
  CloudAuthDesktopClientPort,
  CloudAuthWebClientPort,
  CloudAuthResponse,
  DesktopCloudConnectionAttempt,
  CloudSessionState,
  CloudSignInRequest,
  CloudSignUpRequest,
} from '@memoflow/cloud-auth-contracts';
export type {
  CloudAuthClientPort,
  CloudAuthDesktopClientPort,
  CloudAuthWebClientPort,
} from '@memoflow/cloud-auth-contracts';
import { fail, ok, type Result } from '@memoflow/transport-contracts/result';
import { EXPECTED_IDENTITY_HEADER } from '@memoflow/transport-contracts';
import { CloudAuthChannels } from '@memoflow/desktop-contracts';
import type { IResultIpcClient } from '@memoflow/ipc-client';
import { mapBetterAuthFailure } from './adapters/better-auth-error-mapper.js';

export { mapBetterAuthFailure } from './adapters/better-auth-error-mapper.js';

interface BetterAuthUser {
  id: string;
  email: string;
  name: string;
  emailVerified: boolean;
}

interface BetterAuthSession {
  id: string;
  expiresAt: string | Date;
}

interface BetterAuthSignInResponse {
  token: string | null;
  user: BetterAuthUser;
}

function normalizeBaseUrl(value: string): string {
  return value.replace(/\/api\/v1\/?$/, '').replace(/\/$/, '');
}

export interface CloudAuthHttpClientOptions {
  readonly baseUrl?: string;
  /** The identity the page believes it is acting as. */
  readonly expectedIdentityProvider?: () => string | null | undefined;
  /** Called when a guarded auth call is rejected because the tab is stale. */
  readonly onUnauthorized?: () => void;
  /**
   * Dynamic base URL resolved per request; overrides `baseUrl` when present.
   * The bundled mobile client switches servers after discovery, so the auth
   * base must not be frozen at construction time.
   */
  readonly baseUrlProvider?: () => string;
  /** Bearer token source for the cookie-less bundled mobile lane. */
  readonly tokenProvider?: { getAccessToken(): string | null };
  /** Persist the session token on sign-in and clear it on sign-out. */
  readonly onTokenReceived?: (token: string | null) => void | Promise<void>;
  /** fetch credentials mode; bundled mobile uses 'omit' (Bearer only, no cookie). */
  readonly credentials?: RequestCredentials;
}

function account(user: BetterAuthUser) {
  return { id: user.id, email: user.email, name: user.name, emailVerified: user.emailVerified };
}

class CloudAuthHttpClient implements CloudAuthWebClientPort, CloudAccountSecurityPort {
  constructor(
    private readonly baseUrl: string,
    private readonly options: CloudAuthHttpClientOptions,
  ) {}

  /** Resolve the auth base per request so mobile server switches take effect. */
  private resolvedBaseUrl(): string {
    return normalizeBaseUrl(this.options.baseUrlProvider?.() ?? this.baseUrl);
  }

  private async request<T>(path: string, body?: unknown): Promise<Result<T>> {
    try {
      const headers: Record<string, string> = {};
      if (body !== undefined) headers['content-type'] = 'application/json';
      const token = this.options.tokenProvider?.getAccessToken();
      if (token) headers.authorization = `Bearer ${token}`;
      const expectedIdentity = this.options.expectedIdentityProvider?.();
      if (expectedIdentity) headers[EXPECTED_IDENTITY_HEADER] = expectedIdentity;
      const response = await fetch(`${this.resolvedBaseUrl()}/api/auth${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        credentials: this.options.credentials ?? 'include',
        headers: Object.keys(headers).length > 0 ? headers : undefined,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const payload = (await response.json().catch(() => null)) as
        | T
        | {
            code?: string;
            message?: string;
            error?: string;
            error_description?: string;
          }
        | null;
      if (!response.ok) {
        if (this.requiresActingIdentity(path) && [401, 409].includes(response.status)) {
          this.options.onUnauthorized?.();
        }
        const failure = mapBetterAuthFailure(payload, response.status);
        if (this.options.credentials === 'omit') {
          return fail({
            ...failure,
            context: {
              status: response.status,
              requestId: response.headers.get('x-request-id'),
              path,
            },
          });
        }
        return fail(failure);
      }
      if (
        (path === '/sign-up/email' || path === '/sign-in/email') &&
        (!payload || typeof payload !== 'object' || !('user' in payload) || !payload.user)
      ) {
        return fail({
          code: 'INVALID_AUTH_RESPONSE',
          message: '认证接口未返回用户信息',
          context: { status: response.status, path },
        });
      }
      return ok(payload as T);
    } catch (cause) {
      return fail({
        code: 'NETWORK_ERROR',
        message: '无法连接认证服务器',
        context: { path },
        cause,
      });
    }
  }

  async signIn(request: CloudSignInRequest): Promise<Result<CloudAuthResponse>> {
    const result = await this.request<BetterAuthSignInResponse>('/sign-in/email', request);
    if (!result.ok) return result;
    if (result.data.token) {
      try {
        await this.options.onTokenReceived?.(result.data.token);
      } catch {
        return fail({ code: 'TOKEN_STORAGE_FAILED', message: '无法写入安全存储' });
      }
    }
    const session = result.data.token ? await this.getSession() : null;
    if (session && !session.ok) return session;
    return ok({
      account: account(result.data.user),
      session: session?.data.session ?? null,
      requiresEmailVerification: !result.data.token,
    });
  }

  async signUp(request: CloudSignUpRequest): Promise<Result<CloudAuthResponse>> {
    const result = await this.request<BetterAuthSignInResponse>('/sign-up/email', {
      ...request,
      name: request.name ?? request.email.split('@')[0],
      callbackURL: this.webCallbackUrl('/auth'),
    });
    if (!result.ok) return result;
    if (result.data.token) {
      try {
        await this.options.onTokenReceived?.(result.data.token);
      } catch {
        return fail({ code: 'TOKEN_STORAGE_FAILED', message: '无法写入安全存储' });
      }
    }
    const session = result.data.token ? await this.getSession() : null;
    if (session && !session.ok) return session;
    return ok({
      account: account(result.data.user),
      session: session?.data.session ?? null,
      requiresEmailVerification: !result.data.token,
    });
  }

  async signOut() {
    const result = await this.request<void>('/sign-out', {});
    if (result.ok) await this.options.onTokenReceived?.(null);
    return result;
  }

  async getSession(): Promise<Result<CloudSessionState>> {
    const result = await this.request<{ user: BetterAuthUser; session: BetterAuthSession } | null>(
      '/get-session',
    );
    if (!result.ok) return result;
    if (!result.data) return ok({ account: null, session: null });
    return ok({
      account: account(result.data.user),
      session: {
        id: result.data.session.id,
        expiresAt: new Date(result.data.session.expiresAt).toISOString(),
      },
    });
  }

  forgotPassword(email: string) {
    return this.request<void>('/request-password-reset', {
      email,
      redirectTo: this.webCallbackUrl('/auth?scene=reset'),
    });
  }
  resetPassword(input: { token: string; newPassword: string }) {
    return this.request<void>('/reset-password', input);
  }
  changePassword(input: {
    currentPassword: string;
    newPassword: string;
    verificationToken: string;
  }) {
    return this.request<void>('/account-security/change-password', input);
  }
  requestAccountVerification(purpose: AccountVerificationPurpose) {
    return this.request<AccountVerificationChallenge>('/account-security/request-verification', {
      purpose,
    });
  }
  verifyAccountVerification(input: {
    purpose: AccountVerificationPurpose;
    challengeId: string;
    code: string;
  }) {
    return this.request<{ verificationToken: string }>(
      '/account-security/verify-email-code',
      input,
    );
  }
  verifyAccountPassword(password: string) {
    return this.request<void>('/account-security/verify-password', { password });
  }
  requestEmailChange(input: { password: string; newEmail: string; verificationToken: string }) {
    return this.request<void>('/account-security/change-email', input);
  }
  listAccountSessions() {
    return this.request<AccountSecuritySession[]>('/account-security/sessions');
  }
  revokeAccountSession(sessionId: string) {
    return this.request<void>('/account-security/revoke-session', { sessionId });
  }
  deleteAccountPermanently(input: { password: string; confirmation: 'DELETE' }) {
    return this.request<void>('/account-security/delete-account', input);
  }
  beginGithubSignIn(callbackURL = '/') {
    return this.request<{ url: string }>('/sign-in/social', { provider: 'github', callbackURL });
  }
  getDeviceAuthorization(userCode: string) {
    return this.request<{ user_code: string; status: 'pending' | 'approved' | 'denied' }>(
      `/device?user_code=${encodeURIComponent(userCode)}`,
    ).then((result) =>
      result.ok ? ok({ userCode: result.data.user_code, status: result.data.status }) : result,
    );
  }
  approveDeviceAuthorization(userCode: string) {
    return this.request<{ success: boolean }>('/device/approve', { userCode }).then((result) =>
      result.ok ? ok(undefined) : result,
    );
  }
  denyDeviceAuthorization(userCode: string) {
    return this.request<{ success: boolean }>('/device/deny', { userCode }).then((result) =>
      result.ok ? ok(undefined) : result,
    );
  }

  private webCallbackUrl(path: string): string {
    if (this.options.credentials === 'omit')
      return new URL(path, this.resolvedBaseUrl()).toString();
    return typeof window === 'undefined' ? path : new URL(path, window.location.origin).toString();
  }

  private requiresActingIdentity(path: string): boolean {
    return path === '/sign-out' || path.startsWith('/account-security/');
  }
}

class CloudAuthIpcClient implements CloudAuthDesktopClientPort, CloudAccountSecurityPort {
  constructor(private readonly ipc: IResultIpcClient) {}
  signOut() {
    return this.ipc.invoke<void>(CloudAuthChannels.SIGN_OUT);
  }
  getSession() {
    return this.ipc.invoke<CloudSessionState>(CloudAuthChannels.SESSION);
  }
  requestAccountVerification(purpose: AccountVerificationPurpose) {
    return this.ipc.invoke<AccountVerificationChallenge>(CloudAuthChannels.ACCOUNT_SECURITY, {
      action: 'request-verification',
      purpose,
    });
  }
  verifyAccountVerification(input: {
    purpose: AccountVerificationPurpose;
    challengeId: string;
    code: string;
  }) {
    return this.ipc.invoke<{ verificationToken: string }>(CloudAuthChannels.ACCOUNT_SECURITY, {
      action: 'verify-email-code',
      ...input,
    });
  }
  changePassword(input: {
    currentPassword: string;
    newPassword: string;
    verificationToken: string;
  }) {
    return this.ipc.invoke<void>(CloudAuthChannels.ACCOUNT_SECURITY, {
      action: 'change-password',
      ...input,
    });
  }
  verifyAccountPassword(password: string) {
    return this.ipc.invoke<void>(CloudAuthChannels.ACCOUNT_SECURITY, {
      action: 'verify-password',
      password,
    });
  }
  requestEmailChange(input: { password: string; newEmail: string; verificationToken: string }) {
    return this.ipc.invoke<void>(CloudAuthChannels.ACCOUNT_SECURITY, {
      action: 'change-email',
      ...input,
    });
  }
  listAccountSessions() {
    return this.ipc.invoke<AccountSecuritySession[]>(CloudAuthChannels.ACCOUNT_SECURITY, {
      action: 'sessions',
    });
  }
  revokeAccountSession(sessionId: string) {
    return this.ipc.invoke<void>(CloudAuthChannels.ACCOUNT_SECURITY, {
      action: 'revoke-session',
      sessionId,
    });
  }
  deleteAccountPermanently(input: { password: string; confirmation: 'DELETE' }) {
    return this.ipc.invoke<void>(CloudAuthChannels.ACCOUNT_SECURITY, {
      action: 'delete-account',
      ...input,
    });
  }
  beginCloudConnection(
    request: import('@memoflow/cloud-auth-contracts').DesktopCloudConnectionRequest,
  ) {
    return this.ipc.invoke<DesktopCloudConnectionAttempt>(
      CloudAuthChannels.CLOUD_CONNECTION_BEGIN,
      request,
    );
  }
  getCurrentCloudConnection() {
    return this.ipc.invoke<DesktopCloudConnectionAttempt | null>(
      CloudAuthChannels.CLOUD_CONNECTION_CURRENT,
    );
  }
  getCloudConnectionStatus(attemptId: string) {
    return this.ipc.invoke<DesktopCloudConnectionAttempt>(
      CloudAuthChannels.CLOUD_CONNECTION_STATUS,
      { attemptId },
    );
  }
  cancelCloudConnection(attemptId: string) {
    return this.ipc.invoke<void>(CloudAuthChannels.CLOUD_CONNECTION_CANCEL, { attemptId });
  }
}

export function createCloudAuthHttpClient(
  options: CloudAuthHttpClientOptions = {},
): CloudAuthWebClientPort & CloudAccountSecurityPort {
  const configured =
    options.baseUrl ?? (typeof window !== 'undefined' ? window.location.origin : '');
  return new CloudAuthHttpClient(normalizeBaseUrl(configured), options);
}

export function createCloudAuthIpcClient(
  ipcClient: IResultIpcClient,
): CloudAuthDesktopClientPort & CloudAccountSecurityPort {
  return new CloudAuthIpcClient(ipcClient);
}
