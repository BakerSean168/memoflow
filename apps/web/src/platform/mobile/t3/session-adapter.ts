/**
 * Pairing-session adapter for the mobile T3 channel (#1690 C-a-4a, C-a-3a).
 * Authentication/authorization only; C-a-3b write commands are built and
 * dispatched by the channel (`channel.ts` + `commands.ts`), not here.
 *
 * Adapts the B2-b2-1/B2-b2-2 pairing session layer into the C-a-2
 * `MobileT3SessionPort`:
 * - the host injects only a `MobilePairingSessionStore` loader and a `now`
 *   clock; this module never touches secure-storage plugins or the native
 *   bridge directly;
 * - only a `session` record that is not expired and carries the exact
 *   `orchestration:read` scope yields a binding. Every other record state maps
 *   to an explicit, secret-free unavailable reason: `unpaired` / `pending` /
 *   `expired` / `invalid` / `scope-missing` / `account-mismatch`;
 * - the generation increments whenever the resolved session identity changes
 *   (different account, grant, environment, desktop, storage scope or stored
 *   `sessionId`). Tickets/URLs requested for a superseded generation are
 *   rejected instead of being reused;
 * - `requestRpcTicket` asks the existing restricted transport
 *   (`issueRpcTicket`), never an invite/exchange call. Plaintext tickets,
 *   access tokens and URL query strings never enter an error or log;
 * - C-a-3a: carry `orchestration:operate` when (and only when) the stored
 *   live session lists it; legacy read-only records keep read access and
 *   expose `hasOperateScope: false` with the fixed message
 *   `MOBILE_T3_OPERATE_UNAVAILABLE_MESSAGE`. No token exchange, credential
 *   swap or scope upgrade happens here. Actual send/approval commands are
 *   built and dispatched by the channel (`commands.ts` / `channel.ts`).
 */
import type {
  MobilePairingSessionStore,
  PairingBinding,
  PairingScope,
  PairingSecretRecord,
} from '@memoflow/app-vue/web-core';
import type { PairingHttpTransport, PairingRpcTicket } from '../pairing-http';
import { assertPairingScope } from '../pairing-session';
import { MOBILE_T3_OPERATE_SCOPE, MOBILE_T3_READ_SCOPE } from './channel-types';
import type {
  MobileT3RpcTicket,
  MobileT3RpcTicketRequest,
  MobileT3SessionBinding,
  MobileT3SessionPort,
  MobileT3SessionValidationResult,
} from './session-port';

/** Fixed, secret-free error messages keyed by adapter error code. */
const ADAPTER_ERROR_MESSAGES = {
  unpaired: 'The phone is not paired with a desktop yet.',
  'exchange-pending': 'The desktop pairing exchange is still in progress.',
  expired: 'The desktop pairing session has expired.',
  invalid: 'The desktop pairing session is no longer valid.',
  'scope-missing': 'The desktop pairing is missing the orchestration:read scope.',
  'account-mismatch': 'The desktop pairing belongs to a different account.',
  'stale-generation': 'The desktop pairing session has been superseded.',
  unavailable: 'The desktop pairing session cannot be prepared.',
} as const;

export type MobileT3SessionAdapterErrorCode = keyof typeof ADAPTER_ERROR_MESSAGES;

/**
 * Why a pairing record cannot be used. Every value names a concrete state
 * rather than a generic failure:
 * - `unpaired`: no resolved account scope, missing scope or no stored record;
 * - `pending`: `invite` or `exchange-pending` (not exchanged yet);
 * - `expired`: `session` past `sessionExpiresAt` or `invalid { reason: 'expired' }`;
 * - `invalid`: terminal invalid marker (`rejected`, `exchange-unknown`);
 * - `scope-missing`: live session whose exact scope list lacks `orchestration:read`;
 * - `account-mismatch`: live session recorded under a different account identity.
 */
export type MobileT3SessionUnavailableReason =
  | 'unpaired'
  | 'pending'
  | 'expired'
  | 'invalid'
  | 'scope-missing'
  | 'account-mismatch';

export type MobileT3SessionAvailability =
  | { readonly binding: MobileT3SessionBinding; readonly unavailable: null }
  | { readonly binding: null; readonly unavailable: MobileT3SessionUnavailableReason };

/** Fixed, secret-free error. Never carries a ticket, token, credential or URL. */
export class MobileT3SessionAdapterError extends Error {
  readonly code: MobileT3SessionAdapterErrorCode;

