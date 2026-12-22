/**
 * 手机 AI 引导页的桌面配对状态派生（#1690 B2-b 手机侧子片）。
 *
 * 只做纯函数投影，不碰 Vue 运行时、不发起网络握手：
 * - 本地安全存储里没有配对凭据 → `unpaired`：引导用户粘贴桌面端生成的配对码；
 * - 已有配对凭据 → `connecting`：等待下一子片的网络握手（不得显示 `ready`）；
 * - 清除本地凭据后回到 `unpaired`。
 *
 * 配对凭据本身（credential / 原始邀请码）不进入这个状态对象，只在安全存储中；
 * 页面展示所需的 `label` / `baseUrl` / `expiresAt` 也由页面直接读凭据记录。
 */
import { MOBILE_PAIRING_URI_PREFIX } from '@memoflow/desktop-contracts';
import type { PairingScope, PairingSecretRecord } from '../../di/keys';

export type MobileAiDesktopState =
  | 'unavailable'
  | 'unpaired'
  | 'connecting'
  | 'offline'
  | 'ready'
  | 'revoked'
  | 'account-mismatch';

export interface MobileAiDesktopInput {
  readonly hasSession: boolean;
  readonly desktopState: MobileAiDesktopState | null;
}

export type MobileAiGuideState = 'sign-in-required' | MobileAiDesktopState;

export function resolveMobileAiGuideState(input: MobileAiDesktopInput): MobileAiGuideState {
  if (!input.hasSession) return 'sign-in-required';
  return input.desktopState ?? 'unavailable';
}

/** 本地配对凭据记录中，引导页状态派生只需要「是否存在」。 */
export interface MobileAiPairingSnapshot {
  readonly paired: boolean;
}

/**
 * 有服务器会话后，由本地配对凭据派生的桌面状态：
 * - 没有凭据 → `unpaired`（显示配对码输入入口）；
 * - 有凭据 → `connecting`（等待下一子片握手，绝不显示 `ready`）。
 * 未登录时仍交给 resolveMobileAiGuideState 投影成 `sign-in-required`。
 */
export function resolveMobileAiDesktopStateFromPairing(
  pairing: MobileAiPairingSnapshot | null | undefined,
): MobileAiDesktopState {
  return pairing?.paired ? 'connecting' : 'unpaired';
}

/** 引导页的组合状态：登录门 + 本地配对凭据。 */
export function resolveMobileAiGuideStateFromPairing(input: {
  readonly hasSession: boolean;
  readonly pairing: MobileAiPairingSnapshot | null | undefined;
}): MobileAiGuideState {
  return resolveMobileAiGuideState({
    hasSession: input.hasSession,
    desktopState:
      input.hasSession === true ? resolveMobileAiDesktopStateFromPairing(input.pairing) : null,
  });
}

export type PairingInviteInputKind = 'empty' | 'code' | 'deep-link';

export const PAIRING_INVITE_PREFIX = 'MFPAIR1:';
export const PAIRING_DEEP_LINK_PREFIX = MOBILE_PAIRING_URI_PREFIX;
export const PAIRING_INVITE_VERSION = 1;

/**
 * 判断用户当前输入是空、`MFPAIR1:` 邀请码，还是 `memoflow://pair?code=...` 深链。
 * 只做形态提示，校验由 hosts 注入的解析器严格完成。
 */
export function detectPairingInviteInputKind(raw: string): PairingInviteInputKind {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return 'empty';
  if (trimmed.startsWith(PAIRING_DEEP_LINK_PREFIX)) return 'deep-link';
  return 'code';
}

/** 用户粘贴的文本是否像某个配对邀请（用于轻量禁用/启用解析按钮）。 */
export function looksLikePairingInviteInput(raw: string): boolean {
  const trimmed = raw.trim();
  return trimmed.startsWith(PAIRING_INVITE_PREFIX) || trimmed.startsWith(PAIRING_DEEP_LINK_PREFIX);
}

export type PairingInviteFailureView =
  | { readonly kind: 'format'; readonly field?: string }
  | { readonly kind: 'expired' }
  | { readonly kind: 'missing-fields'; readonly field?: string };

/** 已通过严格校验的邀请（不含凭证的展示/存储视图由宿主持有）。 */
export interface MobileAiPairingInviteRecord {
  readonly version: 1;
  readonly baseUrl: string;
  readonly environmentId: string;
  readonly identityId: string;
  readonly profileId: string;
  readonly grantId: string;
  readonly credential: string;
  readonly label?: string;
  readonly expiresAt: string;
}

export type PairingInviteParseOutcome =
  | { readonly ok: true; readonly invite: MobileAiPairingInviteRecord }
  | { readonly ok: false; readonly failure: PairingInviteFailureView };

/**
 * 宿主通过这个端口注入配对码解析/校验实现（B2-b 下由 web 平台的
 * pairing-invite.ts 实现，严格区分格式错误/已过期/字段缺失）。app-vue 不依赖
 * Capacitor，也不重复实现校验规则。
 */
