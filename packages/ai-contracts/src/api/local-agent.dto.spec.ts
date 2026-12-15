import { describe, expect, it } from 'vitest';
import {
  LocalAgentWriteScopeSchema,
  LocalAgentConnectionInputSchema,
  LocalMcpClientCreateSchema,
  LocalMcpClientSchema,
} from './local-agent.dto';

describe('Local MCP client contracts', () => {
  it('accepts every published write scope offered by Settings', () => {
    const writeScopes = [...LocalAgentWriteScopeSchema.options];
    expect(writeScopes.length).toBeGreaterThan(4);
    expect(LocalMcpClientCreateSchema.parse({ name: 'All scopes', writeScopes })).toEqual({
      name: 'All scopes',
      writeScopes,
    });
    expect(
      LocalMcpClientSchema.parse({
        id: 'client-1',
        name: 'All scopes',
        writeScopes,
        tokenPrefix: 'mf_prefix',
        createdAt: 1,
        revokedAt: null,
      }).writeScopes,
    ).toEqual(writeScopes);
  });
});

describe('Windows WSL Agent configuration', () => {
  const profile = {
    driver: 'dsh',
    name: 'DSH WSL',
    enabled: true,
    executablePath: '/home/test/bin/dsh',
    homePath: '/home/test/.dsh',
    wslDistribution: 'Ubuntu-24.04',
  };
  it('allows explicit Linux paths for DSH and Codex only', () => {
    expect(LocalAgentConnectionInputSchema.safeParse(profile).success).toBe(true);
    expect(LocalAgentConnectionInputSchema.safeParse({ ...profile, driver: 'codex' }).success).toBe(
      true,
    );
    expect(LocalAgentConnectionInputSchema.safeParse({ ...profile, driver: 'pi' }).success).toBe(
      false,
    );
    expect(
      LocalAgentConnectionInputSchema.safeParse({ ...profile, executablePath: 'codex.exe' })
        .success,
    ).toBe(false);
    expect(
      LocalAgentConnectionInputSchema.safeParse({ ...profile, homePath: undefined }).success,
    ).toBe(false);
    expect(
      LocalAgentConnectionInputSchema.safeParse({ ...profile, wslDistribution: '--exec' }).success,
    ).toBe(false);
  });
});