  constructor(code: MobileT3SessionAdapterErrorCode) {
    super(ADAPTER_ERROR_MESSAGES[code]);
    this.name = 'MobileT3SessionAdapterError';
    this.code = code;
  }
}

export interface MobileT3SessionAdapterOptions {
  /**
   * Current account pair or resolver. `null` means no resolved MemoFlow
   * server/identity yet (login not settled): the adapter reports `unpaired`
   * instead of guessing a storage scope.
   */
  readonly scope: PairingScope | null | (() => PairingScope | null | Promise<PairingScope | null>);
  /** Existing pairing session store; the adapter only calls `load`. */
  readonly store: MobilePairingSessionStore;
  /** Restricted LAN transport used only by `requestRpcTicket` (`issueRpcTicket`). */
  readonly rpcTransport: Pick<PairingHttpTransport, 'issueRpcTicket'> | null;
  /** Clock in milliseconds; injectable for expiry tests. */
  readonly now?: () => number;
  /**
   * Path of the RPC WebSocket endpoint on the desktop. Defaults to `/ws` (the
   * pinned upstream client's socket path, e.g. `ws://192.168.1.20:4001/ws`).
   */
  readonly rpcSocketPath?: string;
}

export interface MobileT3SessionAdapter extends MobileT3SessionPort {
  /**
   * Availability check: maps the current pairing record to a binding +
   * generation, or an explicit unavailable reason (never a generic error).
   */
  resolveSession(): Promise<MobileT3SessionAvailability>;
  requireOperateSession(input: {
    readonly binding: PairingBinding;
    readonly generation: number;
  }): Promise<MobileT3SessionValidationResult>;
  invalidate(reason?: string): void;
}

const DEFAULT_RPC_SOCKET_PATH = '/ws';

function fixedError(code: MobileT3SessionAdapterErrorCode): MobileT3SessionAdapterError {
  return new MobileT3SessionAdapterError(code);
}

function toBinding(record: PairingBinding): PairingBinding {
  return {
    baseUrl: record.baseUrl,
    environmentId: record.environmentId,
    identityId: record.identityId,
    profileId: record.profileId,
    grantId: record.grantId,
    ...(record.label !== undefined ? { label: record.label } : {}),
  };
}

/** Identity string that changes whenever the account/session changes. */
/** C-a-3a: legacy read-only pairings keep read; writes are denied with this text. */
export const MOBILE_T3_OPERATE_UNAVAILABLE_MESSAGE =
  '当前配对仅支持查看，请解除配对后重新连接桌面端。';

function sessionIdentityKey(scope: PairingScope, record: PairingSecretRecord): string {
  const sessionId =
    record.kind === 'session' && record.sessionId !== undefined && record.sessionId.length > 0
      ? record.sessionId
      : '';
  return JSON.stringify([
    scope.serverOrigin,
    scope.identityId,
    record.baseUrl,
    record.environmentId,
    record.identityId,
    record.profileId,
    record.grantId,
    sessionId,
  ]);
}

/**
 * Pure record-state mapping shared by `resolveSession`, `validateSession` and
 * the throwing port methods. `now` is milliseconds.
 */
export function resolveMobileT3SessionAvailability(input: {
  readonly scope: PairingScope | null;
  readonly record: PairingSecretRecord | null;
  readonly generation: number;
  readonly now: number;
}): MobileT3SessionAvailability {
  const { scope, record, generation, now } = input;
  if (scope === null || record === null) return { binding: null, unavailable: 'unpaired' };
  switch (record.kind) {
    case 'invite':
      // The one-time credential has not been exchanged; nothing usable exists.
      return { binding: null, unavailable: 'pending' };
    case 'exchange-pending':
      return { binding: null, unavailable: 'pending' };
    case 'invalid':
      return {
        binding: null,
        unavailable: record.reason === 'expired' ? 'expired' : 'invalid',
      };
    case 'session': {
      const expiresAt = Date.parse(record.sessionExpiresAt);
      if (!Number.isFinite(expiresAt) || expiresAt <= now) {
        return { binding: null, unavailable: 'expired' };
      }
      if (record.identityId.trim() !== scope.identityId.trim()) {
        return { binding: null, unavailable: 'account-mismatch' };
      }
      if (!record.scopes.includes(MOBILE_T3_READ_SCOPE)) {
        return { binding: null, unavailable: 'scope-missing' };
      }
      return { binding: { binding: toBinding(record), generation }, unavailable: null };
    }
  }
}

