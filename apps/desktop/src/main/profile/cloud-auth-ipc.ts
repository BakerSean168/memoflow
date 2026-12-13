import type { GithubSignInCoordinator } from './github-sign-in-coordinator';
import { ipcMain } from 'electron';
import { z } from 'zod';
import {
  AccountSecurityRequestSchema,
  DesktopCloudConnectionRequestSchema,
  DesktopCloudAttemptRequestSchema,
  DesktopCloudCredentialSignInSchema,
  DesktopCloudGithubSignInSchema,
  DesktopCloudRegistrationSchema,
  type CloudSessionState,
} from '@memoflow/cloud-auth-contracts';
import { CloudAuthChannels } from '@memoflow/desktop-contracts';
import { fail, ok, ResultErrorException } from '@memoflow/transport-contracts/result';
import { getApiBaseUrl } from '../utils/api-config';
import type { DesktopProfileRuntimeManager } from './desktop-profile-runtime-manager';
import type { DeviceAuthCoordinator } from './device-auth-coordinator';
import type { ProfileRegistry } from './profile-registry';
import type { DesktopCloudConnectionManager } from './desktop-cloud-connection-manager';
import type { CloudSessionStore } from './cloud-session-store';
import type { DesktopCloudSignInService } from './desktop-cloud-sign-in-service';
import { suppressProfileAutoEnterForLaunch } from './profile-auto-enter-suppression';
import type { WindowManager } from '../lifecycle/window-manager';

function authOrigin(): string {
  return new URL(getApiBaseUrl()).origin;
}

/** Window ownership checks and the main-process commit for identity-window login. */
type AuthWindowManager = Pick<
  WindowManager,
  | 'isProfileAccessWindow'
  | 'isActiveProfileWindow'
  | 'isMainWindowForProfile'
  | 'transitionToMainWindow'
>;

/**
 * Abort a login attempt as soon as its renderer disappears.
 *
 * The identity window owns the attempt: credentials, Profile activation and the
 * window transition must not outlive it.
 */
function bindSenderLifetime(sender: Electron.WebContents): {
  signal: AbortSignal;
  dispose: () => void;
} {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (sender.isDestroyed()) controller.abort();
  else sender.once('destroyed', abort);
  return {
    signal: controller.signal,
    dispose: () => sender.removeListener('destroyed', abort),
  };
}

/**
 * Commit the already-activated Profile to its main window from the main process.
 * The renderer never gets to ask for this after its own window is gone.
 */
async function commitOpenedProfile(
  windowManager: AuthWindowManager,
  runtime: DesktopProfileRuntimeManager,
  sender: Electron.WebContents,
  profileId: string,
): Promise<boolean> {
  // A second status poll may arrive while the first transition is still opening
  // the same window; that is already the committed outcome, not a reason to
  // roll the Profile back.
  if (windowManager.isMainWindowForProfile(profileId)) return true;
  if (sender.isDestroyed() || !windowManager.isProfileAccessWindow(sender)) return false;
  const resolver = runtime.getActiveProfileResolver();
  if (runtime.getActiveProfileId() !== profileId || !resolver) return false;
  return windowManager.transitionToMainWindow(profileId, resolver.mainWindowStatePath);
}

/** A login that lost its owner must not leave its Profile active in the background. */
async function discardOpenedProfile(
  runtime: DesktopProfileRuntimeManager,
  profileId: string,
): Promise<void> {
  if (runtime.getActiveProfileId() !== profileId) return;
  await runtime.deactivateProfile().catch(() => undefined);
}

/** Sign-out may be retried after the user explicitly accepts losing unsynced edits. */
const SignOutAccountRequestSchema = z
  .object({ confirmPendingUploads: z.boolean().optional() })
  .strict();

/**
 * Read the cloud failure fields without assuming a JSON body exists.
 *
 * The account-security endpoints are proxied through a deployment that can
 * answer with an empty or non-JSON body. Parsing must never surface the
 * parser's own message (e.g. "Unexpected end of JSON input") to the renderer.
 */
