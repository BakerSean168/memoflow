/**
 * Ported from pingdotgg/t3code (MIT, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
 * apps/server/src/mcp/McpGateway.ts, McpClientOAuth.ts, McpGatewayHttp.ts, mcpGatewayPolicy.ts
 */
import { createHash, randomBytes } from 'node:crypto';
import type {
  AgentToolsSettingsSnapshot,
  McpGatewayServer,
  McpGatewayServers,
  McpHttpTransport,
  McpServerName,
  ResolvedMcpServer,
} from '@memoflow/ai-contracts';
import { mcpServerTransportSummary } from '@memoflow/ai-contracts';
import type { McpProviderSessionTools } from './mcp-session';
import { agentTools } from './resolve-agent-tools';
import { parseCredentialDestination } from './mcp-upstream-destination';

export const MCP_GATEWAY_PATH_PREFIX = '/mcp/up/';

export interface McpOAuthGrant {
  readonly server: string;
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly expiresAt?: number;
  readonly tokenEndpoint?: string;
  readonly clientId?: string;
  readonly clientSecret?: string;
}

interface PendingOAuthFlow {
  readonly server: string;
  readonly codeVerifier: string;
  readonly state: string;
  readonly redirectUri: string;
  readonly tokenEndpoint: string;
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly createdAt: number;
}

export interface McpGatewayUpstream {
  readonly name: McpServerName;
  readonly transport: McpHttpTransport;
}

interface ThreadBinding {
  readonly credentialId: string;
  readonly candidates: ReadonlyMap<string, McpGatewayUpstream>;
  readonly routed: ReadonlySet<string>;
  readonly signInRequired: Set<string>;
}

function base64Url(buf: Buffer): string {
  return buf.toString('base64url');
}

export class McpGatewayService {
  private readonly grants = new Map<string, McpOAuthGrant>();
  private readonly pendingFlows = new Map<string, PendingOAuthFlow>();
  private readonly bindings = new Map<string, ThreadBinding>();
  private readonly signInStatuses = new Map<string, McpGatewayServer['signIn']>();

  /** Discover OAuth metadata and start PKCE authorization flow for an HTTP MCP server. */
  async startSignIn(
    serverName: string,
    transport: McpHttpTransport,
    redirectUri = 'http://127.0.0.1:20220/mcp/oauth/callback',
  ): Promise<{ authorizationUrl: string }> {
    const targetUrl = parseCredentialDestination(transport.url);
    if (!targetUrl) {
      throw new Error(`Insecure or invalid destination for MCP server "${serverName}"`);
    }

    let authEndpoint = transport.oauth?.issuer
      ? `${transport.oauth.issuer.replace(/\/+$/u, '')}/authorize`
      : `${targetUrl.origin}/authorize`;
    let tokenEndpoint =
      transport.oauth?.tokenEndpoint ??
      (transport.oauth?.issuer
        ? `${transport.oauth.issuer.replace(/\/+$/u, '')}/token`
        : `${targetUrl.origin}/token`);

    try {
      const wellKnownUrl = new URL('/.well-known/oauth-authorization-server', targetUrl.origin);
      const res = await fetch(wellKnownUrl.toString(), { signal: AbortSignal.timeout(5_000) });
      if (res.ok) {
        const meta = (await res.json()) as {
          authorization_endpoint?: string;
          token_endpoint?: string;
        };
        if (meta.authorization_endpoint) authEndpoint = meta.authorization_endpoint;
        if (meta.token_endpoint && !transport.oauth?.tokenEndpoint) {
          tokenEndpoint = meta.token_endpoint;
        }
      }
    } catch {
      // Fallback to standard endpoints when metadata discovery is unavailable.
    }

    const codeVerifier = base64Url(randomBytes(32));
    const codeChallenge = base64Url(createHash('sha256').update(codeVerifier).digest());
    const state = base64Url(randomBytes(16));
    const clientId = transport.oauth?.clientId ?? 'memoflow-desktop';
    const clientSecret = transport.oauth?.clientSecret?.value || undefined;

    this.pendingFlows.set(serverName, {
      server: serverName,
      codeVerifier,
      state,
      redirectUri,
      tokenEndpoint,
      clientId,
      ...(clientSecret ? { clientSecret } : {}),
      createdAt: Date.now(),
    });

    const url = new URL(authEndpoint);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('code_challenge', codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('state', state);

    return { authorizationUrl: url.toString() };
  }

  async completeSignIn(serverName: string, callbackUrl: string): Promise<void> {
    const flow = this.pendingFlows.get(serverName);
    if (!flow) {
      throw new Error(`No pending OAuth sign-in for "${serverName}"`);
    }
    const parsed = new URL(callbackUrl);
    const code = parsed.searchParams.get('code');
    const state = parsed.searchParams.get('state');
    if (!code || (state && state !== flow.state)) {
      throw new Error('Invalid OAuth callback URL or state mismatch');
    }

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: flow.redirectUri,
      client_id: flow.clientId,
      code_verifier: flow.codeVerifier,
      ...(flow.clientSecret ? { client_secret: flow.clientSecret } : {}),
    });

