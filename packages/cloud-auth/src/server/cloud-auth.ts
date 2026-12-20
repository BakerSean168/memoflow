import { desktopSignInPlugin } from './desktop-sign-in.js';
import { randomUUID } from 'node:crypto';
import { accountSecurityPlugin } from './account-security.js';
import type { PrismaClient } from '@memoflow/database';
import { IdentityId } from '@memoflow/utils/domain';
import { prismaAdapter } from 'better-auth/adapters/prisma';
import { betterAuth, type BetterAuthOptions } from 'better-auth';
import { fromNodeHeaders, toNodeHandler } from 'better-auth/node';
import { bearer } from 'better-auth/plugins';
import { deviceAuthorization } from 'better-auth/plugins/device-authorization';
import { verifyJwsAccessToken } from 'better-auth/oauth2';
import type { CimdFetchTransport, ExternalAgentOAuthOptions } from './external-agent-provider';
import { createExternalAgentOAuth, type VerifiedOAuthPrincipal } from './external-agent-oauth';
import { createOAuthStore } from './oauth-store';
import type { RequestHandler } from 'express';
import type { IncomingHttpHeaders } from 'node:http';
import type { CloudAuthEmailDelivery } from './email-delivery.js';
import { verifyCloudPassword } from './password-compatibility.js';
import { hasBrowserSessionCookie, readExpectedIdentityHeader } from './expected-identity.js';

const DESKTOP_DEVICE_CLIENT_ID = 'memoflow-desktop';

export interface CloudPrincipal {
  readonly identityId: string;
  readonly sessionId: string;
  readonly email: string;
  readonly emailVerified: boolean;
}

export interface CloudSessionCapability {
  resolvePrincipal(headers: Headers): Promise<CloudPrincipal | null>;
  resolveNodePrincipal(headers: IncomingHttpHeaders): Promise<CloudPrincipal | null>;
}

interface CloudUserProvisioner {
  provision(input: {
    readonly identityId: string;
    readonly email: string;
    readonly name: string;
    readonly emailVerified: boolean;
  }): Promise<void>;
}

interface CloudAuthOptions {
  readonly externalAgents?: ExternalAgentOAuthOptions;
  readonly database: PrismaClient;
  readonly secret: string;
  readonly baseUrl: string;
  readonly deviceVerificationUrl: string;
  readonly trustedOrigins: readonly string[];
  readonly github?: {
    readonly clientId: string;
    readonly clientSecret: string;
    readonly redirectURI?: string;
  };
  readonly userProvisioner: CloudUserProvisioner;
  readonly emailDelivery: CloudAuthEmailDelivery;
  /**
   * Whether a verified email is required before sign-in (Better Auth
   * `requireEmailVerification` + `sendOnSignUp`). Defaults to `true` to keep the
   * historical behavior for callers that do not opt in; the API passes
   * `AUTH_REQUIRE_EMAIL_VERIFICATION` (default off) so new sign-ups can use the
   * app immediately. When off, no verification email is sent on sign-up, but a
   * user can still verify later via the retained verification endpoints.
   */
  readonly requireEmailVerification?: boolean;
  readonly closureChecker?: (identityId: string) => Promise<boolean>;
  readonly rateLimit?: {
    readonly enabled?: boolean;
    readonly customRules?: Readonly<
      Record<string, { readonly window: number; readonly max: number }>
    >;
  };
}

interface CloudAuth extends CloudSessionCapability {
  readonly externalAgents?: Pick<
    ReturnType<typeof createExternalAgentOAuth>,
    'list' | 'revoke' | 'consumeReadQuota'
  > & {
    authenticate(authorization: string | undefined): Promise<VerifiedOAuthPrincipal | null>;
  };
  readonly handler: (request: Request) => Promise<Response>;
  readonly expressHandler: RequestHandler;
  resolvePrincipal(headers: Headers): Promise<CloudPrincipal | null>;
  resolveNodePrincipal(headers: IncomingHttpHeaders): Promise<CloudPrincipal | null>;
  cleanupExpiredDeviceCodes(now?: Date): Promise<number>;
  revokeAllSessions(identityId: string): Promise<{ revokedSessions: number }>;
}

