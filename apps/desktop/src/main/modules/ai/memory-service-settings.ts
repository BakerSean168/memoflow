import type { MemoryServiceSettings, MemoryServiceSettingsResult } from '@memoflow/ai-contracts';
import type {
  MemoryServiceSettingsCallContext,
  MemoryServiceSettingsPort,
} from '@memoflow/ai/electron';
import { DesktopMemoryCredentialStore } from './memory-credential-store';
import { DesktopMemoryServiceStore } from './memory-service-store';
import { probeMemoryService } from './memory-service-adapters';

/**
 * External MCP memory service settings service (#1673, M19).
 *
 * Implements the IPC port: list/save/remove/probe/bind/unbind against the
 * Profile's durable service store, the host credential store and the memory
 * binding service. It never contacts a remote service except on the explicit
 * `probe` operation (handshake + tools/list, confirmed destination). Binding
 * goes through the existing memory service so grants stay owned by the single
 * M05 consent store; unbinding revokes the grant and never touches remote data.
 */

export interface MemoryServiceSettingsBindingPort {
  bind(input: {
    readonly agentInstanceId: string;
    readonly configId: string;
    readonly access: 'read' | 'read_write';
    readonly defaultWrite: boolean;
    readonly signal: AbortSignal;
  }): Promise<
    | MemoryServiceSettingsResult<'bind'>
    | { readonly status: 'unauthorized' | 'unavailable' | 'conflict' }
  >;
  unbind(input: {
    readonly agentInstanceId: string;
    readonly configId: string;
    readonly signal: AbortSignal;
  }): Promise<{ readonly status: 'ok' | 'unauthorized' | 'unavailable' }>;
}

export interface MemoryServiceSettingsServiceDeps {
  readonly store: DesktopMemoryServiceStore;
  readonly credentials: DesktopMemoryCredentialStore;
  readonly memory: MemoryServiceSettingsBindingPort;
}

export function createMemoryServiceSettingsService(
  deps: MemoryServiceSettingsServiceDeps,
): MemoryServiceSettingsPort {
  const ownerOf = (context: MemoryServiceSettingsCallContext) => ({
    profileId: context.profileId,
    identityId: context.identityId,
  });

  return {
    async list(context) {
      const [services] = await Promise.all([deps.store.list(ownerOf(context))]);
      const value: MemoryServiceSettings = {
        descriptions: [...deps.store.descriptions()],
        services: [...services],
      };
      return { status: 'ok', value };
    },

    async save(context, request) {
      const owner = ownerOf(context);
      const existing = request.configId ? await deps.store.get(owner, request.configId) : undefined;
      if (request.configId && !existing) return { status: 'conflict' };
      const credentialProvided =
        request.draft.credential !== undefined && request.draft.credential.trim().length > 0;
      const saved = await deps.store.save(owner, request.draft, {
        ...(request.configId ? { configId: request.configId } : {}),
        credentialConfigured: credentialProvided || (existing?.credentialConfigured ?? false),
      });
      if (!saved.ok) return { status: 'conflict' };
      if (credentialProvided) {
        try {
          await deps.credentials.store(owner, saved.value.configId, request.draft.credential!);
        } catch {
          // Secure storage unavailable: the config is saved without a secret
          // and the surface reports the credential as not configured.
          const rolledBack = await deps.store.save(owner, request.draft, {
            configId: saved.value.configId,
            credentialConfigured: existing?.credentialConfigured ?? false,
          });
          return rolledBack.ok ? { status: 'ok', value: rolledBack.value } : { status: 'conflict' };
        }
      }
      // A blank/omitted credential keeps the saved one: the settings form has
      // no "clear credential" gesture and never echoes the saved secret.
      return { status: 'ok', value: saved.value };
    },

    async remove(context, request) {
      const owner = ownerOf(context);
      const result = await deps.store.remove(owner, request.configId);
      if (result !== 'ok') return { status: 'conflict' };
      await deps.credentials.remove(owner, request.configId).catch(() => undefined);
      return { status: 'ok', value: null };
    },

    async probe(context, request) {
      const description = deps.store
        .descriptions()
        .find((entry) => entry.serviceId === request.serviceId);
      if (!description) {
        return { status: 'ok', value: { status: 'failed', reason: 'invalid_mapping' } };
      }
      const owner = ownerOf(context);
      const resolveCredential = async (): Promise<string | undefined> => {
        if (request.credential !== undefined && request.credential.trim().length > 0) {
          return request.credential.trim();
        }
        if (!request.configId) return undefined;
        return deps.credentials.resolve(owner, request.configId);
      };
      const result = await probeMemoryService({
        endpoint: request.endpoint,
        description,
        resolveCredential,
        signal: context.signal,
      });
      // A successful verification marks the saved config verified only when
      // the probe ran against the saved revision; an unsaved draft stays a
      // draft until explicitly saved and verified.
      if (result.status === 'ok' && request.configId) {
        const saved = await deps.store.get(owner, request.configId);
        if (
          saved &&
          saved.endpoint === request.endpoint &&
          saved.bank === request.bank &&
          saved.serviceId === request.serviceId
        ) {
          await deps.store.markVerified(owner, request.configId, saved.revision);
        }
      }
      return { status: 'ok', value: result };
    },

    async bind(context, request) {
      return deps.memory.bind({
        agentInstanceId: request.agentInstanceId,
        configId: request.configId,
        access: request.access,
        defaultWrite: request.defaultWrite,
        signal: context.signal,
      });
    },

    async unbind(context, request) {
      const result = await deps.memory.unbind({
        agentInstanceId: request.agentInstanceId,
        configId: request.configId,
        signal: context.signal,
      });
      if (result.status === 'ok') return { status: 'ok', value: null };
      return result.status === 'unauthorized'
        ? { status: 'unauthorized' }
        : { status: 'unavailable' };
    },
  };
}
