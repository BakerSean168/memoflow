/**
 * Pure view-state projection for the mobile AI pairing page (#1690 B2-b2-3).
 *
 * Maps the versioned pairing session record plus the secret-free handshake
 * outcome to the page's explicit states:
 * - unpaired: no record, invite entry (manual paste or deep link);
 * - exchange-pending: invite not exchanged yet or OAuth exchange in flight;
 * - ready: verified session for the paired desktop;
 * - retryable / permission-required / unavailable: explicit failure + retry;
 * - invalid: expired/rejected terminal record with a re-pair entry;
 * - uncertain: OAuth was sent but the result is unknown; requires a new invite
 *   and never offers a resend action.
 *
 * The projection never copies credential / accessToken / ticket or URL query
 * strings, and contains no Vue runtime code.
 */
import type {
  MobilePairingHandshakeCode,
  MobilePairingHandshakeOutcome,
  MobileT3SessionAvailability,
  MobileT3SessionUnavailableReason,
  PairingSecretRecord,
} from '../../di/keys';

export type MobileAiPairingPageState =
  | 'unpaired'
  | 'exchange-pending'
  | 'ready'
  | 'permission-required'
  | 'retryable'
  | 'invalid'
  | 'uncertain'
  | 'unavailable';

export type MobileAiPairingIssue =
  | 'permission-denied'
  | 'environment-mismatch'
  | 'expired'
  | 'network-unreachable'
  | 'desktop-rejected'
  | 'protocol-mismatch'
  | 'exchange-unknown'
  | 'native-unavailable'
  | 'storage-error'
  | null;

export type MobileAiPairingConnectionStatus = 'connected' | 'verifying' | 'disconnected' | null;

export interface MobileAiPairingView {
  readonly state: MobileAiPairingPageState;
  readonly label: string | null;
  readonly baseUrl: string | null;
  readonly environmentId: string | null;
  readonly expiresAt: string | null;
  readonly issue: MobileAiPairingIssue;
  readonly connectionStatus: MobileAiPairingConnectionStatus;
  readonly pending: boolean;
  readonly canConnect: boolean;
  readonly canCancel: boolean;
  readonly canDisconnect: boolean;
  readonly canForget: boolean;
  readonly canRepair: boolean;
  readonly canResend: boolean;
}

export interface MobileAiPairingRecordSnapshot {
  readonly kind: PairingSecretRecord['kind'];
  readonly label: string | null;
  readonly baseUrl: string | null;
  readonly environmentId: string | null;
  readonly expiresAt: string | null;
}

export interface MobileAiPairingViewInput {
  readonly record?: PairingSecretRecord | null;
  readonly previous?: MobileAiPairingView | null;
  readonly outcome?: MobilePairingHandshakeOutcome | null;
  readonly disconnected?: boolean;
  readonly cancelled?: boolean;
  readonly now?: number;
}

interface BindingFields {
  readonly label: string | null;
  readonly baseUrl: string | null;
  readonly environmentId: string | null;
  readonly expiresAt: string | null;
}

const EMPTY_BINDING: BindingFields = {
  label: null,
  baseUrl: null,
  environmentId: null,
  expiresAt: null,
};

function sanitizeDisplayUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.host}`;
  } catch {
    const withoutQuery = value.split(/[?#]/u)[0] ?? '';
    return withoutQuery.replace(/\/+$/u, '') || null;
  }
}

function isExpired(expiresAt: string | null, now: number): boolean {
  if (!expiresAt) return false;
  const millis = Date.parse(expiresAt);
  return Number.isFinite(millis) && millis <= now;
}

/** Project only the display-safe binding fields from a stored record. */
export function presentMobileAiPairingRecord(
  record: PairingSecretRecord | null | undefined,
): MobileAiPairingRecordSnapshot | null {
  if (!record) return null;
  const expiresAt =
    record.kind === 'invite'
      ? record.expiresAt
      : record.kind === 'session'
        ? record.sessionExpiresAt
        : null;
  return {
    kind: record.kind,
    label: record.label ?? null,
    baseUrl: sanitizeDisplayUrl(record.baseUrl),
    environmentId: record.environmentId ?? null,
    expiresAt,
  };
}

function bindingFromPrevious(previous: MobileAiPairingView | null | undefined): BindingFields {
  if (!previous) return EMPTY_BINDING;
  return {
    label: previous.label,
    baseUrl: previous.baseUrl,
    environmentId: previous.environmentId,
    expiresAt: previous.expiresAt,
  };
}

function bindingFromRecord(
  record: PairingSecretRecord | null | undefined,
  previous: MobileAiPairingView | null | undefined,
): BindingFields {
  const snapshot = presentMobileAiPairingRecord(record);
  if (snapshot) {
    return {
      label: snapshot.label,
      baseUrl: snapshot.baseUrl,
      environmentId: snapshot.environmentId,
      expiresAt: snapshot.expiresAt,
    };
  }
  return bindingFromPrevious(previous);
}

interface OutcomeProjection {
  readonly state: MobileAiPairingPageState;
  readonly issue: MobileAiPairingIssue;
  readonly connectionStatus: MobileAiPairingConnectionStatus;
  readonly clearBinding: boolean;
  readonly readyBinding?: BindingFields;
}

function resolveInvalidIssue(
  reason: 'expired' | 'rejected' | 'exchange-unknown',
  code: MobilePairingHandshakeCode,
): { state: MobileAiPairingPageState; issue: MobileAiPairingIssue } {
  if (reason === 'exchange-unknown') {
    return { state: 'uncertain', issue: 'exchange-unknown' };
  }
  if (reason === 'expired' || code === 'expired-invite' || code === 'expired-session') {
    return { state: 'invalid', issue: 'expired' };
  }
  if (code === 'environment-mismatch') {
    return { state: 'invalid', issue: 'environment-mismatch' };
  }
  if (code === 'protocol-mismatch') {
    return { state: 'invalid', issue: 'protocol-mismatch' };
  }
  return { state: 'invalid', issue: 'desktop-rejected' };
}

function resolveRetryableIssue(code: MobilePairingHandshakeCode): MobileAiPairingIssue {
  if (code === 'storage-error' || code === 'pending-storage-failed') return 'storage-error';
  return 'network-unreachable';
}

function resolveOutcome(outcome: MobilePairingHandshakeOutcome): OutcomeProjection | null {
  switch (outcome.status) {
    case 'ready':
      return {
        state: 'ready',
        issue: null,
        connectionStatus: 'connected',
        clearBinding: true,
        readyBinding: {
          label: outcome.session.label ?? null,
          baseUrl: sanitizeDisplayUrl(outcome.session.baseUrl),
          environmentId: outcome.session.environmentId,
          expiresAt: outcome.session.sessionExpiresAt,
        },
      };
    case 'browser-session': {
      if (outcome.state === 'connected' && outcome.session) {
        return {
          state: 'ready',
          issue: null,
          connectionStatus: outcome.session.canRecover ? 'connected' : 'disconnected',
          clearBinding: true,
          readyBinding: {
            label: outcome.session.label ?? null,
            baseUrl: sanitizeDisplayUrl(outcome.session.baseUrl),
            environmentId: outcome.session.environmentId,
            expiresAt: outcome.session.expiresAt ?? null,
          },
        };
      }
      if (outcome.state === 'pairing') {
        return {
          state: 'exchange-pending',
          issue: null,
          connectionStatus: 'verifying',
          clearBinding: false,
        };
      }
      if (outcome.state === 'expired') {
        return {
          state: 'invalid',
          issue: 'expired',
          connectionStatus: null,
          clearBinding: false,
        };
      }
      if (outcome.state === 'revoked' || outcome.state === 'pending-revoke') {
        return {
          state: 'uncertain',
          issue: 'desktop-rejected',
          connectionStatus: null,
          clearBinding: false,
        };
      }
      if (outcome.error?.reason === 'native-unavailable') {
        return {
          state: 'unavailable',
          issue: 'native-unavailable',
          connectionStatus: null,
          clearBinding: false,
        };
      }
      if (outcome.error?.reason === 'storage-error') {
        return {
          state: 'retryable',
          issue: 'storage-error',
          connectionStatus: null,
          clearBinding: false,
        };
      }
      return {
        state: 'unpaired',
        issue: null,
        connectionStatus: null,
        clearBinding: true,
      };
    }
    case 'cancelled':
      return null;
    case 'unpaired':
      return {
        state: 'unpaired',
        issue: null,
        connectionStatus: null,
        clearBinding: true,
      };
    case 'identity-unresolved':
      return {
        state: 'unpaired',
        issue: null,
        connectionStatus: null,
        clearBinding: true,
      };
    case 'unavailable':
      return {
        state: 'unavailable',
        issue: 'native-unavailable',
        connectionStatus: null,
        clearBinding: false,
      };
    case 'permission-required':
      return {
        state: 'permission-required',
        issue: 'permission-denied',
        connectionStatus: null,
        clearBinding: false,
      };
    case 'retryable':
      return {
        state: 'retryable',
        issue: resolveRetryableIssue(outcome.code),
        connectionStatus: null,
        clearBinding: false,
      };
    case 'invalid': {
      const resolved = resolveInvalidIssue(outcome.reason, outcome.code);
      return {
        state: resolved.state,
        issue: resolved.issue,
        connectionStatus: null,
        clearBinding: false,
      };
    }
    case 'new-invite-required':
      return {
        state: 'uncertain',
        issue: 'exchange-unknown',
        connectionStatus: null,
        clearBinding: false,
      };
  }
}

function buildView(
  state: MobileAiPairingPageState,
  binding: BindingFields,
  issue: MobileAiPairingIssue,
  connectionStatus: MobileAiPairingConnectionStatus,
): MobileAiPairingView {
  const base = {
    state,
    label: binding.label,
    baseUrl: binding.baseUrl,
    environmentId: binding.environmentId,
    expiresAt: binding.expiresAt,
    issue,
    connectionStatus,
    pending: false,
    canResend: false,
  } as const;
  switch (state) {
    case 'unpaired':
      return {
        ...base,
        canConnect: false,
        canCancel: false,
        canDisconnect: false,
        canForget: false,
        canRepair: true,
      };
    case 'exchange-pending':
      return {
        ...base,
        canConnect: false,
        canCancel: true,
        canDisconnect: false,
        canForget: false,
        canRepair: false,
      };
    case 'ready':
      return {
        ...base,
        canConnect: connectionStatus === 'disconnected',
        canCancel: false,
        canDisconnect: connectionStatus !== 'disconnected',
        canForget: true,
        canRepair: false,
      };
    case 'permission-required':
    case 'retryable':
      return {
        ...base,
        canConnect: true,
        canCancel: false,
        canDisconnect: false,
        canForget: false,
        canRepair: false,
      };
    case 'invalid':
    case 'uncertain':
      return {
        ...base,
        canConnect: false,
        canCancel: false,
        canDisconnect: false,
        canForget: false,
        canRepair: true,
      };
    case 'unavailable':
      return {
        ...base,
        canConnect: false,
        canCancel: false,
        canDisconnect: false,
        canForget: false,
        canRepair: false,
      };
  }
}

function resolveRecordState(
  record: PairingSecretRecord | null | undefined,
  now: number,
): {
  state: MobileAiPairingPageState;
  issue: MobileAiPairingIssue;
  connectionStatus: MobileAiPairingConnectionStatus;
} {
  if (!record) {
    return { state: 'unpaired', issue: null, connectionStatus: null };
  }
  switch (record.kind) {
    case 'invite': {
      if (isExpired(record.expiresAt, now)) {
        return { state: 'invalid', issue: 'expired', connectionStatus: null };
      }
      return { state: 'exchange-pending', issue: null, connectionStatus: null };
    }
    case 'exchange-pending':
      return { state: 'exchange-pending', issue: null, connectionStatus: null };
    case 'session': {
      if (isExpired(record.sessionExpiresAt, now)) {
        return { state: 'invalid', issue: 'expired', connectionStatus: null };
      }
      return { state: 'ready', issue: null, connectionStatus: 'connected' };
    }
    case 'invalid':
      if (record.reason === 'expired') {
        return { state: 'invalid', issue: 'expired', connectionStatus: null };
      }
      if (record.reason === 'rejected') {
        return { state: 'invalid', issue: 'desktop-rejected', connectionStatus: null };
      }
      return { state: 'uncertain', issue: 'exchange-unknown', connectionStatus: null };
  }
}

/** Resolve the complete page view from the stored record and handshake outcome. */
export function resolveMobileAiPairingView(
  input: MobileAiPairingViewInput = {},
): MobileAiPairingView {
  const now = input.now ?? Date.now();
  const recordState = resolveRecordState(input.record, now);
  const outcome = input.outcome ? resolveOutcome(input.outcome) : null;

  let state = recordState.state;
  let issue = recordState.issue;
  let connectionStatus = recordState.connectionStatus;
  let binding: BindingFields;

  if (outcome) {
    state = outcome.state;
    issue = outcome.issue;
    connectionStatus = outcome.connectionStatus;
    binding = outcome.clearBinding
      ? (outcome.readyBinding ?? EMPTY_BINDING)
      : bindingFromRecord(input.record, input.previous);
  } else {
    binding = bindingFromRecord(input.record, input.previous);
  }

  if (input.cancelled && state === 'exchange-pending') {
    state = 'uncertain';
    issue = 'exchange-unknown';
    connectionStatus = null;
  }
  if (input.disconnected && state === 'ready') {
    connectionStatus = 'disconnected';
  }

  return buildView(state, binding, issue, connectionStatus);
}

function bindingFromView(view: MobileAiPairingView): BindingFields {
  return {
    label: view.label,
    baseUrl: view.baseUrl,
    environmentId: view.environmentId,
    expiresAt: view.expiresAt,
  };
}

/** Cancel only the local exchange wait: never resend the one-time grant. */
export function applyMobileAiPairingCancel(view: MobileAiPairingView): MobileAiPairingView {
  if (view.state !== 'exchange-pending') return view;
  return buildView('uncertain', bindingFromView(view), 'exchange-unknown', null);
}

/** Disconnect the current connection while keeping the paired session record. */
export function applyMobileAiPairingDisconnect(view: MobileAiPairingView): MobileAiPairingView {
  if (view.state !== 'ready' || view.connectionStatus === 'disconnected') return view;
  return buildView('ready', bindingFromView(view), view.issue, 'disconnected');
}

/** Apply local busy state without changing the underlying session state. */
export function applyMobileAiPairingBusy(
  view: MobileAiPairingView,
  pending: boolean,
): MobileAiPairingView {
  if (!pending) return { ...view, pending: false };
  return {
    ...view,
    pending: true,
    canConnect: false,
    canDisconnect: false,
    canForget: false,
    canRepair: false,
    canCancel: view.canCancel,
    canResend: false,
    connectionStatus:
      view.state === 'ready' && view.connectionStatus !== null
        ? 'verifying'
        : view.connectionStatus,
  };
}

/** Auto-handshake action for a stored record after load/scope change. */
export function resolveMobileAiPairingActionForRecord(
  record: PairingSecretRecord | null | undefined,
  now = Date.now(),
): 'connect' | 'retry' | null {
  if (!record) return null;
  if (record.kind === 'invite') {
    return isExpired(record.expiresAt, now) ? null : 'connect';
  }
  if (record.kind === 'exchange-pending') return 'connect';
  if (record.kind === 'session') {
    return isExpired(record.sessionExpiresAt, now) ? null : 'retry';
  }
  return null;
}

const ISSUE_MESSAGE_KEYS: Record<Exclude<MobileAiPairingIssue, null>, string> = {
  'permission-denied': 'shell.mobile.ai.pairingIssuePermissionDenied',
  'environment-mismatch': 'shell.mobile.ai.pairingIssueEnvironmentMismatch',
  expired: 'shell.mobile.ai.pairingIssueExpired',
  'network-unreachable': 'shell.mobile.ai.pairingIssueNetworkUnreachable',
  'desktop-rejected': 'shell.mobile.ai.pairingIssueDesktopRejected',
  'protocol-mismatch': 'shell.mobile.ai.pairingIssueProtocolMismatch',
  'exchange-unknown': 'shell.mobile.ai.pairingIssueExchangeUnknown',
  'native-unavailable': 'shell.mobile.ai.pairingIssueNativeUnavailable',
  'storage-error': 'shell.mobile.ai.pairingIssueStorageError',
};

export function mobileAiPairingIssueMessageKey(issue: MobileAiPairingIssue): string | null {
  return issue === null ? null : ISSUE_MESSAGE_KEYS[issue];
}

/** Failure classes for unpairing; only fixed, secret-free copy keys are exposed. */
export type MobileAiPairingUnpairError = 'storage-error' | 'native-unavailable';

const UNPAIR_ERROR_MESSAGE_KEYS: Record<MobileAiPairingUnpairError, string> = {
  'storage-error': 'shell.mobile.ai.pairingUnpairErrorStorage',
  'native-unavailable': 'shell.mobile.ai.pairingUnpairErrorNativeUnavailable',
};

export function mobileAiPairingUnpairErrorKey(error: MobileAiPairingUnpairError): string {
  return UNPAIR_ERROR_MESSAGE_KEYS[error];
}

/**
 * Read-only T3 session availability projected for the mobile AI guide page
 * (#1690 C-a-4b). Five user-facing states: ready (read-only), unpaired,
 * pending, expired/invalid, permission-required; plus explicit host/protocol
 * unavailability. No write action surface exists and no secret is copied.
 */
export type MobileAiT3ReadonlyState =
  | 'ready'
  | 'unpaired'
  | 'pending'
  | 'expired'
  | 'invalid'
  | 'permission-required'
  | 'unavailable';

export type MobileAiT3ReadonlyReason =
  | MobileT3SessionUnavailableReason
  | 'host-unavailable'
  | 'port-error'
  | null;

export interface MobileAiT3ReadonlyView {
  readonly state: MobileAiT3ReadonlyState;
  readonly reason: MobileAiT3ReadonlyReason;
  readonly readOnly: true;
  readonly connectable: boolean;
  readonly labelKey: string;
  readonly reasonKey: string;
  readonly nextStepKey: string;
}

interface ReadonlyCopy {
  readonly state: MobileAiT3ReadonlyState;
  readonly reason: MobileAiT3ReadonlyReason;
  readonly connectable: boolean;
  readonly labelKey: string;
  readonly reasonKey: string;
  readonly nextStepKey: string;
}

const READONLY_COPY: Readonly<Record<Exclude<MobileAiT3ReadonlyReason, null>, ReadonlyCopy>> = {
  unpaired: {
    state: 'unpaired',
    reason: 'unpaired',
    connectable: false,
    labelKey: 'shell.mobile.ai.t3ReadonlyUnpairedLabel',
    reasonKey: 'shell.mobile.ai.t3ReadonlyUnpairedReason',
    nextStepKey: 'shell.mobile.ai.t3ReadonlyUnpairedNextStep',
  },
  pending: {
    state: 'pending',
    reason: 'pending',
    connectable: false,
    labelKey: 'shell.mobile.ai.t3ReadonlyPendingLabel',
    reasonKey: 'shell.mobile.ai.t3ReadonlyPendingReason',
    nextStepKey: 'shell.mobile.ai.t3ReadonlyPendingNextStep',
  },
  expired: {
    state: 'expired',
    reason: 'expired',
    connectable: false,
    labelKey: 'shell.mobile.ai.t3ReadonlyExpiredLabel',
    reasonKey: 'shell.mobile.ai.t3ReadonlyExpiredReason',
    nextStepKey: 'shell.mobile.ai.t3ReadonlyExpiredNextStep',
  },
  invalid: {
    state: 'invalid',
    reason: 'invalid',
    connectable: false,
    labelKey: 'shell.mobile.ai.t3ReadonlyInvalidLabel',
    reasonKey: 'shell.mobile.ai.t3ReadonlyInvalidReason',
    nextStepKey: 'shell.mobile.ai.t3ReadonlyInvalidNextStep',
  },
  'scope-missing': {
    state: 'permission-required',
    reason: 'scope-missing',
    connectable: false,
    labelKey: 'shell.mobile.ai.t3ReadonlyScopeMissingLabel',
    reasonKey: 'shell.mobile.ai.t3ReadonlyScopeMissingReason',
    nextStepKey: 'shell.mobile.ai.t3ReadonlyScopeMissingNextStep',
  },
  'account-mismatch': {
    state: 'permission-required',
    reason: 'account-mismatch',
    connectable: false,
    labelKey: 'shell.mobile.ai.t3ReadonlyAccountMismatchLabel',
    reasonKey: 'shell.mobile.ai.t3ReadonlyAccountMismatchReason',
    nextStepKey: 'shell.mobile.ai.t3ReadonlyAccountMismatchNextStep',
  },
  'host-unavailable': {
    state: 'unavailable',
    reason: 'host-unavailable',
    connectable: false,
    labelKey: 'shell.mobile.ai.t3ReadonlyHostUnavailableLabel',
    reasonKey: 'shell.mobile.ai.t3ReadonlyHostUnavailableReason',
    nextStepKey: 'shell.mobile.ai.t3ReadonlyHostUnavailableNextStep',
  },
  'port-error': {
    state: 'unavailable',
    reason: 'port-error',
    connectable: false,
    labelKey: 'shell.mobile.ai.t3ReadonlyPortErrorLabel',
    reasonKey: 'shell.mobile.ai.t3ReadonlyPortErrorReason',
    nextStepKey: 'shell.mobile.ai.t3ReadonlyPortErrorNextStep',
  },
};

const READY_COPY: ReadonlyCopy = {
  state: 'ready',
  reason: null,
  connectable: true,
  labelKey: 'shell.mobile.ai.t3ReadonlyReadyLabel',
  reasonKey: 'shell.mobile.ai.t3ReadonlyReadyReason',
  nextStepKey: 'shell.mobile.ai.t3ReadonlyReadyNextStep',
};

function toReadonlyView(copy: ReadonlyCopy): MobileAiT3ReadonlyView {
  return Object.freeze({ ...copy, readOnly: true as const });
}

function isKnownUnavailableReason(value: unknown): value is MobileT3SessionUnavailableReason {
  return (
    typeof value === 'string' &&
    value in READONLY_COPY &&
    value !== 'host-unavailable' &&
    value !== 'port-error'
  );
}

/**
 * Map the DI port's availability (or its absence/failure) to an explicit
 * read-only state with reason and next step. Unknown/malformed results fail
 * closed to a generic explicit unavailability; error text is never forwarded.
 */
export function resolveMobileAiT3ReadonlyView(
  availability: MobileT3SessionAvailability | null | undefined,
  options: { readonly portError?: boolean } = {},
): MobileAiT3ReadonlyView {
  if (availability === null || availability === undefined) {
    return toReadonlyView(READONLY_COPY[options.portError ? 'port-error' : 'host-unavailable']);
  }
  if (availability.binding !== null && availability.binding !== undefined) {
    return toReadonlyView(READY_COPY);
  }
  const reason: unknown = availability.unavailable;
  if (isKnownUnavailableReason(reason)) {
    return toReadonlyView(READONLY_COPY[reason]);
  }
  return toReadonlyView(READONLY_COPY['port-error']);
}