function failureField(payload: unknown, key: 'code' | 'message'): string | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const value = (payload as Record<string, unknown>)[key];
  return typeof value === 'string' && value.trim() ? value : undefined;
}

async function readPayload(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text.trim()) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

export function registerCloudAuthIpc(
  _registry: ProfileRegistry,
  runtime: DesktopProfileRuntimeManager,
  sessions: CloudSessionStore,
  cloudChecks: Pick<DesktopCloudConnectionManager, 'clearSession'>,
  cloudConnection: DeviceAuthCoordinator | undefined,
  signIn: DesktopCloudSignInService | undefined,
  githubSignIn: GithubSignInCoordinator | undefined,
  windowManager: AuthWindowManager,
): void {
  ipcMain.handle(CloudAuthChannels.ACCOUNT_SECURITY, async (event, input: unknown) => {
    const parsed = AccountSecurityRequestSchema.safeParse(input);
    if (!parsed.success) return fail({ code: 'INVALID_REQUEST', message: '账户安全请求无效' });
    const origin = runtime.getActiveProfileDescriptorSync()?.profileId;
    if (origin && !windowManager.isActiveProfileWindow(event.sender))
      return fail({
        code: 'PROFILE_CHANGED',
        message: 'Profile 已切换，请在当前 Profile 重试',
      });
    const request = parsed.data;
    async function send(profileId: string) {
      const stored = await sessions.load(profileId);
      if (!stored) throw new ResultErrorException('请重新登录云账户', 'UNAUTHORIZED');
      const { action, ...body } = request;
      const path = `/account-security/${action}`;
      const response = await fetch(`${authOrigin()}/api/auth${path}`, {
        method: action === 'sessions' ? 'GET' : 'POST',
        headers: {
          'content-type': 'application/json',
          origin: authOrigin(),
          authorization: `Bearer ${stored.token}`,
        },
        body: action === 'sessions' ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
      const payload = await readPayload(response);
      if (!response.ok)
        throw new ResultErrorException(
          failureField(payload, 'message') ?? '账户安全操作失败',
          failureField(payload, 'code') ?? 'ACCOUNT_SECURITY_FAILED',
        );
      if (payload === null)
        throw new ResultErrorException('服务返回异常，请稍后重试', 'ACCOUNT_SECURITY_FAILED');
      return payload;
    }
    try {
      if (request.action === 'delete-account') {
        // Permanent cloud-account deletion has its own verified confirmation;
        // the local Profile must follow the remote deletion without a second
        // unsynced-queue gate that would leave the account half-removed.
        await runtime.signOutActiveProfile(
          async (profile) => {
            if (profile.profileId !== origin || profile.profileKind !== 'registered')
              throw new ResultErrorException('云账户已切换', 'PROFILE_CHANGED');
            await send(profile.profileId);
            cloudConnection?.cancelForProfile(profile.profileId);
            await cloudChecks.clearSession(profile.profileId);
          },
          {
            confirmPendingUploads: true,
            ...(origin ? { expectedProfileId: origin } : {}),
          },
        );
        return ok(null);
      }
      return await runtime.runExclusive(async () => {
        const profile = runtime.getActiveProfileDescriptorSync();
        if (!profile || profile.profileId !== origin || profile.profileKind !== 'registered')
          return fail({
            code: 'PROFILE_CHANGED',
            message: '请在当前云账户重试',
          });
        return ok(await send(profile.profileId));
      });
    } catch (error) {
      return fail({
        code: error instanceof ResultErrorException ? error.code : 'ACCOUNT_SECURITY_FAILED',
        message: error instanceof Error ? error.message : '账户安全操作失败',
      });
    }
  });

  ipcMain.handle(CloudAuthChannels.SESSION, async () => {
    const origin = runtime.getActiveProfileDescriptorSync()?.profileId;
    return runtime.runExclusive(async () => {
      const profile = runtime.getActiveProfileDescriptorSync();
      if (profile?.profileId !== origin)
        return ok<CloudSessionState>({ account: null, session: null });
      if (!profile) return ok<CloudSessionState>({ account: null, session: null });
      const stored = await sessions.load(profile.profileId);
      if (!stored || stored.account.id !== profile.cloudBinding?.cloudAccountId)
        return ok<CloudSessionState>({ account: null, session: null });
      const session =
        Date.parse(stored.expiresAt) > Date.now()
          ? { id: stored.sessionId, expiresAt: stored.expiresAt }
          : null;
      return ok<CloudSessionState>({ account: stored.account, session });
    });
  });

  /**
   * Invalidate the cloud side of one Profile and drop the local session file.
   *
   * The bearer call is deliberately fire-and-forget with a 10s ceiling: a
   * network failure must never block the local sign-out that follows.
   */
  const disconnectCloudSession = async (profileId: string): Promise<void> => {
    cloudConnection?.clearForProfile(profileId);
    const stored = await cloudChecks.clearSession(profileId);
    if (!stored) return;
    void fetch(`${authOrigin()}/api/auth/sign-out`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: authOrigin(),
        authorization: `Bearer ${stored.token}`,
      },
      body: '{}',
      signal: AbortSignal.timeout(10_000),
    }).catch(() => undefined);
  };

  ipcMain.handle(CloudAuthChannels.SIGN_OUT, async () => {
    const origin = runtime.getActiveProfileDescriptorSync()?.profileId;
    return runtime.runExclusive(async () => {
      const profile = runtime.getActiveProfileDescriptorSync();
      if (profile?.profileId !== origin)
        return fail({
          code: 'PROFILE_CHANGED',
          message: 'Profile 已切换，请在当前 Profile 重试',
        });
      if (profile) await disconnectCloudSession(profile.profileId);
      return ok(undefined);
    });
  });

  ipcMain.handle(CloudAuthChannels.SIGN_OUT_ACCOUNT, async (event, input: unknown) => {
    const parsed = SignOutAccountRequestSchema.safeParse(input ?? {});
    if (!parsed.success) return fail({ code: 'INVALID_REQUEST', message: '退出账号请求无效' });
    const origin = runtime.getActiveProfileDescriptorSync()?.profileId;
    // A renderer that no longer owns the active runtime (for example a stale
    // window left over from a cancelled login) must never remove another account.
    if (origin && !windowManager.isActiveProfileWindow(event.sender))
      return fail({
        code: 'PROFILE_CHANGED',
        message: 'Profile 已切换，请在当前 Profile 重试',
      });
    try {
      await runtime.signOutActiveProfile(
        async (descriptor) => {
          if (origin && descriptor.profileId !== origin)
            throw new ResultErrorException(
              'Profile 已切换，请在当前 Profile 重试',
              'PROFILE_CHANGED',
            );
          // A pending device-code attempt belongs to the account being removed.
          cloudConnection?.cancelForProfile(descriptor.profileId);
          if (descriptor.profileKind === 'registered')
            await disconnectCloudSession(descriptor.profileId);
        },
        {
          confirmPendingUploads: parsed.data.confirmPendingUploads,
          ...(origin ? { expectedProfileId: origin } : {}),
        },
      );
      // Issue #926: signing out returns to the identity gate, and this launch
      // must not answer that return by entering an account again. The marker is
      // memory only, so the next launch still honours the stored preference.
      suppressProfileAutoEnterForLaunch();
      return ok(null);
    } catch (error) {
      const code = error instanceof ResultErrorException ? error.code : 'SIGN_OUT_FAILED';
      // A blocked sign-out leaves the Profile active and the user in place;
      // suppressing auto-enter for that cancel would be a false side effect.
      if (code !== 'PROFILE_SYNC_PENDING' && code !== 'PROFILE_SYNC_CHECK_FAILED')
        suppressProfileAutoEnterForLaunch();
      return fail({
        code,
        message: error instanceof Error ? error.message : '退出账号失败',
        ...(error instanceof ResultErrorException && error.context
          ? { context: error.context }
          : {}),
      });
    }
  });

  ipcMain.handle(CloudAuthChannels.SIGN_IN, async (event, input: unknown) => {
    const parsed = DesktopCloudCredentialSignInSchema.safeParse(input);
    if (!parsed.success) return fail({ code: 'INVALID_REQUEST', message: '登录信息无效' });
    if (!windowManager.isProfileAccessWindow(event.sender))
      return fail({ code: 'UNAVAILABLE', message: '登录窗口不可用' });
    if (!signIn) return fail({ code: 'CLOUD_AUTH_UNAVAILABLE', message: '云端登录尚未初始化' });
    const lifetime = bindSenderLifetime(event.sender);
    try {
      const result = await signIn.signIn(
        parsed.data,
        lifetime.signal,
        runtime.getProfileGeneration(),
      );
      if (!result.ok) return result;
      if (lifetime.signal.aborted || event.sender.isDestroyed()) {
        await discardOpenedProfile(runtime, result.data.profileId);
        return fail({ code: 'SIGN_IN_CANCELLED', message: '登录已取消' });
      }
      if (
        !(await commitOpenedProfile(windowManager, runtime, event.sender, result.data.profileId))
      ) {
        await discardOpenedProfile(runtime, result.data.profileId);
        return fail({ code: 'SIGN_IN_CANCELLED', message: '登录已取消' });
      }
      return result;
    } finally {
      lifetime.dispose();
    }
  });

  ipcMain.handle(CloudAuthChannels.SIGN_UP, async (event, input: unknown) => {
    const parsed = DesktopCloudRegistrationSchema.safeParse(input);
    if (!parsed.success) return fail({ code: 'INVALID_REQUEST', message: '注册信息无效' });
    if (!windowManager.isProfileAccessWindow(event.sender))
      return fail({ code: 'UNAVAILABLE', message: '登录窗口不可用' });
    if (!signIn) return fail({ code: 'CLOUD_AUTH_UNAVAILABLE', message: '云端登录尚未初始化' });
    const lifetime = bindSenderLifetime(event.sender);
    try {
      const result = await signIn.signUp(
        parsed.data,
        lifetime.signal,
        runtime.getProfileGeneration(),
      );
      if (!result.ok) return result;
      if (lifetime.signal.aborted || event.sender.isDestroyed()) {
        await discardOpenedProfile(runtime, result.data.profileId);
        return fail({ code: 'SIGN_IN_CANCELLED', message: '登录已取消' });
      }
      if (
        !(await commitOpenedProfile(windowManager, runtime, event.sender, result.data.profileId))
      ) {
        await discardOpenedProfile(runtime, result.data.profileId);
        return fail({ code: 'SIGN_IN_CANCELLED', message: '登录已取消' });
      }
      return result;
    } finally {
      lifetime.dispose();
    }
  });

  ipcMain.handle(CloudAuthChannels.FORGOT_PASSWORD, async () =>
    signIn
      ? signIn.openPasswordRecovery()
      : fail({ code: 'CLOUD_AUTH_UNAVAILABLE', message: '云端登录尚未初始化' }),
  );

  let detachGithubOwner: (() => void) | null = null;
  ipcMain.handle(CloudAuthChannels.GITHUB_SIGN_IN_BEGIN, async (event, input: unknown) => {
    const parsed = DesktopCloudGithubSignInSchema.safeParse(input);
    if (!parsed.success) return fail({ code: 'INVALID_REQUEST', message: '登录信息无效' });
    if (!githubSignIn)
      return fail({
        code: 'CLOUD_CONNECTION_UNAVAILABLE',
        message: '云端登录尚未初始化',
      });
    const started = await githubSignIn.begin(parsed.data, runtime.getProfileGeneration());
    if (started.ok && event.sender) {
      detachGithubOwner?.();
      // The attempt is owned by its identity window. Losing that window aborts
      // the exchange/adoption even when the browser callback already arrived.
      const abandon = () => githubSignIn.dispose();
      detachGithubOwner = () => event.sender.removeListener('destroyed', abandon);
      if (event.sender.isDestroyed()) abandon();
      else event.sender.once('destroyed', abandon);
    }
    return started;
  });

  for (const channel of [
    CloudAuthChannels.GITHUB_SIGN_IN_STATUS,
    CloudAuthChannels.GITHUB_SIGN_IN_CANCEL,
    CloudAuthChannels.GITHUB_SIGN_IN_REOPEN,
    CloudAuthChannels.GITHUB_SIGN_IN_COPY_LINK,
  ]) {
    ipcMain.handle(channel, async (event, input: unknown) => {
      const parsed = DesktopCloudAttemptRequestSchema.safeParse(input);
      if (!parsed.success) return fail({ code: 'INVALID_REQUEST', message: '登录请求 ID 无效' });
      if (!githubSignIn)
        return fail({
          code: 'CLOUD_CONNECTION_UNAVAILABLE',
          message: '云端登录尚未初始化',
        });
      const id = parsed.data.attemptId;
      if (channel === CloudAuthChannels.GITHUB_SIGN_IN_STATUS) {
        const status = githubSignIn.getStatus(id);
        if (status.ok && status.data.status === 'connected' && status.data.result) {
          // The coordinator has already adopted and activated the Profile; the
          // main process commits the transition before the renderer sees success.
          if (
            !(await commitOpenedProfile(
              windowManager,
              runtime,
              event.sender,
              status.data.result.profileId,
            ))
          ) {
            await discardOpenedProfile(runtime, status.data.result.profileId);
            return fail({ code: 'SIGN_IN_CANCELLED', message: '登录已取消' });
          }
        }
        return status;
      }
      if (channel === CloudAuthChannels.GITHUB_SIGN_IN_CANCEL) return githubSignIn.cancel(id);
      if (channel === CloudAuthChannels.GITHUB_SIGN_IN_REOPEN) return githubSignIn.reopen(id);
      return githubSignIn.copyLink(id);
    });
  }

  ipcMain.handle(CloudAuthChannels.CLOUD_CONNECTION_BEGIN, async (_event, input: unknown) => {
    const parsed = DesktopCloudConnectionRequestSchema.safeParse(input);
    if (!parsed.success) return fail({ code: 'INVALID_REQUEST', message: '认证意图无效' });
    return cloudConnection
      ? cloudConnection.begin(parsed.data)
      : fail({
          code: 'CLOUD_CONNECTION_UNAVAILABLE',
          message: '云端连接尚未初始化',
        });
  });
  ipcMain.handle(CloudAuthChannels.CLOUD_CONNECTION_CURRENT, async () =>
    cloudConnection
      ? cloudConnection.getCurrent()
      : fail({
          code: 'CLOUD_CONNECTION_UNAVAILABLE',
          message: '云端连接尚未初始化',
        }),
  );
  for (const channel of [
    CloudAuthChannels.CLOUD_CONNECTION_STATUS,
    CloudAuthChannels.CLOUD_CONNECTION_CANCEL,
  ]) {
    ipcMain.handle(channel, async (_event, input: unknown) => {
      const parsed = DesktopCloudAttemptRequestSchema.safeParse(input);
      if (!parsed.success) return fail({ code: 'INVALID_REQUEST', message: '认证请求 ID 无效' });
      if (!cloudConnection)
        return fail({
          code: 'CLOUD_CONNECTION_UNAVAILABLE',
          message: '云端连接尚未初始化',
        });
      return channel === CloudAuthChannels.CLOUD_CONNECTION_STATUS
        ? cloudConnection.getStatus(parsed.data.attemptId)
        : cloudConnection.cancel(parsed.data.attemptId);
    });
  }
}
