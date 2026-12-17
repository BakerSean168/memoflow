/**
 * Email Verification Transport Contract
 *
 * Sensitive APIs answer unverified accounts with HTTP 403 plus the domain code
 * `EMAIL_VERIFICATION_REQUIRED`. The domain code and its message key are part
 * of the transport contract, so both the client-side session fuse and the
 * presentation layers read them from here instead of from a transport
 * implementation package.
 *
 * Issue #1677 Phase 1 moved this surface out of `@memoflow/http-client`.
 *
 * @module @memoflow/transport-contracts/result/email-verification
 */

export const EMAIL_VERIFICATION_DOMAIN_CODE = 'EMAIL_VERIFICATION_REQUIRED';

export const EMAIL_VERIFICATION_MESSAGE_KEY = 'errors.EMAIL_VERIFICATION_REQUIRED';

/**
 * Detect the email-verification-required failure on a Result error payload.
 * Accepts the raw error, the `domainCode`/`messageKey` variants and the
 * `context` envelope used by the HTTP envelope adapters.
 */
export function isEmailVerificationRequiredError(
  error:
    | {
        code?: string;
        domainCode?: string;
        message?: string;
        messageKey?: string;
        context?: { domainCode?: string; messageKey?: string; [key: string]: unknown };
      }
    | null
    | undefined,
): boolean {
  if (!error) return false;
  const code =
    error.domainCode ??
    error.context?.domainCode ??
    (typeof error.code === 'string' && error.code === EMAIL_VERIFICATION_DOMAIN_CODE
      ? error.code
      : undefined);
  if (code === EMAIL_VERIFICATION_DOMAIN_CODE) return true;
  if (
    error.messageKey === EMAIL_VERIFICATION_MESSAGE_KEY ||
    error.context?.messageKey === EMAIL_VERIFICATION_MESSAGE_KEY
  ) {
    return true;
  }
  return false;
}
