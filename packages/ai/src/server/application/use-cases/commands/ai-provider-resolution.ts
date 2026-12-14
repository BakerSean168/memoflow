import { AgentRegistryError } from '../../agent-instance/agent-instance.repository';
import type { AgentInstanceRegistry } from '../../agent-instance/agent-instance.registry';
import { AIExecutionError } from '../../../../shared/ai-execution-error';
import { normalizeOpenAICompatibleModelId } from '../../../shared/openai-compatible-normalize';
import type {
  QueryKnowledgeReq,
  AssistantRuntimeChoice,
  AIProviderConfigServerDTO,
} from '@memoflow/ai-contracts';

import type { IAIProviderConfigRepository } from '../../../domain/repositories/i-ai-provider-config-repository';
import type {
  ChatExecutionProviderConfig,
  IAIProviderSecretVault,
  KnowledgeExecution,
} from '../../ports';

/**
 * Resolve the provider config that should be used for an AI operation.
 *
 * A few application services need exactly the same policy:
 * 1. respect an explicitly selected provider when it belongs to the caller;
 *    reject that selection when it is unavailable instead of silently switching
 * 2. otherwise use the caller's default provider
 * 3. otherwise fall back to the first active provider
 *
 * Keeping that policy in one place prevents subtle drift between chat,
 * knowledge-note generation, and future AI flows.
 */
export async function resolveActiveProviderConfig(
  providerConfigRepository: IAIProviderConfigRepository,
  identityId: string,
  providerId?: string,
): Promise<AIProviderConfigServerDTO> {
  if (providerId) {
    const selectedProvider = await providerConfigRepository.findByIdForIdentity(
      identityId,
      providerId,
    );
    if (selectedProvider?.isActive && selectedProvider.deletedAt == null) {
      return selectedProvider;
    }
    // An explicit per-conversation selection is an authority decision. Do not
    // silently switch it to another connection when it is disabled, deleted,
    // missing, or owned by another identity.
    throw new AIExecutionError('provider_unavailable', 'Selected AI provider is unavailable');
  }

  const defaultProvider = await providerConfigRepository.findDefaultByIdentityId(identityId);
  if (defaultProvider?.isActive && defaultProvider.deletedAt == null) {
    return defaultProvider;
  }

  const providers = await providerConfigRepository.findByIdentityId(identityId);
  const activeProvider = providers.find(
    (provider) => provider.isActive && provider.deletedAt == null,
  );
  if (!activeProvider) {
    throw new AIExecutionError('provider_unavailable', 'No AI provider configured');
  }

  return activeProvider;
}

/**
 * Translate the stored provider record into the transport-neutral execution
 * config expected by the AI execution port.
 */
export function toChatExecutionProviderConfig(
  providerConfig: {
    defaultModel: string | null;
    baseUrl: string;
  },
  credential: string,
  options?: {
    modelOverride?: string;
    temperature?: number;
    maxTokens?: number;
  },
): ChatExecutionProviderConfig {
  const model = normalizeOpenAICompatibleModelId(
    options?.modelOverride ?? providerConfig.defaultModel ?? '',
  );
  if (!model) {
    throw new AIExecutionError(
      'configuration_required',
      'AI provider model configuration is required',
    );
  }

  return {
    // ProviderDefinition currently exposes the single supported protocol:
    // openai_compatible. AI-9605 owns capability-aware protocol/model routing.
    provider: 'openai',
    model,
    apiKey: credential,
    baseUrl: providerConfig.baseUrl,
    temperature: options?.temperature ?? 0.7,
    maxTokens: options?.maxTokens,
  };
}

export async function resolveProviderCredential(
  secretVault: IAIProviderSecretVault,
  identityId: string,
  providerConfig: {
    credentialRef: Parameters<IAIProviderSecretVault['resolve']>[0]['credentialRef'];
  },
): Promise<string> {
  try {
    const credential = await secretVault.resolve({
      identityId,
      credentialRef: providerConfig.credentialRef,
    });
    if (!credential.value.trim()) {
      throw new AIExecutionError('provider_unavailable', 'AI provider credential is unavailable');
    }
    return credential.value;
  } catch (cause) {
    if (cause instanceof AIExecutionError) throw cause;
    throw new AIExecutionError('provider_unavailable', 'AI provider credential is unavailable', {
      cause,
    });
  }
}

