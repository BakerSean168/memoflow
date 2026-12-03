import { describe, expect, it } from 'vitest';
import { CreateAgentInstanceSchema, AgentRegistryCommandSchema } from './agent-instance.dto';

describe('Agent registry contracts', () => {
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
  it('rejects secrets, mutable identity, invalid slugs and missing CAS', () => {
    const input = {
      instanceId: 'codex-anyrouter',
      driver: 'codex',
      name: 'AnyRouter',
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
        instanceId: 'mastra',
        patch: { name: 'New' },
      }).success,
    ).toBe(false);
    expect(
      AgentRegistryCommandSchema.safeParse({
        action: 'update',
        instanceId: 'mastra',
        expectedRevision: 0,
        patch: { driver: 'codex' },
      }).success,
    ).toBe(false);
  });
});