export interface MobilePairingInviteParser {
  parse(raw: string, options?: { readonly now?: number }): PairingInviteParseOutcome;
}

/** 页面展示用的配对主机信息（脱敏投影，不含 credential/accessToken 等秘密）。 */
export interface MobileAiPairingView {
  readonly added: boolean;
  readonly kind: PairingSecretRecord['kind'] | 'legacy' | null;
  readonly label: string | null;
  readonly baseUrl: string | null;
  readonly expiresAt: string | null;
  readonly reason: 'expired' | 'rejected' | 'exchange-unknown' | null;
}

export interface MobileAiPairingRecordLike {
  readonly kind?: PairingSecretRecord['kind'];
  readonly label?: string;
  readonly baseUrl: string;
  readonly expiresAt?: string;
  readonly sessionExpiresAt?: string;
  readonly reason?: 'expired' | 'rejected' | 'exchange-unknown';
}

/** 把安全存储记录投影为页面可展示的脱敏信息；秘密字段永不出现在结果里。 */
export function presentMobileAiPairing(
  record: MobileAiPairingRecordLike | null | undefined,
): MobileAiPairingView {
  if (!record) {
    return {
      added: false,
      kind: null,
      label: null,
      baseUrl: null,
      expiresAt: null,
      reason: null,
    };
  }
  return {
    added: true,
    kind: record.kind ?? 'legacy',
    label: record.label ?? null,
    baseUrl: record.baseUrl,
    expiresAt: record.expiresAt ?? record.sessionExpiresAt ?? null,
    reason: record.reason ?? null,
  };
}

/**
 * 当前配对是否已到期（展示范围提示用）：到期后页面仍显示连接中但标注「已过期」，
 * 不自动伪造 ready，也不静默删除记录。
 *
 * 同时接受安全存储记录与页面投影视图，并按投影后的 kind 如实判定：
 * - `invite` / `session` / `legacy`：有到期时间才按时间判定；
 * - `invalid`：仅 `reason === 'expired'` 表示已过期，其余终态不冒充过期；
 * - `exchange-pending`：没有到期证据，不判定为过期；
 * - 空记录 / `kind === null` / `added === false`：未配对，不为过期。
 */
export function isPairingExpired(
  record: MobileAiPairingRecordLike | MobileAiPairingView | null | undefined,
  now = Date.now(),
): boolean {
  if (!record) return false;
  if ('added' in record && record.added === false) return false;
  switch (record.kind) {
    case null:
    case 'exchange-pending':
      return false;
    case 'invalid':
      return record.reason === 'expired';
    case 'legacy':
    case 'invite':
    case 'session':
    case undefined: {
      const rawExpiry =
        record.expiresAt ?? ('sessionExpiresAt' in record ? record.sessionExpiresAt : null);
      if (!rawExpiry) return false;
      const expiresAtMillis = Date.parse(rawExpiry);
      return Number.isFinite(expiresAtMillis) && expiresAtMillis <= now;
    }
  }
}

/**
 * 解析配对存储作用域：MemoFlow 服务器 origin + 已解析的账号身份。
 * 身份未解析（缺失或 `default` 占位）时返回 null，等待登录状态稳定，
 * 禁止以 `default` 身份发起真实握手。
 */
export function resolveMobilePairingScope(input: {
  readonly serverOrigin: string | null | undefined;
  readonly identityId: string | null | undefined;
}): PairingScope | null {
  const rawServer = typeof input.serverOrigin === 'string' ? input.serverOrigin.trim() : '';
  if (rawServer.length === 0) return null;
  let serverOrigin = rawServer.replace(/\/+$/u, '');
  try {
    serverOrigin = new URL(rawServer).origin;
  } catch {
    // Keep the trimmed fallback.
  }
  const identityId = typeof input.identityId === 'string' ? input.identityId.trim() : '';
  if (identityId.length === 0 || identityId === 'default') return null;
  return { serverOrigin, identityId };
}

/** 从已校验邀请构建 v2 invite 记录（仅交给存储端口，不进入页面状态）。 */
export function createPairingInviteSecretRecord(
  invite: MobileAiPairingInviteRecord,
): PairingSecretRecord {
  let baseUrl = invite.baseUrl.trim().replace(/\/+$/u, '');
  try {
    baseUrl = new URL(invite.baseUrl).origin;
  } catch {
    // Keep the trimmed fallback.
  }
  return {
    version: 2,
    kind: 'invite',
    baseUrl,
    environmentId: invite.environmentId,
    identityId: invite.identityId,
    profileId: invite.profileId,
    grantId: invite.grantId,
    ...(invite.label !== undefined ? { label: invite.label } : {}),
    credential: invite.credential,
    expiresAt: invite.expiresAt,
  };
}
