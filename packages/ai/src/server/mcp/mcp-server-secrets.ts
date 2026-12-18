/**
 * Ported from pingdotgg/t3code (MIT, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
 * apps/server/src/mcpServerSecrets.ts
 */
import type {
  AgentToolsSettingsSnapshot,
  McpServerConfig,
  McpServerOAuth,
  McpServerVariable,
} from '@memoflow/ai-contracts';

export interface McpSecretStorePort {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

const encode = (value: string) => Buffer.from(value, 'utf8').toString('base64url');

type VariableKind = 'env' | 'header' | 'oauth';

function mcpServerSecretName(server: string, variableKind: VariableKind, variable: string): string {
  return `mcp-env-${encode(server)}-${variableKind}-${encode(variable)}`;
}

type OAuthClientSecret = NonNullable<McpServerOAuth['clientSecret']>;

const oauthSecretVariable = (secret: OAuthClientSecret): McpServerVariable => ({
  name: 'clientSecret',
  value: secret.value,
  sensitive: secret.sensitive,
  ...(secret.valueRedacted === undefined ? {} : { valueRedacted: secret.valueRedacted }),
  ...(secret.storedAs === undefined
    ? {}
    : { storedAs: { server: secret.storedAs.server, variable: 'clientSecret' } }),
});

const oauthSecretOf = (variable: McpServerVariable): OAuthClientSecret => ({
  value: variable.value,
  sensitive: variable.sensitive,
  ...(variable.valueRedacted === undefined ? {} : { valueRedacted: variable.valueRedacted }),
  ...(variable.storedAs === undefined ? {} : { storedAs: { server: variable.storedAs.server } }),
});

interface VariableSite {
  readonly server: string;
  readonly variableKind: VariableKind;
  readonly variable: McpServerVariable;
}

function variablesOf(
  entry: McpServerConfig,
): ReadonlyArray<{ readonly kind: VariableKind; readonly variable: McpServerVariable }> {
  const { transport } = entry;
  if (transport.type === 'stdio') {
    return transport.env.map((variable) => ({ kind: 'env', variable }));
  }
  const secret = transport.oauth?.clientSecret;
  return [
    ...transport.headers.map((variable) => ({ kind: 'header' as const, variable })),
    ...(secret === undefined
      ? []
      : [{ kind: 'oauth' as const, variable: oauthSecretVariable(secret) }]),
  ];
}

function* variableSites(settings: AgentToolsSettingsSnapshot): Generator<VariableSite> {
  for (const [server, entry] of Object.entries(settings.mcpServers)) {
    for (const { kind, variable } of variablesOf(entry)) {
      yield { server, variableKind: kind, variable };
    }
  }
}

const siteSecretName = (site: VariableSite) =>
  mcpServerSecretName(site.server, site.variableKind, site.variable.name);

function mapVariables(
  settings: AgentToolsSettingsSnapshot,
  map: (site: VariableSite) => McpServerVariable,
): AgentToolsSettingsSnapshot {
  const nextServers: Record<string, McpServerConfig> = {};
  let changed = false;
  for (const [server, entry] of Object.entries(settings.mcpServers)) {
    const { transport } = entry;
    if (transport.type === 'stdio') {
      if (transport.env.length === 0) {
        nextServers[server] = entry;
        continue;
      }
      changed = true;
      nextServers[server] = {
        ...entry,
        transport: {
          ...transport,
          env: transport.env.map((variable) => map({ server, variableKind: 'env', variable })),
        },
      };
    } else {
      const secret = transport.oauth?.clientSecret;
      if (transport.headers.length === 0 && secret === undefined) {
        nextServers[server] = entry;
        continue;
      }
      changed = true;
      nextServers[server] = {
        ...entry,
        transport: {
          ...transport,
          headers: transport.headers.map((variable) =>
            map({ server, variableKind: 'header', variable }),
          ),
          ...(secret === undefined
            ? {}
            : {
                oauth: {
                  ...transport.oauth!,
                  clientSecret: oauthSecretOf(
                    map({ server, variableKind: 'oauth', variable: oauthSecretVariable(secret) }),
                  ),
                },
              }),
        },
      };
    }
  }
  return changed ? { ...settings, mcpServers: nextServers } : settings;
}

/** Strip plaintext sensitive values and mark them redacted for persistence/wire. */
export function redactMcpSecrets(
  settings: AgentToolsSettingsSnapshot,
): AgentToolsSettingsSnapshot {
  return mapVariables(settings, ({ variable }) => {
    if (!variable.sensitive) {
      const { valueRedacted: _r, storedAs: _s, ...clean } = variable;
      return clean;
    }
    return {
      name: variable.name,
      value: '',
      sensitive: true,
      valueRedacted: true,
    };
  });
}

/** Fill redacted sensitive values from the host secret store for runtime injection. */
export async function materializeMcpSecrets(
  settings: AgentToolsSettingsSnapshot,
  store: McpSecretStorePort,
  options?: { readonly requireEnabledSecrets?: boolean },
): Promise<AgentToolsSettingsSnapshot> {
  const resolved = new Map<string, string>();
  for (const site of variableSites(settings)) {
    if (!site.variable.sensitive) continue;
    const key = siteSecretName(site);
    if (!resolved.has(key)) {
      const secret = await store.get(key);
      if (secret !== undefined) resolved.set(key, secret);
    }
    if (
      options?.requireEnabledSecrets &&
      settings.mcpServers[site.server]?.enabled &&
      site.variable.valueRedacted &&
      !resolved.has(key)
    ) {
      throw new Error(
        `Missing stored secret for enabled MCP server "${site.server}" variable "${site.variable.name}"`,
      );
    }
  }
  return mapVariables(settings, (site) => {
    if (!site.variable.sensitive) return site.variable;
    const val = resolved.get(siteSecretName(site));
    if (val === undefined) return site.variable;
    return { ...site.variable, value: val, valueRedacted: false };
  });
}

/** Persist new/updated secrets and delete removed ones when settings change. */
export async function commitMcpSecretChanges(
  previous: AgentToolsSettingsSnapshot,
  incoming: AgentToolsSettingsSnapshot,
  store: McpSecretStorePort,
): Promise<AgentToolsSettingsSnapshot> {
  const prevKeys = new Set<string>();
  for (const site of variableSites(previous)) {
    if (site.variable.sensitive) prevKeys.add(siteSecretName(site));
  }

  const nextKeys = new Set<string>();
  for (const site of variableSites(incoming)) {
    if (!site.variable.sensitive) continue;
    const targetKey = siteSecretName(site);
    nextKeys.add(targetKey);

    if (site.variable.valueRedacted && site.variable.value === '') {
      // Carry forward from storedAs (rename) or existing key.
      const sourceKey = site.variable.storedAs
        ? mcpServerSecretName(
            site.variable.storedAs.server,
            site.variableKind,
            site.variable.storedAs.variable,
          )
        : targetKey;
      if (sourceKey !== targetKey) {
        const oldVal = await store.get(sourceKey);
        if (oldVal !== undefined) await store.set(targetKey, oldVal);
      }
    } else if (site.variable.value !== '') {
      await store.set(targetKey, site.variable.value);
    }
  }

  for (const oldKey of prevKeys) {
    if (!nextKeys.has(oldKey)) {
      await store.delete(oldKey);
    }
  }

  return redactMcpSecrets(incoming);
}
