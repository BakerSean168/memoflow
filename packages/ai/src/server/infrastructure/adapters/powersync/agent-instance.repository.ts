import { createHash, randomUUID } from 'node:crypto';
import type { IElectronDatabase, IElectronDatabaseTransaction } from '@memoflow/desktop-contracts';
import {
  AgentConversationSelectionSchema,
  type AgentConversationSelection,
  LocalAgentConnectionSchema,
  LOCAL_AGENT_DEFAULT_EXECUTABLES,
  AgentInstanceSchema,
  AgentInstanceModelBindingSchema,
  type AgentInstance,
  type AgentInstanceModelBinding,
  type AgentRegistrySnapshot,
  type LocalAgentConnection,
} from '@memoflow/ai-contracts';
import {
  AgentRegistryError,
  type IAgentInstanceRepository,
} from '../../../application/agent-instance/agent-instance.repository';
import { LocalAgentRepository } from './local-agent.repository';

const recordRow = (value: unknown): string => {
  if (
    !value ||
    typeof value !== 'object' ||
    !('record_json' in value) ||
    typeof value.record_json !== 'string'
  )
    throw new AgentRegistryError('VALIDATION_ERROR');
  return value.record_json;
};
function key(owner: string, id: string, extra = ''): string {
  return createHash('sha256')
    .update(JSON.stringify([owner, id, extra]))
    .digest('hex');
}
function fromLegacy(connection: LocalAgentConnection): AgentInstance {
  return AgentInstanceSchema.parse({
    instanceId:
      connection.instanceSlug === `${connection.driver}-default`
        ? connection.driver
        : (connection.instanceSlug ?? connection.driver + '-' + connection.id.replace(/-/gu, '')),
    driver: connection.driver,
    name: connection.name,
    accentColor: connection.accentColor ?? '#6469da',
    enabled: connection.enabled,
    nativeConfig: {
      executablePath: connection.executablePath,
      ...(connection.homePath ? { homePath: connection.homePath } : {}),
      writeScopes: connection.writeScopes,
      nativePermissionMode: connection.nativePermissionMode,
    },
    legacyConnectionId: connection.id,
    revision: connection.revision,
    createdAt: connection.createdAt,
    updatedAt: connection.updatedAt,
  });
}

