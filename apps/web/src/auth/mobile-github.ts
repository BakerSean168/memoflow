import type { WebRuntime } from '../platform/mobile/runtime';
import type { GithubPopupSignInResult } from './github-popup-sign-in';

function failed(message: string): GithubPopupSignInResult {
  return { kind: 'failed', error: { code: 'MOBILE_GITHUB_FAILED', message } };
}

// RFC 8628 keeps the device secret in this WebView. The browser receives only
// the public user code and the return intent carries no authentication data.
export async function startMobileGithub(
  runtime: WebRuntime,
  signal: AbortSignal,
  showCode: (value: string) => void,
  openBrowser = (url: string) => window.location.assign(url),
): Promise<GithubPopupSignInResult> {
  const origin = runtime.authBaseUrl;
  const post = async (path: string, body: Record<string, string>) => {
    const response = await fetch(origin + '/api/auth/device/' + path, {
      method: 'POST',
      credentials: 'omit',
      redirect: 'error',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: 'memoflow-mobile', ...body }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    });
    const data = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    return { response, data };
  };
  try {
    const { response, data } = await post('code', {});
    if (
      !response.ok ||
      !data ||
      typeof data.device_code !== 'string' ||
      typeof data.user_code !== 'string' ||
      typeof data.verification_uri_complete !== 'string' ||
      typeof data.expires_in !== 'number' ||
      typeof data.interval !== 'number'
    ) {
      return failed(
        `${origin}/api/auth/device/code 返回 HTTP ${response.status}，请确认服务器已升级并允许 memoflow-mobile。`,
      );
    }
    const url = new URL(data.verification_uri_complete);
    if (
      url.protocol !== 'https:' ||
      url.pathname !== '/auth/device' ||
      url.searchParams.get('user_code') !== data.user_code ||
      url.hostname === 'localhost'
    ) {
      return failed('授权页面地址无效，请检查服务器 MEMOFLOW_WEB_URL 的公网 HTTPS 地址。');
    }
    url.searchParams.set('client', 'mobile');
    const expires = Date.now() + Math.min(600, data.expires_in) * 1000;
    let interval = Math.max(5, data.interval) * 1000;
    showCode(data.user_code);
    // Bundled Capacitor has no allowNavigation hosts. Its Android Bridge.launchIntent
    // dispatches external HTTPS navigation to the system ACTION_VIEW handler.
    openBrowser(url.href);
    while (Date.now() < expires) {
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', finish);
          resolve();
        };
        const timer = setTimeout(finish, interval);
        signal.addEventListener('abort', finish, { once: true });
      });
      if (signal.aborted || runtime.authBaseUrl !== origin) return { kind: 'cancelled' };
      if (Date.now() >= expires) break;
      const result = await post('token', {
        device_code: data.device_code,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      });
      if (signal.aborted || runtime.authBaseUrl !== origin) return { kind: 'cancelled' };
      if (
        result.response.ok &&
        typeof result.data?.access_token === 'string' &&
        result.data.access_token
      ) {
        try {
          await runtime.persistToken(result.data.access_token);
        } catch {
          return failed('授权成功，但无法写入系统安全存储。请检查 SecureStoragePlugin 后重试。');
        }
        return { kind: 'authenticated' };
      }
      switch (result.data?.error) {
        case 'authorization_pending':
          continue;
        case 'slow_down':
          interval += 5000;
          continue;
        case 'access_denied':
          return failed('本次手机登录已被拒绝，请重新发起授权。');
        case 'expired_token':
          return failed('授权码已过期，请重新发起 GitHub 登录。');
        default:
          return failed(
            `${origin}/api/auth/device/token 授权失败（HTTP ${result.response.status}），请重新登录。`,
          );
      }
    }
    return failed('授权码已过期，请重新发起 GitHub 登录。');
  } catch {
    return signal.aborted
      ? { kind: 'cancelled' }
      : failed(`无法完成 ${origin} 的设备授权，请检查网络、浏览器和服务器地址后重试。`);
  }
}
