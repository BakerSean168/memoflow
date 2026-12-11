import { describe, expect, it } from 'vitest';
import { codexAgentProvider, createDefaultAgentProviderRegistry } from '../agent-provider-registry';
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
  async *run() {},
  respond: () => false,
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

  it('ships Codex as the first registered built-in provider', () => {
    const registry = createDefaultAgentProviderRegistry();
    const entry = registry.get('codex');

    expect(entry).toMatchObject({ kind: 'codex', displayName: 'Codex', origin: 'built-in' });
    expect(entry?.createDriver).toBe(codexAgentProvider.createDriver);
    expect(registry.list()).toEqual([codexAgentProvider]);
  });
});
