/**
 * Shared access-settings helpers for the Apps & Permissions pages (#1993).
 *
 * The pages only read/write through the trusted local-agent port bound by the
 * composition root (`setting-ui-host`). The primary policy leaf is
 * `packages/ai`'s permission repository; this module never keeps a second
 * policy — it maps the host's failure codes to the page's honest states.
 */
import { inject } from 'vue';
import { useSettingUiHost, type SettingLocalAgentPort } from '../setting-ui-host';

/** Classified failure of a trusted settings call. */
export type AccessSettingsErrorKind =
  | 'conflict'
  | 'unavailable'
  | 'invalid'
  | 'denied'
  | 'unknown';

export interface AccessSettingsError {
  readonly kind: AccessSettingsErrorKind;
  /** Code reported by the host (never a token, prompt or note content). */
  readonly code: string;
}

/** Resolve the structured failure code a rejected local-agent call carries. */
export function classifyAccessError(cause: unknown): AccessSettingsError {
  const code =
    (cause as { code?: unknown; name?: unknown } | undefined)?.code ??
    (cause as { name?: unknown } | undefined)?.name;
  const value = typeof code === 'string' ? code : 'UNKNOWN';
  const name = (cause as { name?: unknown } | undefined)?.name;
  if (name === 'PermissionRevisionConflictError' || value === 'CONFLICT')
    return { kind: 'conflict', code: value };
  if (value === 'VALIDATION_ERROR') return { kind: 'invalid', code: value };
  if (value === 'FORBIDDEN' || value === 'UNAUTHORIZED' || value === 'AUTH_REQUIRED')
    return { kind: 'denied', code: value };
  if (value === 'SERVICE_UNAVAILABLE' || value === 'TIMEOUT' || value === 'PROFILE_UNAVAILABLE')
    return { kind: 'unavailable', code: value };
  return { kind: 'unknown', code: value };
}

/** Inject the trusted local-agent port; null on hosts that do not bind it. */
export function useLocalAgentPort(): SettingLocalAgentPort | null {
  const host = useSettingUiHost();
  return inject(host.AI_LOCAL_AGENT_KEY, null);
}

export type { SettingLocalAgentPort };