interface CloudAuthDependencies {
  /** Opaque test/internal adapter override; Better Auth types stay implementation-private. */
  readonly database?: unknown;
  /** Test/internal transport override for the CIMD metadata document fetch. */
  readonly cimdFetch?: CimdFetchTransport;
}

export function createCloudAuth(
  options: CloudAuthOptions,
  dependencies: CloudAuthDependencies = {},
): CloudAuth {
  const oauthStore = createOAuthStore(options.database);
  const requireEmailVerification = options.requireEmailVerification ?? true;
  const authBasePath = new URL(options.baseUrl).pathname.replace(/\/+$/, '');
  async function isClosureBlocked(identityId: string): Promise<boolean> {
    if (options.closureChecker && (await options.closureChecker(identityId))) {
      return true;
    }
    if (typeof options.database.cloudAuthUser?.findUnique === 'function') {
      const user = await options.database.cloudAuthUser.findUnique({
        where: { id: identityId },
        select: { disabledAt: true },
      });
      if (user && user.disabledAt !== null) {
        return true;
      }
    }
    return false;
  }

  // Audit-only session lookup; assigned after the provider instance exists so
  // the consent endpoint can attribute a denied grant without a token subject.
  let resolveSessionIdentity: (request: Request) => Promise<string | null> = async () => null;
  const externalAgents = options.externalAgents
    ? createExternalAgentOAuth(
        oauthStore,
        options.externalAgents,
        isClosureBlocked,
        dependencies.cimdFetch,
        (request) => resolveSessionIdentity(request),
      )
    : undefined;
  const databaseOverride = dependencies.database as BetterAuthOptions['database'] | undefined;
  const auth = betterAuth({
    appName: 'MemoFlow',
    disabledPaths: ['/change-email', '/change-password'],
    baseURL: options.baseUrl,
    secret: options.secret,
    trustedOrigins: [...options.trustedOrigins],
    database:
      databaseOverride ??
      prismaAdapter(oauthStore.db, {
        provider: 'postgresql',
        transaction: true,
      }),
    advanced: {
      ipAddress: {
        // MemoFlow is deployed behind reverse proxies (Nginx/Caddy). Better Auth
        // uses the resolved client address for rate limiting and session metadata.
        ipAddressHeaders: ['x-forwarded-for', 'x-real-ip'],
      },
      database: {
        generateId: ({ model }) =>
          model === 'user' ? IdentityId.generate().toString() : randomUUID(),
      },
    },
    rateLimit: options.rateLimit,
    user: {
      modelName: 'cloudAuthUser',
      changeEmail: { enabled: true, updateEmailWithoutVerification: false },
    },
    session: { modelName: 'cloudAuthSession' },
    account: { modelName: 'cloudAuthProviderAccount' },
    verification: { modelName: 'cloudAuthVerification' },
    emailAndPassword: {
      enabled: true,
      requireEmailVerification,
      password: {
        verify: verifyCloudPassword,
      },
      sendResetPassword: async ({ user, url }) => {
        await options.emailDelivery.send({
          kind: 'password-reset',
          email: user.email,
          url,
        });
      },
    },
    emailVerification: {
      // Only email a verification link on sign-up when verification is required;
      // an optional verification entry (resend) stays available without blocking
      // sign-in or normal usage.
      sendOnSignUp: requireEmailVerification,
      async afterEmailVerification(user, request) {
        // Better Auth has verified this signed token before invoking the hook.
        const token = request && new URL(request.url).searchParams.get('token');
        if (!token) return;
        const payload = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as {
          email?: string;
          updateTo?: string;
        };
        if (payload.updateTo === user.email && payload.email && payload.email !== user.email) {
          await options.emailDelivery.send({
            kind: 'email-changed',
            email: payload.email,
            url: options.baseUrl,
          });
        }
      },
      sendVerificationEmail: async ({ user, url }) => {
        await options.emailDelivery.send({
          kind: 'email-verification',
          email: user.email,
          url,
        });
      },
    },
    socialProviders: options.github
      ? {
          github: {
            clientId: options.github.clientId,
            clientSecret: options.github.clientSecret,
            redirectURI: options.github.redirectURI,
          },
        }
      : undefined,
    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            try {
              await options.userProvisioner.provision({
                identityId: user.id,
                email: user.email,
                name: user.name,
                emailVerified: user.emailVerified,
              });
            } catch (error) {
              await options.database.cloudAuthUser.delete({ where: { id: user.id } });
              throw error;
            }
          },
        },
        update: {
          after: async (user) => {
            await options.userProvisioner.provision({
              identityId: user.id,
              email: user.email,
              name: user.name,
              emailVerified: user.emailVerified,
            });
          },
        },
      },
      session: {
        create: {
          before: async (session) => {
            if (await isClosureBlocked(session.userId)) {
              throw new Error('Account closure in progress or completed');
            }
          },
        },
      },
    },
    plugins: [
      bearer(),
      desktopSignInPlugin(),
      accountSecurityPlugin(options.database, options.emailDelivery, options.secret),
      deviceAuthorization({
        expiresIn: '10m',
        interval: '5s',
        verificationUri: options.deviceVerificationUrl,
        validateClient: (clientId) =>
          clientId === DESKTOP_DEVICE_CLIENT_ID || clientId === 'memoflow-mobile',
        schema: {
          deviceCode: { modelName: 'cloudAuthDeviceCode' },
        },
      }),
      ...(externalAgents?.plugins ?? []),
    ],
  });
  resolveSessionIdentity = async (request) => {
    const session = await auth.api.getSession({ headers: request.headers });
    return session?.user.id ?? null;
  };

  const rawHandler = auth.handler;

  const resolvePrincipal = async (headers: Headers): Promise<CloudPrincipal | null> => {
    const resolved = await auth.api.getSession({ headers });
    if (!resolved) return null;
    if (await isClosureBlocked(resolved.user.id)) return null;

    return {
      identityId: resolved.user.id,
      sessionId: resolved.session.id,
      email: resolved.user.email,
      emailVerified: resolved.user.emailVerified,
    };
  };

  const resolveNodePrincipal = async (
    headers: IncomingHttpHeaders,
  ): Promise<CloudPrincipal | null> => {
    const resolved = await auth.api.getSession({ headers: fromNodeHeaders(headers) });
    if (!resolved) return null;
    if (await isClosureBlocked(resolved.user.id)) return null;

    return {
      identityId: resolved.user.id,
      sessionId: resolved.session.id,
      email: resolved.user.email,
      emailVerified: resolved.user.emailVerified,
    };
  };

  const requiresBrowserExpectedIdentity = (pathname: string): boolean =>
    pathname === `${authBasePath}/sign-out` ||
    pathname.startsWith(`${authBasePath}/account-security/`);

  /**
   * A browser tab that stayed on the previous account must never drive the
   * cookie session now owned by another account. Bearer clients (desktop) have
   * no cookie session and keep their existing single-identity lane.
   */
  const checkBrowserExpectedIdentity = async (request: Request): Promise<Response | null> => {
    if (!hasBrowserSessionCookie(request.headers.get('cookie'))) return null;
    if (!requiresBrowserExpectedIdentity(new URL(request.url).pathname)) return null;
    const session = await auth.api
      .getSession({
        headers: request.headers,
        query: { disableCookieCache: true },
      })
      .catch(() => null);
    if (!session) return null;
    if (readExpectedIdentityHeader(request.headers) === session.user.id) return null;
    return new Response(
      JSON.stringify({
        code: 'CONFLICT',
        message: '账号已在其他页面切换，请刷新后重试',
      }),
      {
        status: 409,
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
      },
    );
  };

  const checkRequestAccess = async (headers: Headers, body?: unknown): Promise<Response | null> => {
    // 1. Check existing session in request headers (e.g. get-session, refresh, or session-authenticated calls)
    const resolved = await auth.api.getSession({ headers }).catch(() => null);
    let sessionUserId: string | null = resolved?.user?.id ?? null;
    if (!sessionUserId) {
      // Bearer-token sessions (not cookie): resolve via Authorization header
      const authz = headers.get('authorization') ?? headers.get('Authorization');
      const bearer = authz?.startsWith('Bearer ') ? authz.slice('Bearer '.length).trim() : null;
      if (bearer && options.database.cloudAuthSession) {
        const session = await options.database.cloudAuthSession
          .findFirst({ where: { token: bearer }, select: { userId: true } })
          .catch(() => null);
        if (session?.userId) sessionUserId = session.userId;
      }
    }
    if (sessionUserId && (await isClosureBlocked(sessionUserId))) {
      return new Response(
        JSON.stringify({
          error: 'Account closure in progress or completed',
          code: 'ACCOUNT_CLOSED',
        }),
        { status: 403, headers: { 'content-type': 'application/json' } },
      );
    }

    // 2. Check email/identifier in the body for email authentication calls.
    if (body && typeof body === 'object') {
      const email = 'email' in body && typeof body.email === 'string' ? body.email : undefined;
      const identifier =
        'identifier' in body && typeof body.identifier === 'string' ? body.identifier : undefined;
      const targetEmail = email || identifier;
      if (targetEmail) {
        if (options.database.cloudAuthUser) {
          const user = await options.database.cloudAuthUser.findFirst({
            where: { email: targetEmail.toLowerCase() },
            select: { id: true },
          });
          if (user && (await isClosureBlocked(user.id))) {
            return new Response(
              JSON.stringify({
                error: 'Account closure in progress or completed',
                code: 'ACCOUNT_CLOSED',
              }),
              { status: 403, headers: { 'content-type': 'application/json' } },
            );
          }
        }
      }
    }

    return null;
  };

  const handler = async (request: Request): Promise<Response> => {
    let body: unknown = undefined;
    if (request.method === 'POST' || request.method === 'PUT' || request.method === 'PATCH') {
      body = request.headers.get('content-type')?.includes('application/x-www-form-urlencoded')
        ? Object.fromEntries(await request.clone().formData())
        : await request
            .clone()
            .json()
            .catch(() => undefined);
    }
    const accessResponse = await checkRequestAccess(request.headers, body);
    if (accessResponse) {
      return accessResponse;
    }
    const identityResponse = await checkBrowserExpectedIdentity(request);
    if (identityResponse) {
      return identityResponse;
    }
    if (externalAgents) {
      await auth.$context;
      return externalAgents.handle(request, body, () => rawHandler(request));
    }
    return rawHandler(request);
  };

  return {
    handler,
    expressHandler: toNodeHandler(handler),
    externalAgents: externalAgents
      ? {
          list: externalAgents.list,
          revoke: externalAgents.revoke,
          consumeReadQuota: externalAgents.consumeReadQuota,
          async authenticate(authorization) {
            const token = /^Bearer ([^\s]+)$/i.exec(authorization ?? '')?.[1];
            if (!token || token.length > 16384) return null;
            const resource = options.externalAgents!.resource;
            const claims = await verifyJwsAccessToken(token, {
              jwksFetch: () => auth.api.getJwks(),
              jwksCacheKey: auth,
              verifyOptions: {
                issuer: options.baseUrl,
                audience: resource,
                requiredClaims: ['exp', 'iat', 'sub'],
              },
            }).catch(() => null);
            // This lane accepts bearer tokens only; sender-constrained tokens need
            // request-bound proof validation and a shared replay store.
            if (!claims || claims.cnf !== undefined) return null;
            return externalAgents.authenticateClaims(claims);
          },
        }
      : undefined,
    resolvePrincipal,
    resolveNodePrincipal,
    async cleanupExpiredDeviceCodes(now = new Date()) {
      const result = await options.database.cloudAuthDeviceCode.deleteMany({
        where: { expiresAt: { lt: now } },
      });
      return result.count;
    },
    async revokeAllSessions(identityId) {
      await externalAgents?.revoke(identityId);
      await options.database.externalAgentPat?.updateMany({
        where: { userId: identityId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      const sessionResult = await options.database.cloudAuthSession.deleteMany({
        where: { userId: identityId },
      });
      await options.database.cloudAuthDeviceCode.deleteMany({
        where: { userId: identityId },
      });
      return { revokedSessions: sessionResult.count };
    },
  };
}
