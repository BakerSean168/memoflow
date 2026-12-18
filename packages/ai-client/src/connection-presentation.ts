/**
 * Ported from pingdotgg/t3code (MIT License, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
 * packages/client-runtime/src/connection/model.ts and presentation.ts
 * (framework/Effect-free state and text mapping; English copy matches upstream).
 */

export type EnvironmentConnectionPhase =
  | 'available'
  | 'offline'
  | 'connecting'
  | 'reconnecting'
  | 'connected'
  | 'error'
  | 'unsupported';

export type MarkedText = ReadonlyArray<string>;

export interface ConnectionFailurePresentation {
  readonly message?: string | undefined;
  readonly i18nMessage?: MarkedText | undefined;
  readonly traceId?: string | undefined;
  readonly reason?: string | undefined;
}

export interface EnvironmentConnectionPresentation {
  readonly phase: EnvironmentConnectionPhase;
  readonly error: string | null;
  readonly i18nError?: MarkedText;
  readonly traceId: string | null;
  readonly awaitingApproval?: true;
}

export type NetworkStatus = 'unknown' | 'offline' | 'online';

export type ConnectionTransientReason =
  | 'network'
  | 'timeout'
  | 'transport'
  | 'endpoint-unavailable'
  | 'relay-unavailable'
  | 'remote-unavailable'
  | 'session-pending'
  | 'approval-pending';

export type ConnectionBlockedReason =
  | 'authentication'
  | 'configuration'
  | 'permission'
  | 'unsupported';

export type ConnectionHop = 'device' | 'relay' | 'tunnel' | 'server';

export type ConnectionAttemptStage = 'preparing' | 'opening' | 'synchronizing';

export type SupervisorConnectionPhase =
  | 'available'
  | 'offline'
  | 'connecting'
  | 'backoff'
  | 'connected'
  | 'blocked';

export type ConnectionProjectionPhase = 'disconnected' | 'synchronizing' | 'ready';

export type ConnectionAttemptError =
  | {
      readonly _tag: 'ConnectionTransientError';
      readonly reason: ConnectionTransientReason;
      readonly detail: string;
      readonly i18nMessage?: MarkedText | undefined;
      readonly traceId?: string | undefined;
      readonly hop?: ConnectionHop | undefined;
      readonly via?: 'relay' | 'direct' | undefined;
      readonly failureCause?: string | undefined;
      readonly httpStatus?: number | undefined;
      readonly message: string;
    }
  | {
      readonly _tag: 'ConnectionBlockedError';
      readonly reason: ConnectionBlockedReason;
      readonly detail: string;
      readonly i18nMessage?: MarkedText | undefined;
      readonly traceId?: string | undefined;
      readonly hop?: ConnectionHop | undefined;
      readonly via?: 'relay' | 'direct' | undefined;
      readonly failureCause?: string | undefined;
      readonly httpStatus?: number | undefined;
      readonly message: string;
    };

export interface SupervisorConnectionState {
  readonly desired: boolean;
  readonly network: NetworkStatus;
  readonly phase: SupervisorConnectionPhase;
  readonly stage: ConnectionAttemptStage | null;
  readonly attempt: number;
  readonly generation: number;
  readonly lastFailure: ConnectionAttemptError | null;
  readonly retryAt: number | null;
  readonly refusedRouteIds: ReadonlyArray<string>;
  readonly confirmedResumes?: number | undefined;
}

export const NO_REFUSED_ROUTES: ReadonlyArray<string> = Object.freeze([]);

export const AVAILABLE_CONNECTION_STATE: SupervisorConnectionState = Object.freeze({
  desired: false,
  network: 'unknown',
  phase: 'available',
  stage: null,
  attempt: 0,
  generation: 0,
  lastFailure: null,
  retryAt: null,
  refusedRouteIds: NO_REFUSED_ROUTES,
});

export function connectionProjectionPhase(
  state: SupervisorConnectionState,
): ConnectionProjectionPhase {
  switch (state.phase) {
    case 'connecting':
      return 'synchronizing';
    case 'connected':
      return 'ready';
    case 'available':
    case 'offline':
    case 'backoff':
    case 'blocked':
      return 'disconnected';
  }
}

function failureError(
  failure: SupervisorConnectionState['lastFailure'],
): Pick<EnvironmentConnectionPresentation, 'error' | 'i18nError' | 'traceId'> {
  return {
    error: failure?.message ?? null,
    ...(failure?.i18nMessage !== undefined ? { i18nError: failure.i18nMessage } : {}),
    traceId: failure?.traceId ?? null,
  };
}

export function presentConnectionState(
  state: SupervisorConnectionState,
): EnvironmentConnectionPresentation {
  if (
    (state.phase === 'connecting' || state.phase === 'backoff') &&
    state.lastFailure?.reason === 'approval-pending'
  ) {
    return {
      phase: 'reconnecting',
      ...failureError(state.lastFailure),
      awaitingApproval: true,
    };
  }
  switch (state.phase) {
    case 'available':
      return { phase: 'available', error: null, traceId: null };
    case 'offline':
      return { phase: 'offline', error: null, traceId: null };
    case 'connecting':
      return {
        phase: state.attempt <= 1 && state.lastFailure === null ? 'connecting' : 'reconnecting',
        ...failureError(state.lastFailure),
      };
    case 'connected':
      return { phase: 'connected', error: null, traceId: null };
    case 'backoff':
      return {
        phase: 'reconnecting',
        ...failureError(state.lastFailure),
      };
    case 'blocked':
      return {
        phase: state.lastFailure?.reason === 'unsupported' ? 'unsupported' : 'error',
        ...failureError(state.lastFailure),
      };
  }
}

export function resolveMarkedText(
  text: MarkedText,
  resolve: (text: string) => string = (text) => text,
): string {
  return text.map((sentence) => resolve(sentence)).join(' ');
}

/** The connection's error in the active language, or null when it has none. */
export function connectionErrorText(
  connection: Pick<EnvironmentConnectionPresentation, 'error' | 'i18nError'>,
  resolve: (text: string) => string = (text) => text,
): string | null {
  if (connection.error === null) return null;
  return connection.i18nError !== undefined
    ? resolveMarkedText(connection.i18nError, resolve)
    : connection.error;
}

export function connectionStatusText(
  connection: EnvironmentConnectionPresentation,
  resolve: (text: string) => string = (text) => text,
): string {
  const error = connectionErrorText(connection, resolve);
  switch (connection.phase) {
    case 'available':
      return resolve('Available');
    case 'offline':
      return resolve('Offline');
    case 'connecting':
      return resolve('Connecting...');
    case 'reconnecting':
      if (connection.awaitingApproval) {
        return error ?? resolve('Waiting for approval on the host');
      }
      return error
        ? resolve(`Failed to connect. Reconnecting... Reason: ${error}`)
        : resolve('Reconnecting...');
    case 'connected':
      return resolve('Connected');
    case 'unsupported':
      return resolve('Client not supported');
    case 'error':
      return error ? resolve(`Connection failed. Reason: ${error}`) : resolve('Connection failed');
  }
}

export function connectionStatusTitle(
  connection: EnvironmentConnectionPresentation,
  resolve: (text: string) => string = (text) => text,
): string {
  if (connection.awaitingApproval) {
    return resolve('Waiting for approval');
  }
  if (connection.phase === 'reconnecting' && connection.error) {
    return resolve('Failed to connect. Reconnecting...');
  }
  return connectionStatusText({ ...connection, error: null }, resolve);
}
