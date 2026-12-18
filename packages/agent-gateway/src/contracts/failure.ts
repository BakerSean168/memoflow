/**
 * External agent failure registry.
 *
 * Canonical definition lives in `@memoflow/cloud-auth-contracts` alongside the
 * client port that consumes it. Re-exported here so gateway-internal and
 * existing server imports keep one stable path.
 */

export {
  ExternalAgentFailureRegistry,
  ExternalAgentFailureSchema,
  externalAgentFailure,
  type ExternalAgentFailure,
  type ExternalAgentFailureCode,
} from '@memoflow/cloud-auth-contracts';
