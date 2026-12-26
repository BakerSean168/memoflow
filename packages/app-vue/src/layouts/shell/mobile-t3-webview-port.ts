/**
 * Shell-facing port contract for the independent Android T3 Code WebView
 * container and browser-session lifecycle (#1690 C-a-3c-3).
 *
 * Pure contract module: no Vue runtime, no Capacitor imports, and no shared DI
 * registration yet (wiring into DI and the mobile AI guide page is reserved for
 * C-a-3c-4).
 *
 * Aligned with upstream T3 Code's native remote-access model:
 * - pairing uses the upstream `/pair#token=<credential>` browser flow directly
 *   against the built-in full T3 Server;
 * - no custom permission narrowing, plaintext transport restriction, or
 *   scan-free recovery after revocation is added here;
 * - lifecycle states distinguish all six states required by C-a-3c-4:
 *   `unpaired` / `pairing` / `connected` / `expired` / `revoked` /
 *   `pending-revoke`.
 */
import type { PairingScope } from '../../di/keys';

/** Six explicit lifecycle states consumed by the mobile AI page (C-a-3c-4). */
export type MobileT3WebViewConnectionState =
  | 'unpaired'
  | 'pairing'
  | 'connected'
  | 'expired'
  | 'revoked'
  | 'pending-revoke';

/** Concrete, secret-free error reasons explaining why a transition stopped. */
export type MobileT3WebViewLifecycleErrorReason =
  | 'invite-expired'
  | 'session-expired'
  | 'invite-invalid'
  | 'invite-already-consumed'
  | 'pairing-cancelled'
  | 'identity-switched'
  | 'origin-mismatch'
  | 'network-unreachable'
  | 'native-unavailable'
  | 'storage-error'
  | 'profile-clear-failed'
  | 'session-revoked'
  | 'revoke-pending'
  | 'webview-load-failed'
  | 'legacy-oauth-session'
  | 'pairing-rejected';

/** Fixed secret-free messages keyed by lifecycle error reason. */
export const MOBILE_T3_WEBVIEW_ERROR_MESSAGES: Readonly<
  Record<MobileT3WebViewLifecycleErrorReason, string>
> = Object.freeze({
  'invite-expired': '配对二维码已过期，请在桌面端重新生成后扫码配对。',
  'session-expired': '浏览器会话已过期，无法自动恢复，请重新扫码配对。',
  'invite-invalid': '配对信息无效或地址不合法，请检查后重新扫码。',
  'invite-already-consumed':
    '一次性配对凭证可能已被使用或配对未完成，无法重试旧凭证，请重新扫码配对。',
  'pairing-cancelled': '已取消本次配对。',
  'identity-switched': '账号已切换，已取消上一个账号的配对或连接操作。',
  'origin-mismatch': '目标页面与已配对的桌面端地址不一致，已拒绝打开。',
  'network-unreachable': '暂时无法连接到桌面端 T3 服务，请确认设备处于同一网络后重试。',
  'native-unavailable': '当前环境不支持独立 T3 WebView 容器。',
  'storage-error': '无法读写本机配对状态存储，请稍后重试。',
  'profile-clear-failed': '清除本机独立 WebView 会话数据失败，已阻止继续恢复，请重试撤销。',
  'session-revoked': '此连接已被撤销，无法自动恢复，请重新扫码配对。',
  'revoke-pending': '已清除本机连接，桌面端会话将在重新连接后撤销；重新使用需重新扫码。',
  'webview-load-failed': '加载桌面端 T3 页面失败，请确认服务可达后重试或重新扫码。',
  'legacy-oauth-session':
    '检测到旧版 OAuth 配对会话，它与新的浏览器直连会话相互独立，请重新扫码完成原生浏览器配对。',
  'pairing-rejected': '桌面端拒绝了本次浏览器配对请求，请重新扫码配对。',
});

export interface MobileT3WebViewBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface MobileT3WebViewKeyboardState {
  readonly visible: boolean;
  readonly height: number;
  readonly heightPx: number;
}

export interface MobileT3WebViewLifecycleError {
  readonly reason: MobileT3WebViewLifecycleErrorReason;
  readonly message: string;
  readonly retryable: boolean;
  readonly requiresRescan: boolean;
  readonly errorCode?: number;
}

/**
 * Secret-free projection of a browser session binding. Never contains a raw
 * one-time pairing credential, OAuth access token, cookie, or URL fragment.
 */
export interface MobileT3WebViewSessionBindingSummary {
  readonly mode: 'browser-session';
  readonly baseUrl: string;
  readonly environmentId: string;
  readonly identityId: string;
  readonly profileId: string;
  readonly grantId: string;
  readonly profileName: string;
  readonly label?: string;
  readonly sessionId?: string;
  readonly authPolicy?: string;
  readonly pairedAt?: string;
  readonly expiresAt?: string;
  readonly lastConnectedAt?: string;
  readonly canRecover: boolean;
}

export interface MobileT3WebViewLifecycleSnapshot {
  readonly state: MobileT3WebViewConnectionState;
  readonly session: MobileT3WebViewSessionBindingSummary | null;
  readonly visible: boolean;
  readonly canGoBack: boolean;
  readonly keyboard: MobileT3WebViewKeyboardState;
  readonly requiresRescan: boolean;
  readonly error: MobileT3WebViewLifecycleError | null;
}

