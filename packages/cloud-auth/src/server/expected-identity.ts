import { EXPECTED_IDENTITY_HEADER } from '@memoflow/transport-contracts';

/**
 * Browser sessions carry Better Auth's signed `session_token` cookie; the
 * desktop main process authenticates with a bearer token and sends no cookie.
 * Only the browser-session lane can belong to a stale tab, so only that lane
 * has to state the identity it intends to act as.
 */
export function hasBrowserSessionCookie(cookieHeader: string | null | undefined): boolean {
  if (!cookieHeader) return false;
  return cookieHeader.split(';').some((part) => {
    const name = part.trim().split('=')[0]?.trim().toLowerCase();
    return name?.endsWith('session_token') === true;
  });
}

/** The identity the page believes it is acting as, or null when absent/empty. */
export function readExpectedIdentityHeader(headers: {
  get(name: string): string | null;
}): string | null {
  const value = headers.get(EXPECTED_IDENTITY_HEADER)?.trim();
  return value ? value : null;
}
