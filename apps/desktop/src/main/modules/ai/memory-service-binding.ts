import type { MemoryService } from '@memoflow/ai';
import type { MemoryServiceSettingsResult } from '@memoflow/ai-contracts';
import type { MemoryServiceSettingsBindingPort } from './memory-service-settings';
import type { MemoryServiceConfig } from '@memoflow/ai-contracts';
import { memoryServiceSourceId } from './memory-service-store';

/**
 * Bridges the M19 settings service to the M05 memory service (#1673).
 *
 * The settings surface addresses a configured service by `configId`; the
 * memory service addresses a source by `sourceId` (the service description id,
 * e.g. `external.mnemosyne`). Linking a service to an Agent is the existing
 * explicit "grant memory access" gesture: select the source (which never
 * connects), then bind with the chosen access and default-write flag. The
 * source must have been verified first — the settings UI only offers bind
 * after a successful probe, and the host re-checks that the saved config is
 * verified before binding.
 *
 * Unbinding revokes the grant through the same service; remote content is
 * never migrated or deleted, and nothing is shared across Agents.
 */
export interface MemoryBindingBridgeDeps {
  readonly memory: MemoryService;
  /** Current saved configs for this Profile + identity. */
  readonly listConfigs: () => Promise<readonly MemoryServiceConfig[]>;
  readonly profileId: string;
  readonly identityId: string;
  readonly isActive: () => boolean;
}

export function createMemoryServiceBindingPort(
  deps: MemoryBindingBridgeDeps,
): MemoryServiceSettingsBindingPort {
  const context = (agentInstanceId: string, signal: AbortSignal) => ({
    profileId: deps.profileId,
    identityId: deps.identityId,
    agentInstanceId,
    signal,
  });

  return {
    async bind(input) {
      if (!deps.isActive()) return { status: 'unavailable' };
      const config = (await deps.listConfigs()).find((item) => item.configId === input.configId);
      if (!config) return { status: 'unavailable' };
      if (config.verification !== 'verified') return { status: 'unauthorized' };
      const sourceId = memoryServiceSourceId(config.serviceId, config.configId);
      const ctx = context(input.agentInstanceId, input.signal);
      const catalog = await deps.memory.discover(ctx, {
        agentInstanceId: input.agentInstanceId,
      });
      if (catalog.status !== 'ok') return { status: 'unavailable' };
      const source = catalog.value.sources.find((item) => item.sourceId === sourceId);
      if (!source) return { status: 'unavailable' };
      // Read-only services offer no writable entry: the host refuses to grant
      // read_write when the service has no remember capability.
      if (input.access === 'read_write' && !source.capabilities.remember) {
        return { status: 'unauthorized' };
      }

      // Re-binding the same destination updates the existing grant in place.
      const existing = catalog.value.bindings.find(
        (row) => row.sourceId === sourceId && row.agentInstanceId === input.agentInstanceId,
      );
      if (existing && existing.state === 'active') {
        const updated = await deps.memory.bind(ctx, {
          agentInstanceId: input.agentInstanceId,
          sourceId,
          access: input.access,
          defaultWrite: input.defaultWrite,
          input: {
            kind: 'existing',
            bindingId: existing.bindingId,
            bindingVersion: existing.bindingVersion,
          },
        });
        if (updated.status !== 'ok') return normalizeBindFailure(updated.status);
        return { status: 'ok', value: updated.value };
      }

      const selected = await deps.memory.select(ctx, {
        agentInstanceId: input.agentInstanceId,
        sourceId,
      });
      if (selected.status !== 'ok') return normalizeBindFailure(selected.status);
      const bound = await deps.memory.bind(ctx, {
        agentInstanceId: input.agentInstanceId,
        sourceId,
        access: input.access,
        defaultWrite: input.defaultWrite,
        input: { kind: 'selection', selectionId: selected.value.selectionId },
      });
      if (bound.status !== 'ok') return normalizeBindFailure(bound.status);
      return { status: 'ok', value: bound.value };
    },

    async unbind(input) {
      if (!deps.isActive()) return { status: 'unavailable' };
      const config = (await deps.listConfigs()).find((item) => item.configId === input.configId);
      if (!config) return { status: 'unavailable' };
      const sourceId = memoryServiceSourceId(config.serviceId, config.configId);
      const ctx = context(input.agentInstanceId, input.signal);
      const catalog = await deps.memory.discover(ctx, {
        agentInstanceId: input.agentInstanceId,
      });
      if (catalog.status !== 'ok') return { status: 'unavailable' };
      const binding = catalog.value.bindings.find(
        (row) => row.sourceId === sourceId && row.agentInstanceId === input.agentInstanceId,
      );
      if (!binding) return { status: 'ok' };
      const revoked = await deps.memory.revoke(ctx, {
        agentInstanceId: input.agentInstanceId,
        bindingId: binding.bindingId,
        bindingVersion: binding.bindingVersion,
      });
      if (revoked.status === 'ok') return { status: 'ok' };
      if (revoked.status === 'unauthorized' || revoked.status === 'conflict') {
        return { status: 'unauthorized' };
      }
      return { status: 'unavailable' };
    },
  };
}

function normalizeBindFailure(status: string): {
  status: 'unauthorized' | 'unavailable' | 'conflict';
} {
  if (status === 'unauthorized' || status === 'expired') return { status: 'unauthorized' };
  if (status === 'conflict') return { status: 'conflict' };
  return { status: 'unavailable' };
}
