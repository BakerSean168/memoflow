import { cimd } from '@better-auth/cimd';
import { fetchClientMetadataResource } from '@better-auth/cimd/node';
import { mcp } from '@better-auth/mcp';
import { jwt } from 'better-auth/plugins';
import type { ClientMetadataResourceFetch, OAuthOptions, Scope } from '@better-auth/oauth-provider';
import {
  createExternalAgentScopePolicy,
  type ExternalAgentScopePolicy,
  type GatewayAuditEvent,
} from '@memoflow/agent-gateway';

/**
 * CIMD metadata transport injection point. Production resolves and pins the
 * hostname at the runtime network boundary; tests swap only this transport.
 */
export type CimdFetchTransport = ClientMetadataResourceFetch;

export interface ExternalAgentOAuthOptions {
  readonly resource: string;
  readonly webOrigin: string;
  readonly allowedClientIds: readonly string[];
  readonly accountIsActive: (identityId: string) => Promise<boolean>;
  readonly scopePolicy?: ExternalAgentScopePolicy;
  /** Credential-level audit sink for consent and revocation facts. */
  readonly audit?: (event: GatewayAuditEvent) => void;
  /** Resolves the signed-in user for audit events that have no token subject. */
  readonly resolveIdentity?: (request: Request) => Promise<string | null>;
  /** Fixed-window read budget per connection; defaults to the calibrated gateway limit. */
  readonly readQuotaPerMinute?: number;
  /**
   * Whether authorizing an external agent requires a verified email. Defaults
   * to `true`. The API passes `AUTH_REQUIRE_EMAIL_VERIFICATION` so that when
   * email verification is not enforced, a freshly signed-up (unverified) user
   * is not silently denied the agent OAuth consent flow.
   */
  readonly requireEmailVerified?: boolean;
}

export const CONNECTION_CLAIM = 'urn:memoflow:connection_id';
export const CONNECTION_LIFETIME_MS = 90 * 86400_000;

/** Single locked provider composition shared by runtime and schema generation. */
export function createExternalAgentProvider(
  options: ExternalAgentOAuthOptions,
  lifecycle: Pick<OAuthOptions<Scope[]>, 'postLogin' | 'customAccessTokenClaims'> = {},
  cimdFetch?: CimdFetchTransport,
) {
  const policy = options.scopePolicy ?? createExternalAgentScopePolicy();
  const allowedScopes = [...policy.oauthGrantScopes];
  return [
    jwt(),
    mcp({
      resource: options.resource,
      resources: [
        {
          identifier: options.resource,
          name: 'MemoFlow',
          allowedScopes,
        },
      ],
      loginPage: new URL('/auth/external-agent', options.webOrigin).href,
      consentPage: new URL('/auth/external-agent', options.webOrigin).href,
      scopes: allowedScopes,
      grantTypes: ['authorization_code', 'refresh_token'],
      accessTokenExpiresIn: 600,
      refreshTokenExpiresIn: 30 * 86400,
      refreshTokenReuseInterval: 30,
      allowDynamicClientRegistration: false,
      allowUnauthenticatedClientRegistration: false,
      ...lifecycle,
    }),
    cimd({
      fetchClientMetadataResource: cimdFetch ?? fetchClientMetadataResource,
      metadataProfile: 'mcp-2026-07-28',
      isMetadataDocumentUrlAllowed: (url) => options.allowedClientIds.includes(url),
    }),
  ];
}