/** Owner-bound Profile-local Registry; legacy native UUIDs remain usable by old conversations. */
export class AgentInstancePowerSyncRepository implements IAgentInstanceRepository {
  private readonly local: LocalAgentRepository;
  constructor(private readonly db: IElectronDatabase) {
    this.local = new LocalAgentRepository(db);
  }
  async list(owner: string): Promise<AgentRegistrySnapshot> {
    const [rows, bindingRows, legacy] = await Promise.all([
      this.db.getAll<unknown>(
        'SELECT record_json FROM ai_agent_instances WHERE identity_id = ? ORDER BY id',
        [owner],
      ),
      this.db.getAll<unknown>(
        'SELECT record_json FROM ai_agent_instance_bindings WHERE identity_id = ? ORDER BY id',
        [owner],
      ),
      this.local.listConnections(owner),
    ]);
    const instances = rows.map((row) => AgentInstanceSchema.parse(JSON.parse(recordRow(row))));
    // Persist the mapping, not a second native configuration. Removing a competing
    // default later must never change another connection's published identity.
    if (legacy.length) {
      await this.db.writeTransaction(async (tx) => {
        const mappings = await tx.getAll<{
          connection_id: string;
          instance_id: string;
        }>(
          'SELECT connection_id, instance_id FROM ai_agent_native_mappings WHERE identity_id = ?',
          [owner],
        );
        const byConnection = new Map(mappings.map((row) => [row.connection_id, row.instance_id]));
        const activeConnections = new Set(legacy.map((connection) => connection.id));
        const used = new Set([
          ...instances.map((row) => row.instanceId),
          ...mappings
            .filter((row) => activeConnections.has(row.connection_id))
            .map((row) => row.instance_id),
        ]);
        const ordered = [...legacy].sort(
          (a, b) =>
            Number(b.instanceSlug === b.driver) - Number(a.instanceSlug === a.driver) ||
            a.id.localeCompare(b.id),
        );
        for (const connection of ordered) {
          const projected = fromLegacy(connection);
          let instanceId = byConnection.get(connection.id);
          if (!instanceId) {
            instanceId = used.has(projected.instanceId)
              ? `${connection.driver}-legacy-${key(owner, connection.id).slice(0, 32)}`
              : projected.instanceId;
            if (used.has(instanceId)) throw new AgentRegistryError('CONFLICT');
            await tx.execute(
              'INSERT INTO ai_agent_native_mappings (id, identity_id, connection_id, instance_id) VALUES (?, ?, ?, ?)',
              [key(owner, connection.id), owner, connection.id, instanceId],
            );
            used.add(instanceId);
          }
          if (instances.some((record) => record.instanceId === instanceId))
            throw new AgentRegistryError('CONFLICT');
          instances.push({ ...projected, instanceId });
        }
      });
    }
    return {
      instances,
      bindings: bindingRows.map((row) =>
        AgentInstanceModelBindingSchema.parse(JSON.parse(recordRow(row))),
      ),
    };
  }
  async create(owner: string, instance: AgentInstance): Promise<AgentInstance> {
    const record = AgentInstanceSchema.parse(instance);
    const existing = await this.list(owner);
    if (existing.instances.some((item) => item.instanceId === record.instanceId))
      throw new AgentRegistryError('CONFLICT');
    const native = await this.local.createConnection(owner, {
      driver: record.driver,
      name: record.name,
      enabled: record.enabled,
      instanceSlug: record.instanceId,
      accentColor: record.accentColor,
      executablePath:
        record.nativeConfig?.executablePath ?? LOCAL_AGENT_DEFAULT_EXECUTABLES[record.driver],
      homePath: record.nativeConfig?.homePath,
      nativePermissionMode: record.nativeConfig?.nativePermissionMode ?? 'supervised',
      writeScopes: record.nativeConfig?.writeScopes ?? [],
    });
    return fromLegacy(native);
  }
  async replace(
    owner: string,
    instance: AgentInstance,
    expectedRevision: number,
  ): Promise<AgentInstance> {
    const record = AgentInstanceSchema.parse(instance);
    if (record.legacyConnectionId) {
      const prior = await this.local.getConnection(owner, record.legacyConnectionId);
      if (prior.driver !== record.driver || prior.revision !== expectedRevision)
        throw new AgentRegistryError('CONFLICT');
      const next = await this.local.updateConnection(owner, prior.id, prior.revision, {
        driver: prior.driver,
        name: record.name,
        enabled: record.enabled,
        executablePath: record.nativeConfig?.executablePath ?? prior.executablePath,
        homePath: record.nativeConfig ? record.nativeConfig.homePath : prior.homePath,
        nativePermissionMode: record.nativeConfig?.nativePermissionMode ?? 'supervised',
        writeScopes: record.nativeConfig?.writeScopes ?? prior.writeScopes,
        instanceSlug: prior.instanceSlug,
        accentColor: record.accentColor,
      });
      return { ...fromLegacy(next), instanceId: record.instanceId };
    }
    const driver = record.driver;
    return this.db.writeTransaction(async (tx) => {
      const prior = await this.getSaved(tx, owner, record.instanceId);
      if (prior ? prior.revision !== expectedRevision : expectedRevision !== 0)
        throw new AgentRegistryError('CONFLICT');
      if (!prior && record.instanceId !== record.driver) throw new AgentRegistryError('NOT_FOUND');
      const connections = await tx.getAll<unknown>(
        'SELECT record_json FROM ai_local_agent_connections WHERE identity_id = ?',
        [owner],
      );
      if (
        connections.some(
          (row) =>
            fromLegacy(LocalAgentConnectionSchema.parse(JSON.parse(recordRow(row)))).instanceId ===
            record.instanceId,
        )
      )
        throw new AgentRegistryError('CONFLICT');
      const native = LocalAgentConnectionSchema.parse({
        id: randomUUID(),
        driver: record.driver,
        name: record.name,
        enabled: record.enabled,
        instanceSlug: record.instanceId,
        accentColor: record.accentColor,
        executablePath:
          record.nativeConfig?.executablePath ?? LOCAL_AGENT_DEFAULT_EXECUTABLES[driver],
        homePath: record.nativeConfig?.homePath,
        nativePermissionMode: record.nativeConfig?.nativePermissionMode ?? 'supervised',
        writeScopes: record.nativeConfig?.writeScopes ?? [],
        revision: record.revision,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      });
      await tx.execute(
        'INSERT INTO ai_local_agent_connections (id, identity_id, record_json) VALUES (?, ?, ?)',
        [native.id, owner, JSON.stringify(native)],
      );
      await tx.execute(
        'INSERT INTO ai_agent_native_mappings (id, identity_id, connection_id, instance_id) VALUES (?, ?, ?, ?)',
        [key(owner, native.id), owner, native.id, record.instanceId],
      );
      if (prior)
        await tx.execute('DELETE FROM ai_agent_instances WHERE id = ? AND identity_id = ?', [
          key(owner, record.instanceId),
          owner,
        ]);
      return { ...fromLegacy(native), instanceId: record.instanceId };
    });
  }
  async remove(owner: string, instanceId: string, expectedRevision: number): Promise<void> {
    const native = (await this.list(owner)).instances.find(
      (record) => record.instanceId === instanceId,
    );
    if (native?.legacyConnectionId) {
      if (await this.hasConversationBindings(owner, instanceId))
        throw new AgentRegistryError('CONFLICT');
      await this.local.deleteConnection(owner, native.legacyConnectionId, expectedRevision);
      return;
    }
    await this.db.writeTransaction(async (tx) => {
      const prior = await this.getSaved(tx, owner, instanceId);
      if (!prior) throw new AgentRegistryError('NOT_FOUND');
      if (prior.revision !== expectedRevision) throw new AgentRegistryError('CONFLICT');
      if (
        await tx.getOptional(
          'SELECT id FROM ai_agent_conversation_bindings WHERE identity_id = ? AND instance_id = ? LIMIT 1',
          [owner, instanceId],
        )
      )
        throw new AgentRegistryError('CONFLICT');
      await tx.execute(
        'DELETE FROM ai_agent_instance_bindings WHERE identity_id = ? AND instance_id = ?',
        [owner, instanceId],
      );
      await tx.execute('DELETE FROM ai_agent_instances WHERE id = ? AND identity_id = ?', [
        key(owner, instanceId),
        owner,
      ]);
    });
  }
  async hasConversationBindings(owner: string, instanceId: string): Promise<boolean> {
    return Boolean(
      await this.db.getOptional(
        'SELECT id FROM ai_agent_conversation_bindings WHERE identity_id = ? AND instance_id = ? LIMIT 1',
        [owner, instanceId],
      ),
    );
  }
  async getConversationInstance(owner: string, conversationId: string): Promise<string | null> {
    const row = await this.db.getOptional<{ instance_id: string }>(
      'SELECT instance_id FROM ai_agent_conversation_bindings WHERE id = ? AND identity_id = ?',
      [key(owner, conversationId), owner],
    );
    return row?.instance_id ?? null;
  }
  async getConversationSelection(
    owner: string,
    conversationId: string,
  ): Promise<AgentConversationSelection | null> {
    const row = await this.db.getOptional<{
      instance_id: string;
      provider_id: string | null;
      model_id: string | null;
    }>(
      'SELECT instance_id, provider_id, model_id FROM ai_agent_conversation_bindings WHERE id = ? AND identity_id = ?',
      [key(owner, conversationId), owner],
    );
    return row
      ? AgentConversationSelectionSchema.parse({
          agentInstanceId: row.instance_id,
          providerId: row.provider_id,
          modelId: row.model_id,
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
    // Native instances live in the LocalAgent connection authority rather than
    // the archive table, so resolve the projected identity before writing.
    const instance = (await this.list(owner)).instances.find(
      (candidate) => candidate.instanceId === instanceId,
    );
    if (!instance) throw new AgentRegistryError('NOT_FOUND');
    if (!instance.enabled) throw new AgentRegistryError('AI_CONFIGURATION_REQUIRED');
    await this.db.writeTransaction(async (tx) => {
      await tx.execute(
        'INSERT OR IGNORE INTO ai_agent_conversation_bindings (id, identity_id, conversation_id, instance_id) VALUES (?, ?, ?, ?)',
        [key(owner, conversationId), owner, conversationId, instanceId],
      );
      if (providerId && modelId) {
        const provider = await tx.getOptional<{ id: string }>(
          'SELECT id FROM ai_provider_configs WHERE id = ? AND identity_id = ? AND deleted_at IS NULL AND is_active = 1',
          [providerId, owner],
        );
        if (!provider) throw new AgentRegistryError('AI_CONFIGURATION_REQUIRED');
      }
      await tx.execute(
        'UPDATE ai_agent_conversation_bindings SET instance_id = ?, provider_id = ?, model_id = ? WHERE id = ? AND identity_id = ?',
        [instanceId, providerId ?? null, modelId ?? null, key(owner, conversationId), owner],
      );
    });
  }
  async hasConnectionBindings(owner: string, connectionId: string): Promise<boolean> {
    return Boolean(
      await this.db.getOptional(
        'SELECT id FROM ai_agent_instance_bindings WHERE identity_id = ? AND connection_id = ? LIMIT 1',
        [owner, connectionId],
      ),
    );
  }
  async bind(
    owner: string,
    instance: AgentInstance,
    expectedRevision: number,
    binding: AgentInstanceModelBinding,
    remove: boolean,
    verifiedProviderVersion?: number,
  ): Promise<AgentInstance> {
    const next = AgentInstanceSchema.parse(instance);
    return this.db.writeTransaction(async (tx) => {
      const prior = await this.getSaved(tx, owner, next.instanceId);
      if (!prior && expectedRevision !== 0) throw new AgentRegistryError('NOT_FOUND');
      if (prior && prior.revision !== expectedRevision) throw new AgentRegistryError('CONFLICT');
      if (!remove) {
        const connection = await tx.getOptional<{
          default_model: string | null;
          available_models: string | null;
          version: number;
        }>(
          'SELECT default_model, available_models, version FROM ai_provider_configs WHERE id = ? AND identity_id = ? AND deleted_at IS NULL AND is_active = 1',
          [binding.connectionId, owner],
        );
        if (!connection) throw new AgentRegistryError('NOT_FOUND');
        if (verifiedProviderVersion !== undefined && connection.version !== verifiedProviderVersion)
          throw new AgentRegistryError('CONFLICT');
        const models: Array<{ id: string }> = connection.available_models
          ? JSON.parse(connection.available_models)
          : [];
        if (
          verifiedProviderVersion === undefined &&
          binding.modelId !== connection.default_model &&
          !models.some((model) => model.id === binding.modelId)
        )
          throw new AgentRegistryError('VALIDATION_ERROR');
      }
      if (prior) {
        await tx.execute(
          'UPDATE ai_agent_instances SET record_json = ? WHERE id = ? AND identity_id = ?',
          [JSON.stringify(next), key(owner, next.instanceId), owner],
        );
      } else {
        await tx.execute(
          'INSERT INTO ai_agent_instances (id, identity_id, record_json) VALUES (?, ?, ?)',
          [key(owner, next.instanceId), owner, JSON.stringify(next)],
        );
      }
      if (remove) {
        await tx.execute(
          'DELETE FROM ai_agent_instance_bindings WHERE id = ? AND identity_id = ?',
          [key(owner, binding.instanceId, binding.connectionId), owner],
        );
      } else {
        const parsed = AgentInstanceModelBindingSchema.parse(binding);
        await tx.execute(
          'INSERT OR REPLACE INTO ai_agent_instance_bindings (id, identity_id, instance_id, connection_id, record_json) VALUES (?, ?, ?, ?, ?)',
          [
            key(owner, parsed.instanceId, parsed.connectionId),
            owner,
            parsed.instanceId,
            parsed.connectionId,
            JSON.stringify(parsed),
          ],
        );
      }
      return next;
    });
  }
  private async getSaved(
    tx: IElectronDatabaseTransaction,
    owner: string,
    id: string,
  ): Promise<AgentInstance | null> {
    const row = await tx.getOptional<unknown>(
      'SELECT record_json FROM ai_agent_instances WHERE id = ? AND identity_id = ?',
      [key(owner, id), owner],
    );
    return row ? AgentInstanceSchema.parse(JSON.parse(recordRow(row))) : null;
  }
}
