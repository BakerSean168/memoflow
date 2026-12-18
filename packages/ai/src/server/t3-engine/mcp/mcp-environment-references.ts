/**
 * Ported from pingdotgg/t3code (MIT, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
 * apps/server/src/mcp/mcpEnvironmentReferences.ts
 */
import type { McpServerVariable, ResolvedMcpServer } from '@memoflow/ai-contracts';

// `${NAME}` and `${NAME:-default}` as in Claude Code's .mcp.json, and `${env:NAME}` as in Cursor's.
export const REFERENCE = /\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

const serverValues = (server: ResolvedMcpServer): ReadonlyArray<string> =>
  server.transport.type === 'stdio'
    ? [
        server.transport.command,
        ...server.transport.args,
        ...server.transport.env.map((v) => v.value),
      ]
    : [
        server.transport.url,
        ...server.transport.headers.map((v) => v.value),
        ...(server.transport.oauth === undefined
          ? []
          : [server.transport.oauth.clientId, server.transport.oauth.clientSecret?.value ?? '']),
      ];

export function environmentReferenceNames(servers: ReadonlyArray<ResolvedMcpServer>) {
  const names = new Set<string>();
  for (const server of servers) {
    for (const value of serverValues(server)) {
      for (const match of value.matchAll(REFERENCE)) names.add(match[1]!);
    }
  }
  return [...names];
}

export function expandEnvironmentReferences(
  servers: ReadonlyArray<ResolvedMcpServer>,
  lookup: (name: string) => string | undefined,
): { readonly servers: ReadonlyArray<ResolvedMcpServer>; readonly missing: ReadonlyArray<string> } {
  const missing: string[] = [];
  const expanded = servers.flatMap((server): ReadonlyArray<ResolvedMcpServer> => {
    const unset = new Set<string>();
    const expand = (value: string) =>
      value.replace(REFERENCE, (_match, name: string, fallback: string | undefined) => {
        const variable = lookup(name);
        if (fallback !== undefined)
          return variable === undefined || variable === '' ? fallback : variable;
        if (variable === undefined) unset.add(name);
        return variable ?? '';
      });
    const variables = (list: ReadonlyArray<McpServerVariable>) =>
      list.map((variable) => ({ ...variable, value: expand(variable.value) }));
    const transport =
      server.transport.type === 'stdio'
        ? {
            ...server.transport,
            command: expand(server.transport.command),
            args: server.transport.args.map(expand),
            env: variables(server.transport.env),
          }
        : {
            ...server.transport,
            url: expand(server.transport.url),
            headers: variables(server.transport.headers),
            ...(server.transport.oauth === undefined
              ? {}
              : {
                  oauth: {
                    ...server.transport.oauth,
                    clientId: expand(server.transport.oauth.clientId),
                    ...(server.transport.oauth.clientSecret === undefined
                      ? {}
                      : {
                          clientSecret: {
                            ...server.transport.oauth.clientSecret,
                            value: expand(server.transport.oauth.clientSecret.value),
                          },
                        }),
                  },
                }),
          };
    if (unset.size > 0) {
      missing.push(...[...unset].map((name) => `${server.name} ${name}`));
      return [];
    }
    return [{ ...server, transport }];
  });
  return { servers: expanded, missing };
}
