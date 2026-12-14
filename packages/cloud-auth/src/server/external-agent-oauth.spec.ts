import { createExternalAgentScopePolicy } from '@memoflow/agent-gateway';
import { describe, expect, it, vi } from 'vitest';
import { memoryAdapter, type MemoryDB } from 'better-auth/adapters/memory';
import { createCloudAuth } from './cloud-auth';
import { createExternalAgentOAuth } from './external-agent-oauth';

const issuer = 'https://api.memo.test/api/auth';
const resource = 'https://api.memo.test/mcp';

describe('production external-agent OAuth composition', () => {
  it('lists only live connections without a page cap (audit 11)', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const oauth = createExternalAgentOAuth(
      {
        db: {
          externalAgentConnection: { findMany },
          oauthClient: { findMany: vi.fn().mockResolvedValue([]) },
          oauthConsent: { findMany: vi.fn().mockResolvedValue([]) },
        },
        bounded: (run: () => unknown) => run(),
      } as never,
      {
        resource,
        webOrigin: 'https://app.memo.test',
        allowedClientIds: [],
        accountIsActive: async () => true,
      } as never,
      async () => false,
    );
    await oauth.list('identity-a');
    const query = findMany.mock.calls[0][0];
    expect(query.where).toMatchObject({ userId: 'identity-a', revokedAt: null });
    expect(query.where.expiresAt.gt).toBeInstanceOf(Date);
    expect(query).not.toHaveProperty('take');
  });
  it('publishes resource-bound discovery with PKCE and CIMD, keeping DCR closed', async () => {
    const memory: MemoryDB = Object.fromEntries(
      [
        'cloudAuthUser',
        'cloudAuthSession',
        'cloudAuthProviderAccount',
        'cloudAuthVerification',
        'cloudAuthDeviceCode',
        'jwks',
        'oauthClient',
        'oauthResource',
        'oauthClientResource',
        'oauthAccessToken',
        'oauthRefreshToken',
        'oauthConsent',
        'oauthClientAssertion',
      ].map((name) => [name, []]),
    );
    const auth = createCloudAuth(
      {
        database: {} as never,
        baseUrl: issuer,
        secret: 'oauth-fixture-only-secret-at-least-thirty-two-characters',
        deviceVerificationUrl: 'https://app.memo.test/auth/device',
        trustedOrigins: ['https://app.memo.test'],
        userProvisioner: { provision: vi.fn() },
        emailDelivery: { send: vi.fn() },
        externalAgents: {
          resource,
          webOrigin: 'https://app.memo.test',
          allowedClientIds: ['https://chatgpt.com/oauth/codex/client.json'],
          accountIsActive: async () => true,
        },
      },
      { database: memoryAdapter(memory) },
    );
    const response = await auth.handler(
      new Request('https://api.memo.test/.well-known/oauth-authorization-server/api/auth'),
    );
    expect(response.status).toBe(200);
    const metadata = await response.json();
    expect(metadata).toMatchObject({
      issuer,
      authorization_endpoint: `${issuer}/oauth2/authorize`,
      token_endpoint: `${issuer}/oauth2/token`,
      code_challenge_methods_supported: ['S256'],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
    expect(metadata.registration_endpoint).toBeUndefined();
    const protectedResource = await auth.handler(
      new Request('https://api.memo.test/.well-known/oauth-protected-resource/mcp'),
    );
    expect(protectedResource.status).toBe(200);
    expect(await protectedResource.json()).toMatchObject({
      resource,
      authorization_servers: [issuer],
      scopes_supported: [
        'goals:read',
        'tasks:read',
        'routines:read',
        'notifications:read',
        'schedules:read',
        'labels:read',
        'relations:read',
        'ai:read',
      ],
    });
  });

  it.each([false, true])(
    'advertises only enabled writes with routineWriteEnabled=%s',
    async (routineWriteEnabled) => {
      const memory: MemoryDB = Object.fromEntries(
        [
          'cloudAuthUser',
          'cloudAuthSession',
          'cloudAuthProviderAccount',
          'cloudAuthVerification',
          'cloudAuthDeviceCode',
          'jwks',
          'oauthClient',
          'oauthResource',
          'oauthClientResource',
          'oauthAccessToken',
          'oauthRefreshToken',
          'oauthConsent',
          'oauthClientAssertion',
        ].map((name) => [name, []]),
      );
      const auth = createCloudAuth(
        {
          database: {} as never,
          baseUrl: issuer,
          secret: 'oauth-fixture-only-secret-at-least-thirty-two-characters',
          deviceVerificationUrl: 'https://app.memo.test/auth/device',
          trustedOrigins: ['https://app.memo.test'],
          userProvisioner: { provision: vi.fn() },
          emailDelivery: { send: vi.fn() },
          externalAgents: {
            resource,
            webOrigin: 'https://app.memo.test',
            allowedClientIds: ['https://chatgpt.com/oauth/codex/client.json'],
            accountIsActive: async () => true,
            scopePolicy: createExternalAgentScopePolicy({
              writeEnabled: true,
              oauthWriteEnabled: true,
              routineWriteEnabled,
            }),
          },
        },
        { database: memoryAdapter(memory) },
      );
      const protectedResource = await auth.handler(
        new Request('https://api.memo.test/.well-known/oauth-protected-resource/mcp'),
      );
      expect(await protectedResource.json()).toMatchObject({
        scopes_supported: [
          'goals:read',
          'tasks:read',
          'routines:read',
          'notifications:read',
          'schedules:read',
          'labels:read',
          'relations:read',
          'ai:read',
          'goals:write',
          'tasks:write',
          ...(routineWriteEnabled ? ['routines:write'] : []),
          'notifications:write',
          'schedules:write',
        ],
      });
    },
  );
});