    const res = await fetch(flow.tokenEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      throw new Error(`Token exchange failed (${res.status})`);
    }
    const tokenPayload = (await res.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };
    if (!tokenPayload.access_token) {
      throw new Error('Token response missing access_token');
    }

    this.grants.set(serverName, {
      server: serverName,
      accessToken: tokenPayload.access_token,
      ...(tokenPayload.refresh_token ? { refreshToken: tokenPayload.refresh_token } : {}),
      ...(typeof tokenPayload.expires_in === 'number'
        ? { expiresAt: Date.now() + tokenPayload.expires_in * 1000 }
        : {}),
      tokenEndpoint: flow.tokenEndpoint,
      clientId: flow.clientId,
      ...(flow.clientSecret ? { clientSecret: flow.clientSecret } : {}),
    });
    this.signInStatuses.set(serverName, 'signed-in');
    this.pendingFlows.delete(serverName);
    for (const binding of this.bindings.values()) {
      binding.signInRequired.delete(serverName);
    }
  }

  signOut(serverName: string): void {
    this.grants.delete(serverName);
    this.pendingFlows.delete(serverName);
    this.signInStatuses.delete(serverName);
    for (const binding of this.bindings.values()) {
      if (binding.routed.has(serverName)) {
        binding.signInRequired.add(serverName);
      }
    }
  }

  hasGrant(serverName: string): boolean {
    const grant = this.grants.get(serverName);
    if (!grant) return false;
    if (grant.expiresAt && grant.expiresAt <= Date.now()) return false;
    return true;
  }

  getGrantToken(serverName: string): string | undefined {
    return this.hasGrant(serverName) ? this.grants.get(serverName)?.accessToken : undefined;
  }

  listGatewayServers(settings: AgentToolsSettingsSnapshot): McpGatewayServers {
    const servers: McpGatewayServer[] = Object.entries(settings.mcpServers)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, config]) => {
        const summary = mcpServerTransportSummary(config.transport);
        let unavailable: McpGatewayServer['unavailable'];
        if (!settings.mcpGatewayEnabled) unavailable = 'labs-off';
        else if (!config.enabled) unavailable = 'turned-off';
        else if (config.transport.type === 'stdio') unavailable = 'runs-locally';
        else if (!parseCredentialDestination(config.transport.url)) unavailable = 'insecure-address';

        const signIn: McpGatewayServer['signIn'] =
          config.transport.type === 'stdio'
            ? 'no-sign-in'
            : this.hasGrant(name)
              ? 'signed-in'
              : (this.signInStatuses.get(name) ?? 'no-sign-in');

        return {
          name,
          summary,
          ...(unavailable ? { unavailable } : {}),
          signIn,
        };
      });
    return { enabled: settings.mcpGatewayEnabled, servers };
  }

  routeSessionTools(input: {
    enabled: boolean;
    conversationId: string;
    credentialId: string;
    endpoint: string;
    authorizationHeader: string;
    tools: McpProviderSessionTools;
  }): McpProviderSessionTools {
    if (!input.enabled) {
      this.bindings.delete(input.conversationId);
      return input.tools;
    }

    const candidates = new Map<string, McpGatewayUpstream>();
    const routed = new Set<string>();
    const baseEndpoint = input.endpoint.replace(/\/mcp\/?$/u, '');

    const nextServers: ResolvedMcpServer[] = input.tools.servers.map((server) => {
      if (
        server.transport.type === 'http' &&
        parseCredentialDestination(server.transport.url) !== undefined
      ) {
        candidates.set(server.name, { name: server.name, transport: server.transport });
        if (this.hasGrant(server.name)) {
          routed.add(server.name);
          return {
            name: server.name,
            transport: {
              type: 'http',
              url: `${baseEndpoint}${MCP_GATEWAY_PATH_PREFIX}${encodeURIComponent(server.name)}`,
              headers: [
                {
                  name: 'Authorization',
                  value: input.authorizationHeader,
                  sensitive: true,
                },
              ],
            },
          };
        }
      }
      return server;
    });

    this.bindings.set(input.conversationId, {
      credentialId: input.credentialId,
      candidates,
      routed,
      signInRequired: new Set(),
    });

    return agentTools(
      nextServers,
      input.tools.disabledSkills,
      input.tools.disabledAgentMcpServers,
    );
  }

  forgetConversation(conversationId: string): void {
    this.bindings.delete(conversationId);
  }

  signInRequired(conversationId: string, serverName: string): boolean {
    return this.bindings.get(conversationId)?.signInRequired.has(serverName) ?? false;
  }

  policyChanged(): void {
    this.bindings.clear();
  }
}
