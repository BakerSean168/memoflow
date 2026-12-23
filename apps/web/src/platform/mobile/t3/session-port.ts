/**
 * Session port for the mobile T3 RPC channel (#1690 C-a-2).
 *
 * The channel never touches secure storage or the LAN handshake directly.
 * It asks a host-provided `MobileT3SessionPort` for the current pairing
 * binding + generation, validates the session and the read-only
 * `orchestration:read` scope, mints a fresh RPC WebSocket ticket and builds
 * the socket URL with the pinned upstream protocol parameters.
 *
 * C-a-4 wires a real implementation over the B2-b2-2 handshake/store; this
 * slice ships only the interface, pure helpers and tests with fakes.
 */
import type { PairingBinding } from '@memoflow/app-vue/web-core';
import { MOBILE_T3_OPERATE_SCOPE, MOBILE_T3_READ_SCOPE } from './channel-types';

/**
 * Mobile session contract (#1690 C-a-3a): the single formal port, shared with
 * `@memoflow/app-vue/web-core` (`MobileT3ReadOnlySessionPort` is an alias).
 * Legacy read-only pairings keep a valid binding with only `orchestration:read`;
 * operate requires `orchestration:operate` from the token, the live session
 * and the current binding (intersection checked at each write).
 */

/** Fixed upstream protocol version the pinned client announces on the socket. */
export const MOBILE_T3_ORCHESTRATION_PROTOCOL_VERSION = '2';
/** Comma-separated client capabilities the pinned client announces on the socket. */
export const MOBILE_T3_CLIENT_CAPABILITIES = 'settingsSecretReferences,httpUsageLimitSources';

export const MOBILE_T3_PROTOCOL_QUERY_PARAM = 'orchestrationProtocol';
export const MOBILE_T3_CAPABILITIES_QUERY_PARAM = 'clientCapabilities';
export const MOBILE_T3_TICKET_QUERY_PARAM = 'wsTicket';

export interface MobileT3SessionBinding {
  readonly binding: PairingBinding;
  /**
   * Monotonic generation of the active pairing/account session. The channel
   * tags every frame with it so late frames from a superseded generation are
   * dropped instead of mutating the selected thread.
   */
  readonly generation: number;
}

export interface MobileT3SessionValidationResult {
  readonly valid: boolean;
  readonly hasReadScope: boolean;
  /** True only when the current token, live session and binding all carry `orchestration:operate`. */
  readonly hasOperateScope?: boolean;
  readonly reason?: 'missing-session' | 'expired' | 'revoked' | 'scope-missing';
}

export interface MobileT3RpcTicket {
  readonly ticket: string;
  readonly expiresAt: string;
}

export interface MobileT3RpcTicketRequest {
  readonly binding: PairingBinding;
  readonly generation: number;
  /** Always `rpc`; media tickets never authorize orchestration subscriptions. */
  readonly use: 'rpc';
}

/** Parameters used to build the RPC WebSocket address. */
export interface MobileT3SocketUrlInput {
  /** Single-use RPC ticket from `requestRpcTicket`; rides only in the query string. */
  readonly ticket: string;
  /** Base RPC socket URL without credentials (e.g. `ws://192.168.1.20:4001/ws`). */
  readonly socketUrl: string;
}

/**
 * Host-provided session source. Implementations must return secrets only to
 * the caller that asked (never log them) and must reject when no valid
 * session exists.
 */
export interface MobileT3SessionPort {
  /** Current pairing binding and generation; `null` when unpaired. */
  getBinding(): Promise<MobileT3SessionBinding | null>;
  /** Current session scopes for the binding; deny by default when empty. */
  getScopes(input: {
    readonly binding: PairingBinding;
    readonly generation: number;
  }): Promise<readonly string[]>;
  /**
   * Validate that a session is usable and carries `orchestration:read`.
   * Deny by default when the scope list is missing.
   */
  validateSession(input: {
    readonly binding: PairingBinding;
    readonly generation: number;
    readonly scopes: readonly string[];
  }): Promise<MobileT3SessionValidationResult>;
  /** Mint a single-use page-scoped RPC WebSocket ticket for this binding. */
  requestRpcTicket(input: MobileT3RpcTicketRequest): Promise<MobileT3RpcTicket>;
  /** Base RPC socket address (scheme/host/port/path, no credentials). */
  getRpcSocketUrl(input: { readonly binding: PairingBinding }): Promise<string>;
  /**
   * Re-check the live session right before a write: the current binding must
   * still carry `orchestration:operate` and have the same generation. Never
   * upgrades or redeems a legacy read-only pairing. Optional on the shared
   * port so older test doubles stay valid; the adapter always provides it.
   */
  requireOperateSession?(input: {
    readonly binding: PairingBinding;
    readonly generation: number;
  }): Promise<MobileT3SessionValidationResult>;
  /**
   * Unified invalidation entry: bump the generation so every old ticket,
   * socket and in-flight operation is rejected. Does not touch storage.
   */
  invalidate?(reason?: string): void;
}

/**
 * Pure scope check shared by ports and the channel: exact
 * `orchestration:read` match, deny by default, no inheritance from other
 * scopes (the pinned server gates `subscribeShell` / `subscribeThread` on it).
 */
export function hasMobileT3ReadScope(scopes: readonly string[]): boolean {
  return scopes.includes(MOBILE_T3_READ_SCOPE);
}

/** Exact `orchestration:operate` match for the mobile write whitelist. */
export function hasMobileT3OperateScope(scopes: readonly string[]): boolean {
  return scopes.includes(MOBILE_T3_OPERATE_SCOPE);
}

/**
 * Build the RPC WebSocket URL with the fixed upstream protocol parameters
 * (`orchestrationProtocol` + `clientCapabilities`) and the freshly minted
 * `wsTicket`. This is a pure function; callers must never log the result or
 * embed it in an error message.
 */
export function buildMobileT3SocketUrl(input: MobileT3SocketUrlInput): string {
  if (typeof input.socketUrl !== 'string' || input.socketUrl.trim().length === 0) {
    throw new TypeError('RPC socket URL is required');
  }
  if (typeof input.ticket !== 'string' || input.ticket.trim().length === 0) {
    throw new TypeError('RPC ticket is required');
  }
  let url: URL;
  try {
    url = new URL(input.socketUrl);
  } catch {
    throw new TypeError('RPC socket URL is not a valid URL');
  }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    throw new TypeError('RPC socket URL must use ws: or wss:');
  }
  if (url.username !== '' || url.password !== '') {
    throw new TypeError('RPC socket URL must not embed credentials');
  }
  url.searchParams.set(MOBILE_T3_PROTOCOL_QUERY_PARAM, MOBILE_T3_ORCHESTRATION_PROTOCOL_VERSION);
  url.searchParams.set(MOBILE_T3_CAPABILITIES_QUERY_PARAM, MOBILE_T3_CLIENT_CAPABILITIES);
  url.searchParams.set(MOBILE_T3_TICKET_QUERY_PARAM, input.ticket);
  return url.toString();
}