export interface MobileT3WebViewPairInvite {
  readonly baseUrl: string;
  readonly environmentId: string;
  readonly identityId: string;
  readonly profileId: string;
  readonly grantId: string;
  readonly credential: string;
  readonly label?: string;
  readonly expiresAt: string;
}

export interface MobileT3WebViewPairInput {
  readonly scope: PairingScope;
  readonly invite: MobileT3WebViewPairInvite;
  readonly bounds?: MobileT3WebViewBounds;
  readonly visible?: boolean;
  readonly signal?: AbortSignal;
  /** Optional external generation check (e.g. from `MobilePairingHandshake`). */
  readonly isExternalCurrent?: () => boolean;
}

export interface MobileT3WebViewOpenOptions {
  readonly bounds?: MobileT3WebViewBounds;
  readonly visible?: boolean;
}

export interface MobileT3WebViewGoBackResult {
  readonly handled: boolean;
  readonly canGoBack: boolean;
}

export interface MobileT3WebViewClearProfileResult {
  readonly cleared: boolean;
  readonly profileName: string;
  readonly isolated: boolean;
  readonly supported: boolean;
}

export interface MobileT3WebViewRevokeOutcome {
  readonly remote: 'revoked' | 'pending' | 'not-needed';
  readonly snapshot: MobileT3WebViewLifecycleSnapshot;
}

export type MobileT3WebViewFlushPendingOutcome = 'cleared' | 'pending' | 'none';

/** Typed T3 thread destination derived from a validated approval target (#1690 C-a-3c-5). */
export interface MobileT3ThreadNavigationTarget {
  readonly environmentId: string;
  readonly threadId: string;
  readonly requestId?: string;
  readonly grantId?: string;
}

export type MobileT3NavigateThreadFailureReason =
  | 'invalid-target'
  | 'unpaired'
  | 'session-unrecoverable'
  | 'binding-mismatch'
  | 'origin-mismatch'
  | 'native-unavailable'
  | 'network-unreachable'
  | 'webview-load-failed'
  | 'cancelled'
  | 'identity-switched';

export type MobileT3NavigateThreadResult =
  | {
      readonly ok: true;
      readonly url: string;
      readonly reused: boolean;
      readonly canGoBack: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: MobileT3NavigateThreadFailureReason;
      readonly retryable: boolean;
      readonly requiresRescan: boolean;
      readonly message: string;
    };

/**
 * Port implemented by `apps/web/src/platform/mobile/t3/webview-session-controller.ts`
 * and consumed by the mobile AI page in C-a-3c-4.
 */
export interface MobileT3WebViewPort {
  getSnapshot(): MobileT3WebViewLifecycleSnapshot;
  subscribe(listener: (snapshot: MobileT3WebViewLifecycleSnapshot) => void): () => void;
  hydrate(scope: PairingScope | null): Promise<MobileT3WebViewLifecycleSnapshot>;
  pair(input: MobileT3WebViewPairInput): Promise<MobileT3WebViewLifecycleSnapshot>;
  connect(
    scope: PairingScope,
    options?: MobileT3WebViewOpenOptions,
  ): Promise<MobileT3WebViewLifecycleSnapshot>;
  reconnect(
    scope: PairingScope,
    options?: MobileT3WebViewOpenOptions,
  ): Promise<MobileT3WebViewLifecycleSnapshot>;
  retry(
    scope: PairingScope,
    options?: MobileT3WebViewOpenOptions,
  ): Promise<MobileT3WebViewLifecycleSnapshot>;
  disconnect(): Promise<MobileT3WebViewLifecycleSnapshot>;
  revoke(scope: PairingScope): Promise<MobileT3WebViewRevokeOutcome>;
  flushPendingRevoke(scope: PairingScope): Promise<MobileT3WebViewFlushPendingOutcome>;
  handleIdentitySwitch(nextScope: PairingScope | null): Promise<MobileT3WebViewLifecycleSnapshot>;
  show(): Promise<void>;
  hide(): Promise<void>;
  updateBounds(bounds: MobileT3WebViewBounds): Promise<void>;
  goBack(): Promise<MobileT3WebViewGoBackResult>;
  clearProfile(profileId?: string): Promise<MobileT3WebViewClearProfileResult>;
  /**
   * Optional instance-liveness query distinguishing "opened but hidden" from
   * "recoverable persisted binding whose native WebView is not open yet".
   */
  hasOpenInstance?(): boolean;
  /**
   * Navigate the active isolated T3 WebView instance to the upstream thread
   * route `/{environmentId}/{threadId}` under the current paired binding
   * (#1690 C-a-3c-5). Reuses the live container when origin & profile match.
   */
  navigateToThread?(
    scope: PairingScope,
    target: MobileT3ThreadNavigationTarget,
    options?: MobileT3WebViewOpenOptions,
  ): Promise<MobileT3NavigateThreadResult>;
  /** Notify the runtime whether the host workspace container is mounted and measurable. */
  markContainerReady?(ready: boolean): void;
  /** Register a callback that returns the current measured container bounds. */
  setContainerBoundsProvider?(provider: (() => MobileT3WebViewBounds | null) | null): void;
  /** Optional disposal hook invoked on app/host teardown. */
  dispose?(): void;
}