/** Reuse Registry authority for conversation-bound and standalone Knowledge operations. */
export async function assertKnowledgeAgentSelection(
  registry: Pick<AgentInstanceRegistry, 'assertModelBinding' | 'assertTurnSelection'> | undefined,
  owner: string,
  input: {
    agentInstanceId?: string;
    conversationId?: string;
    providerId?: string;
    modelId?: string;
  },
): Promise<void> {
  if (!registry) {
    if (input.agentInstanceId)
      throw new AIExecutionError('configuration_required', 'Agent Registry unavailable');
  }
  if (registry)
    try {
      if (input.conversationId) {
        await registry.assertTurnSelection({
          owner,
          conversationId: input.conversationId,
          agentInstanceId: input.agentInstanceId,
          providerId: input.providerId,
          modelId: input.modelId,
        });
      } else if (input.agentInstanceId) {
        await registry.assertModelBinding(
          owner,
          input.agentInstanceId,
          input.providerId,
          input.modelId,
        );
      }
    } catch (cause) {
      if (!(cause instanceof AgentRegistryError)) throw cause;
      throw new AIExecutionError(
        'configuration_required',
        'Selected Agent instance is unavailable or its model is not bound',
      );
    }
}

type KnowledgeSelection = Pick<
  QueryKnowledgeReq,
  'agentInstanceId' | 'conversationId' | 'providerId' | 'modelId'
>;
export type KnowledgeRegistry = Pick<
  AgentInstanceRegistry,
  'list' | 'assertModelBinding' | 'assertTurnSelection'
>;
export type DefaultKnowledgeChoice = (owner: string) => Promise<AssistantRuntimeChoice>;

/** Resolve exactly one runtime. A local selection must never disclose notes to an HTTP fallback. */
export async function resolveKnowledgeExecution(
  owner: string,
  request: KnowledgeSelection,
  providers: IAIProviderConfigRepository,
  vault?: IAIProviderSecretVault,
  registry?: KnowledgeRegistry,
  defaultChoice?: DefaultKnowledgeChoice,
): Promise<{ providerId: string; execution: KnowledgeExecution }> {
  if (request.agentInstanceId) {
    const snapshot = await registry?.list(owner);
    const instance = snapshot?.instances.find(
      (item) => item.instanceId === request.agentInstanceId,
    );
    if (
      !instance?.enabled ||
      !request.modelId?.trim() ||
      !request.providerId ||
      (instance.legacyConnectionId ?? instance.instanceId) !== request.providerId
    )
      throw new AIExecutionError(
        'configuration_required',
        'Selected Agent connection is unavailable',
      );
    // Only Codex currently offers an isolated, read-only execution channel.
    if (instance.driver !== 'codex')
      throw new AIExecutionError(
        'capability_unsupported',
        'Read-only knowledge execution unavailable',
      );
    await assertKnowledgeAgentSelection(registry, owner, request);
    return {
      providerId: request.providerId,
      execution: {
        kind: 'local_agent',
        connectionId: instance.legacyConnectionId ?? 'implicit:codex',
        modelId: request.modelId,
      },
    };
  }
  await assertKnowledgeAgentSelection(registry, owner, request);
  if (!request.providerId && !request.modelId && defaultChoice) {
    const choice = await defaultChoice(owner);
    if (choice.runtimeKind === 'local_agent')
      return {
        providerId: choice.connectionId,
        execution: {
          kind: 'local_agent',
          connectionId: choice.connectionId,
          modelId: choice.modelId,
        },
      };
  }
  const provider = await resolveActiveProviderConfig(providers, owner, request.providerId);
  if (!vault)
    throw new AIExecutionError('provider_unavailable', 'Provider secret vault unavailable');
  const credential = await resolveProviderCredential(vault, owner, provider);
  return {
    providerId: provider.id,
    execution: {
      kind: 'provider',
      providerConfig: toChatExecutionProviderConfig(provider, credential, {
        modelOverride: request.modelId,
        temperature: 0.2,
      }),
    },
  };
}
