import type { PrismaClient, AiAgentInstance as PrismaAgent } from '@memoflow/database';
import {
  AgentConversationSelectionSchema,
  type AgentConversationSelection,
  AgentInstanceSchema,
  AgentInstanceModelBindingSchema,
  type AgentInstance,
  type AgentRegistrySnapshot,
} from '@memoflow/ai-contracts';
import {
  AgentRegistryError,
  type IAgentInstanceRepository,
} from '../../../application/agent-instance/agent-instance.repository';

/**
 * Rows written by the retired built-in runtime remain in the shared database as
 * historical configuration. They are filtered before schema parsing so the
 * BYOA-only contract never exposes them as executable instances.
 */
function isRetiredBuiltinDriver(driver: string): boolean {
  return driver === 'mastra';
}

function fromRow(row: PrismaAgent): AgentInstance {
  return AgentInstanceSchema.parse({
    instanceId: row.instanceId,
    driver: row.driver,
    name: row.name,
    accentColor: row.accentColor ?? '#6469da',
    enabled: row.enabled,
    revision: row.revision,
    createdAt: row.createdAt.getTime(),
    updatedAt: row.updatedAt.getTime(),
  });
}

/**
 * PostgreSQL owner-scoped Agent Registry.
 *
 * The BYOA-only Web host has no Agent execution, so this adapter serves the
 * owner-scoped archive read and rejects every execution-instance mutation.
 */
export class AgentInstancePrismaRepository implements IAgentInstanceRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async list(owner: string): Promise<AgentRegistrySnapshot> {
    const [instances, bindings] = await Promise.all([
      this.prisma.aiAgentInstance.findMany({
        where: { identityId: owner },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.aiAgentInstanceBinding.findMany({ where: { identityId: owner } }),
    ]);
    return {
      instances: instances
        .filter((row) => !isRetiredBuiltinDriver(row.driver))
        .map((row) => fromRow(row)),
      bindings: bindings.map((binding) =>
        AgentInstanceModelBindingSchema.parse({
          instanceId: binding.instanceId,
          connectionId: binding.connectionId,
          modelId: binding.modelId,
        }),
      ),
    };
  }

  async create(_owner: string, _instance: AgentInstance): Promise<AgentInstance> {
    throw new AgentRegistryError('FORBIDDEN');
  }

  async replace(
    _owner: string,
    _instance: AgentInstance,
    _expectedRevision: number,
  ): Promise<AgentInstance> {
    throw new AgentRegistryError('FORBIDDEN');
  }

  async remove(_owner: string, _instanceId: string, _expectedRevision: number): Promise<void> {
    throw new AgentRegistryError('FORBIDDEN');
  }

  async hasConversationBindings(owner: string, instanceId: string): Promise<boolean> {
    return Boolean(
      await this.prisma.aiAgentConversationBinding.findFirst({
        where: { identityId: owner, instanceId },
        select: { id: true },
      }),
    );
  }
  async getConversationInstance(owner: string, conversationId: string): Promise<string | null> {
    const row = await this.prisma.aiAgentConversationBinding.findUnique({
      where: { identityId_conversationId: { identityId: owner, conversationId } },
      select: { instanceId: true },
    });
    return row?.instanceId ?? null;
  }
  async getConversationSelection(
    owner: string,
    conversationId: string,
  ): Promise<AgentConversationSelection | null> {
    const row = await this.prisma.aiAgentConversationBinding.findUnique({
      where: { identityId_conversationId: { identityId: owner, conversationId } },
      select: { instanceId: true, providerId: true, modelId: true },
    });
    return row
      ? AgentConversationSelectionSchema.parse({
          agentInstanceId: row.instanceId,
          providerId: row.providerId,
          modelId: row.modelId,
        })
      : null;
  }
  async claimConversationInstance(
    owner: string,
    conversationId: string,
    instanceId: string,
    providerId?: string,
    modelId?: string,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const instance = await tx.aiAgentInstance.findUnique({
        where: { identityId_instanceId: { identityId: owner, instanceId } },
      });
      if (!instance) throw new AgentRegistryError('NOT_FOUND');
      if (!instance.enabled) throw new AgentRegistryError('AI_CONFIGURATION_REQUIRED');
      if (providerId && modelId) {
        const provider = await tx.aiProviderConfig.findFirst({
          where: { id: providerId, identityId: owner, deletedAt: null, isActive: true },
          select: { id: true },
        });
        if (!provider) throw new AgentRegistryError('AI_CONFIGURATION_REQUIRED');
      }
      const selection = { instanceId, providerId: providerId ?? null, modelId: modelId ?? null };
      await tx.aiAgentConversationBinding.upsert({
        where: { identityId_conversationId: { identityId: owner, conversationId } },
        create: { identityId: owner, conversationId, ...selection },
        update: selection,
      });
    });
  }
  async hasConnectionBindings(owner: string, connectionId: string): Promise<boolean> {
    return Boolean(
      await this.prisma.aiAgentInstanceBinding.findFirst({
        where: { identityId: owner, connectionId },
        select: { id: true },
      }),
    );
  }
}