/** Map an unavailable state to the matching fixed port error. */
function unavailableError(reason: MobileT3SessionUnavailableReason): MobileT3SessionAdapterError {
  switch (reason) {
    case 'unpaired':
      return fixedError('unpaired');
    case 'pending':
      return fixedError('exchange-pending');
    case 'expired':
      return fixedError('expired');
    case 'invalid':
      return fixedError('invalid');
    case 'scope-missing':
      return fixedError('scope-missing');
    case 'account-mismatch':
      return fixedError('account-mismatch');
  }
}

function sameBinding(left: PairingBinding, right: PairingBinding): boolean {
  return (
    left.baseUrl === right.baseUrl &&
    left.environmentId === right.environmentId &&
    left.identityId === right.identityId &&
    left.profileId === right.profileId &&
    left.grantId === right.grantId
  );
}

/**
 * Session adapter factory. The returned object exposes exactly the
 * `MobileT3SessionPort` methods plus the `resolveSession` availability check;
 * no write, approval or command-dispatch surface exists here (the channel +
 * commands.ts own the whitelisted write commands).
 */
export function createMobileT3SessionAdapter(
  options: MobileT3SessionAdapterOptions,
): MobileT3SessionAdapter {
  const now = options.now ?? Date.now;
  const socketPath = options.rpcSocketPath ?? DEFAULT_RPC_SOCKET_PATH;
  if (typeof socketPath !== 'string' || !socketPath.startsWith('/') || socketPath === '/') {
    throw fixedError('unavailable');
  }

  /** Monotonic generation of the active pairing/account identity. */
  let generation = 0;
  /** Identity key that produced `generation`; bumped on any identity change. */
  let identityKey: string | null = null;
  /** Set by `invalidate()` so the next bind bumps the generation. */
  let invalidated = false;

  async function resolveScope(): Promise<PairingScope | null> {
    let candidate: PairingScope | null;
    try {
      candidate = typeof options.scope === 'function' ? await options.scope() : options.scope;
    } catch {
      return null;
    }
    if (candidate === null || candidate === undefined) return null;
    try {
      const scope = assertPairingScope(candidate);
      return scope.serverOrigin.length > 0 ? scope : null;
    } catch {
      return null;
    }
  }

  async function currentRecord(): Promise<{
    readonly scope: PairingScope | null;
    readonly record: PairingSecretRecord | null;
  }> {
    const scope = await resolveScope();
    if (scope === null) return { scope: null, record: null };
    let record: PairingSecretRecord | null;
    try {
      record = await options.store.load(scope);
    } catch {
      // Storage failure resolves to "no usable pairing" without forwarding any
      // underlying error text (which could carry storage details).
      return { scope, record: null };
    }
    return { scope, record };
  }

  /** Sync the generation to the current resolved record and map its state. */
  async function loadResolved(): Promise<MobileT3SessionAvailability> {
    const { scope, record } = await currentRecord();
    if (scope !== null && record !== null) {
      const key = sessionIdentityKey(scope, record);
      if (identityKey === null) {
        identityKey = key;
        // `invalidate()` drops the identity key so the next bind always bumps
        // the generation; a superseded generation then rejects old tickets,
        // sockets and in-flight writes. The first bind after construction
        // keeps generation 0.
        if (invalidated) {
          invalidated = false;
          generation += 1;
        }
      } else if (identityKey !== key) {
        identityKey = key;
        generation += 1;
      }
    }
    return resolveMobileT3SessionAvailability({
      scope,
      record,
      generation,
      now: now(),
    });
  }

  async function resolveSession(): Promise<MobileT3SessionAvailability> {
    return loadResolved();
  }

  /**
   * Adopt a caller generation that is one ahead of ours after the record has
   * been re-validated: the channel passes its own connection ordinal, so a
   * new connection must be able to carry the adapter forward while an older
   * (superseded) number can never come back.
   */
  function adoptValidatedGeneration(requested: number): void {
    if (requested > generation) generation = requested;
  }

  /**
   * Resolve the stored live session for a binding + generation:
   * - a generation older than the adapter's current one is always rejected;
   * - a generation ahead (the channel's own connection ordinal) is only
   *   accepted after the stored record is re-validated, and then adopted;
   * - the binding must match the current stored session record.
   */
  async function resolveLinkedSessionRecord(input: {
    readonly binding: PairingBinding;
    readonly generation: number;
  }): Promise<PairingSecretRecord & { readonly kind: 'session' }> {
    if (input.generation < generation) throw fixedError('stale-generation');
    const availability = await loadResolved();
    if (availability.binding === null) throw unavailableError(availability.unavailable);
    // The caller may be at the current generation or one ahead (a new
    // channel connection); anything further ahead is not adopted.
    if (input.generation !== generation && input.generation !== generation + 1) {
      throw fixedError('stale-generation');
    }
    if (!sameBinding(availability.binding.binding, input.binding)) {
      throw fixedError('unavailable');
    }
    const { scope, record } = await currentRecord();
    if (scope === null || record === null || record.kind !== 'session') {
      throw fixedError('stale-generation');
    }
    adoptValidatedGeneration(input.generation);
    return record;
  }

  const adapter: MobileT3SessionAdapter = {
    async getBinding() {
      const availability = await resolveSession();
      return availability.binding;
    },
    async getScopes(input) {
      const availability = await loadResolved();
      if (availability.binding === null && availability.unavailable === 'scope-missing') {
        // A live session without orchestration:read: the channel must learn
        // the explicit reason (it then reports `scope-missing`), not a generic
        // "session unavailable". No scope list is ever returned.
        return [];
      }
      const record = await resolveLinkedSessionRecord({
        binding: input.binding,
        generation: input.generation,
      });
      // Deny by default: only the exact stored scope list is reported; the
      // channel re-checks `orchestration:read`.
      return [...record.scopes];
    },
    async validateSession(input) {
      const availability = await loadResolved();
      // The channel passes its connection ordinal; the adapter's own
      // generation may be ahead of the last handed-out binding (a reconnect
      // adopted it), so the exact generation is bound here: the caller's
      // ordinal must equal the adapter's current generation.
      if (input.generation !== generation) {
        return { valid: false, hasReadScope: false, reason: 'missing-session' };
      }
      const callerScopes = Array.isArray(input.scopes) ? input.scopes : [];
      if (availability.binding === null) {
        switch (availability.unavailable) {
          case 'expired':
            return { valid: false, hasReadScope: false, reason: 'expired' };
          case 'invalid':
            return { valid: false, hasReadScope: false, reason: 'revoked' };
          case 'scope-missing':
            // The session is live but lacks orchestration:read; report the
            // scope reason regardless of what the caller passed.
            return { valid: false, hasReadScope: false, reason: 'scope-missing' };
          case 'unpaired':
          case 'pending':
          case 'account-mismatch':
            return { valid: false, hasReadScope: false, reason: 'missing-session' };
        }
      }
      if (availability.binding.generation !== generation) {
        return { valid: false, hasReadScope: false, reason: 'missing-session' };
      }
      if (!sameBinding(availability.binding.binding, input.binding)) {
        return { valid: false, hasReadScope: false, reason: 'missing-session' };
      }
      // The caller-supplied scope list must carry the read scope; a missing
      // list denies by default even though the stored record has it.
      if (!callerScopes.includes(MOBILE_T3_READ_SCOPE)) {
        return { valid: false, hasReadScope: false, reason: 'scope-missing' };
      }
      // Operate is the intersection of the token grant (the stored record)
      // and the live session scopes; legacy read-only records stay false and
      // are never upgraded here.
      const current = await currentRecord();
      if (
        current.record === null ||
        current.record.kind !== 'session' ||
        !sameBinding(current.record, input.binding)
      ) {
        return { valid: false, hasReadScope: false, reason: 'missing-session' };
      }
      const tokenScopes = current.record.scopes;
      const hasOperateScope =
        callerScopes.includes(MOBILE_T3_OPERATE_SCOPE) &&
        tokenScopes.includes(MOBILE_T3_OPERATE_SCOPE);
      return { valid: true, hasReadScope: true, hasOperateScope };
    },
    async requestRpcTicket(input: MobileT3RpcTicketRequest): Promise<MobileT3RpcTicket> {
      if (input.use !== 'rpc') throw fixedError('unavailable');
      const record = await resolveLinkedSessionRecord({
        binding: input.binding,
        generation: input.generation,
      });
      if (!options.rpcTransport) throw fixedError('unavailable');
      const generationBeforeMint = generation;
      let minted: PairingRpcTicket;
      try {
        minted = await options.rpcTransport.issueRpcTicket(record.baseUrl, record.accessToken);
      } catch {
        // Never forward transport error text: it may contain a URL or details
        // about the access token/ticket request.
        throw fixedError('unavailable');
      }
      // A late response from a superseded generation (or an identity change
      // while the request was in flight) must not be returned.
      if (generation !== generationBeforeMint) throw fixedError('stale-generation');
      const latest = await loadResolved();
      if (latest.binding === null) throw unavailableError(latest.unavailable);
      if (latest.binding.generation !== generationBeforeMint) {
        throw fixedError('stale-generation');
      }
      if (!sameBinding(latest.binding.binding, input.binding)) throw fixedError('unavailable');
      return { ticket: minted.ticket, expiresAt: minted.expiresAt };
    },
    async requireOperateSession(input: {
      readonly binding: PairingBinding;
      readonly generation: number;
    }): Promise<MobileT3SessionValidationResult> {
      const availability = await loadResolved();
      if (availability.binding === null) {
        switch (availability.unavailable) {
          case 'expired':
            return { valid: false, hasReadScope: false, hasOperateScope: false, reason: 'expired' };
          case 'invalid':
            return { valid: false, hasReadScope: false, hasOperateScope: false, reason: 'revoked' };
          case 'scope-missing':
            return {
              valid: false,
              hasReadScope: false,
              hasOperateScope: false,
              reason: 'scope-missing',
            };
          case 'unpaired':
          case 'pending':
          case 'account-mismatch':
            return {
              valid: false,
              hasReadScope: false,
              hasOperateScope: false,
              reason: 'missing-session',
            };
        }
      }
      if (input.generation !== generation) {
        return {
          valid: false,
          hasReadScope: false,
          hasOperateScope: false,
          reason: 'missing-session',
        };
      }
      if (availability.binding.generation !== generation) {
        return {
          valid: false,
          hasReadScope: false,
          hasOperateScope: false,
          reason: 'missing-session',
        };
      }
      if (!sameBinding(availability.binding.binding, input.binding)) {
        return {
          valid: false,
          hasReadScope: false,
          hasOperateScope: false,
          reason: 'missing-session',
        };
      }
      const record = await resolveLinkedSessionRecord({
        binding: input.binding,
        generation: input.generation,
      });
      if (input.generation !== generation) {
        return {
          valid: false,
          hasReadScope: false,
          hasOperateScope: false,
          reason: 'missing-session',
        };
      }
      const hasRead = record.scopes.includes(MOBILE_T3_READ_SCOPE);
      const hasOperate = hasRead && record.scopes.includes(MOBILE_T3_OPERATE_SCOPE);
      if (!hasRead) {
        return {
          valid: false,
          hasReadScope: false,
          hasOperateScope: false,
          reason: 'scope-missing',
        };
      }
      return { valid: true, hasReadScope: true, hasOperateScope: hasOperate };
    },
    async getRpcSocketUrl(input: { readonly binding: PairingBinding }): Promise<string> {
      const availability = await loadResolved();
      if (availability.binding === null) throw unavailableError(availability.unavailable);
      if (!sameBinding(availability.binding.binding, input.binding)) {
        throw fixedError('unavailable');
      }
      let base: URL;
      try {
        base = new URL(availability.binding.binding.baseUrl);
      } catch {
        throw fixedError('unavailable');
      }
      if (base.protocol !== 'http:' && base.protocol !== 'https:') {
        throw fixedError('unavailable');
      }
      const origin = `${base.protocol === 'https:' ? 'wss:' : 'ws:'}//${base.host}`;
      // A plain base URL without credentials or query: query strings and
      // fragments from the record are never carried over.
      return `${origin}${socketPath}`;
    },
    async resolveSession() {
      return resolveSession();
    },
    invalidate() {
      // Drop the identity key so the next resolve bumps the generation and
      // rejects every ticket, socket and in-flight write minted before now.
      identityKey = null;
      invalidated = true;
    },
  };

  return adapter;
}

/**
 * Boundary (C-a-3b): the adapter is the authentication/authorization port
 * (`MobileT3SessionPort`) only. Write commands are built and dispatched by
 * the channel (`channel.ts` + `commands.ts`), never implemented here; the
 * adapter keeps no command-dispatch, send or approval implementation. The
 * generic command-dispatch name stays forbidden on the port surface.
 */
export const MOBILE_T3_SESSION_ADAPTER_FORBIDDEN_SURFACE = [
  'dispatchCommand',
  'orchestration.dispatchCommand',
  'sendMessage',
  'send',
  'approve',
  'approval',
  'reject',
  'deny',
  'submit',
] as const;

/** The only own property names the adapter is allowed to expose. */
export const MOBILE_T3_SESSION_ADAPTER_SURFACE = [
  'getBinding',
  'getScopes',
  'validateSession',
  'requestRpcTicket',
  'getRpcSocketUrl',
  'requireOperateSession',
  'invalidate',
  'resolveSession',
] as const;
