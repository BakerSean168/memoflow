import { describe, expect, it } from 'vitest';
import {
  createDefaultAgentProviderRegistry,
  createRegisteredAgentDriver,
} from '../drivers/agent-provider-registry';
import type { Driver } from './driver';
import { providerCredentialReference } from './provider-credential';
import {
  AgentProviderRegistry,
  AgentProviderRegistryError,
  BUILT_IN_AGENT_PROVIDER_KINDS,
  isBuiltInAgentProviderKind,
  type AgentProviderDefinition,
} from './provider-registry';

const stubDriver: Driver = {
  async probe() {
    return { status: 'ready', models: [] };
  },
  async *run() {},
  respond: () => false,
  cancel() {},
  close: async () => {},
};

function definition(overrides: Partial<AgentProviderDefinition> = {}): AgentProviderDefinition {
  return {
    kind: 'my-agent',
    displayName: 'My Agent',
    origin: 'custom',
    createDriver: () => stubDriver,
    ...overrides,
  };
}

function registryWith(...entries: AgentProviderDefinition[]): AgentProviderRegistry {
  const registry = new AgentProviderRegistry();
  for (const entry of entries) registry.register(entry);
  return registry;
}

describe('AgentProviderRegistry', () => {
  it('lists registered providers in registration order and gets them by kind', () => {
    const registry = registryWith(
      definition({ kind: 'first-agent', displayName: 'First' }),
      definition({ kind: 'second-agent', displayName: 'Second' }),
    );

    expect(registry.list().map((entry) => entry.kind)).toEqual(['first-agent', 'second-agent']);
    expect(registry.get('second-agent')?.displayName).toBe('Second');
    expect(registry.get('unknown-agent')).toBeUndefined();
    expect(registry.has('first-agent')).toBe(true);
  });

  it('refuses a duplicate kind instead of replacing it', () => {
    const registry = registryWith(definition({ kind: 'my-agent' }));

    expect(() => registry.register(definition({ kind: 'my-agent', displayName: 'Other' }))).toThrow(
      AgentProviderRegistryError,
    );
    expect(registry.get('my-agent')?.displayName).toBe('My Agent');
  });

  it('unregisters a kind and reports whether it existed', () => {
    const registry = registryWith(definition());

    expect(registry.unregister('my-agent')).toBe(true);
    expect(registry.unregister('my-agent')).toBe(false);
    expect(registry.has('my-agent')).toBe(false);
  });

  it('accepts a custom kind as the placeholder for user-added providers', () => {
    const registry = registryWith(definition({ kind: 'local-llm', origin: 'custom' }));

    expect(registry.get('local-llm')?.origin).toBe('custom');
  });

  it('refuses a custom provider that shadows a built-in kind', () => {
    expect(() => registryWith(definition({ kind: 'codex', origin: 'custom' }))).toThrow(
      AgentProviderRegistryError,
    );
  });

  it('rejects a kind that is not a provider slug', () => {
    expect(() => registryWith(definition({ kind: '1 agent!' }))).toThrow();
  });

  it('rejects a blank display name', () => {
    expect(() => registryWith(definition({ displayName: '   ' }))).toThrow();
  });

  it('stores a credential reference but no credential value', () => {
    const registry = registryWith(
      definition({
        credential: providerCredentialReference('vault-handle-1', 'My Agent key'),
      }),
    );

    expect(registry.get('my-agent')?.credential).toEqual({
      credentialRef: 'vault-handle-1',
      label: 'My Agent key',
    });
  });

  it('rejects a credential shape the host vault did not mint', () => {
    const registry = new AgentProviderRegistry();
    const forged = {
      ...definition(),
      credential: { credentialRef: 'vault-handle-1', value: 'sk-plaintext' },
    } as unknown as AgentProviderDefinition;

    expect(() => registry.register(forged)).toThrow();
  });
});

describe('built-in Agent providers', () => {
  it('derives the built-in kinds from the local Agent driver contract', () => {
    expect(BUILT_IN_AGENT_PROVIDER_KINDS).toContain('codex');
    expect(isBuiltInAgentProviderKind('codex')).toBe(true);
    expect(isBuiltInAgentProviderKind('some-custom-agent')).toBe(false);
  });

  /**
   * Slice 2 debt: the slice-1 registry registered only Codex, so it was not on
   * the execution path. The default registry must now cover every kind the local
   * Agent contract ships, plus the user-added ACP kind.
   */
  it('registers every local Agent driver kind, with Codex first', () => {
    const registry = createDefaultAgentProviderRegistry();
    const kinds = registry.list().map((entry) => entry.kind);

    expect(kinds).toEqual([...BUILT_IN_AGENT_PROVIDER_KINDS]);
    expect(kinds[0]).toBe('codex');
    expect(registry.get('codex')).toMatchObject({
      kind: 'codex',
      displayName: 'Codex',
      origin: 'built-in',
    });
  });

  it('registers the user-added ACP kind without an implicit credential', () => {
    const registry = createDefaultAgentProviderRegistry();
    const custom = registry.get('custom-acp');

    // The driver kind ships with MemoFlow; a user adds *instances* of it, so the
    // definition is built-in and carries no credential of its own.
    expect(custom).toMatchObject({ kind: 'custom-acp', origin: 'built-in' });
    expect(custom?.credential).toBeUndefined();
  });

  it('builds a driver only for a kind the registry actually ships', () => {
    const registry = new AgentProviderRegistry();
    const connection = {
      id: 'c1',
      driver: 'codex' as const,
      name: 'Codex',
      executablePath: 'codex',
      enabled: true,
      writeScopes: [],
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    expect(createRegisteredAgentDriver(registry, { connection, cwd: '/tmp' })).toBeUndefined();
    registry.register(createDefaultAgentProviderRegistry().get('codex')!);
    expect(createRegisteredAgentDriver(registry, { connection, cwd: '/tmp' })).toBeDefined();
  });

  it('creates the driver from the registered definition instead of a hard-coded kind switch', () => {
    const registry = registryWith(definition({ kind: 'my-agent', createDriver: () => stubDriver }));
    const connection = {
      id: 'c1',
      driver: 'my-agent' as const,
      name: 'My Agent',
      executablePath: 'my-agent',
      enabled: true,
      writeScopes: [],
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    expect(
      createRegisteredAgentDriver(registry, {
        connection: connection as never,
        cwd: '/tmp',
      }),
    ).toBe(stubDriver);
  });
});
