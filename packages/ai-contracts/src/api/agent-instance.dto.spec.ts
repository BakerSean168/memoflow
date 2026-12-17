import { describe, expect, it } from 'vitest';
import {
  CreateAgentInstanceSchema,
  AgentRegistryCommandSchema,
  resolveAgentForConnection,
} from './agent-instance.dto';

describe('Agent registry contracts', () => {
  it('resolves model bindings and rejects ambiguous enabled owners', () => {
    const instance = {
      instanceId: 'work',
      driver: 'codex' as const,
      name: 'Work',
      enabled: true,
      accentColor: '#6469da',
      revision: 1,
      createdAt: 0,
      updatedAt: 0,
    };
    const binding = { instanceId: 'work', connectionId: 'conn', modelId: 'a' };
    const snapshot = { instances: [instance], bindings: [binding, { ...binding, modelId: 'b' }] };
    expect(resolveAgentForConnection(snapshot, 'conn')).toBe(instance);
    const other = { ...instance, instanceId: 'personal', legacyConnectionId: 'conn' };
    const both = { ...snapshot, instances: [instance, other] };
    expect(resolveAgentForConnection(both, 'conn')).toBeUndefined();
    other.enabled = false;
    expect(resolveAgentForConnection(both, 'conn')).toBe(instance);
  });

  it('rejects the retired Mastra driver', () => {
    expect(
      CreateAgentInstanceSchema.safeParse({
        instanceId: 'mastra-anyrouter',
        driver: 'mastra',
        name: 'AnyRouter',
        accentColor: '#6469da',
        enabled: true,
      }),
    ).toMatchObject({ success: false });
  });
  it('accepts an empty native Agent instance without a credential or model', () => {
    expect(
      CreateAgentInstanceSchema.parse({
        instanceId: 'codex-work',
        driver: 'codex',
        name: 'Codex Work',
        accentColor: '#6469da',
        enabled: true,
      }),
    ).toMatchObject({ driver: 'codex' });
  });
  it('rejects secrets, mutable identity, invalid slugs and missing CAS', () => {
    const input = {
      instanceId: 'codex-work',
      driver: 'codex',
      name: 'Codex Work',
      accentColor: '#6469da',
      enabled: true,
    };
    expect(CreateAgentInstanceSchema.safeParse({ ...input, apiKey: 'secret' }).success).toBe(false);
    expect(
      CreateAgentInstanceSchema.safeParse({
        ...input,
        instanceId: 'Not a slug',
      }).success,
    ).toBe(false);
    expect(
      AgentRegistryCommandSchema.safeParse({
        action: 'update',
        instanceId: 'codex',
        patch: { name: 'New' },
      }).success,
    ).toBe(false);
    expect(
      AgentRegistryCommandSchema.safeParse({
        action: 'update',
        instanceId: 'codex',
        expectedRevision: 0,
        patch: { driver: 'codex' },
      }).success,
    ).toBe(false);
  });
});
