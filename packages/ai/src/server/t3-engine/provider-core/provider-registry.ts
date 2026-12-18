// Ported from pingdotgg/t3code (MIT) at baseline 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5; upstream path recorded in THIRD_PARTY_NOTICES.md.
import {
  LocalAgentDriverSchema,
  type LocalAgentConnection,
  type LocalAgentDriver,
} from '@memoflow/ai-contracts';
import { z } from 'zod';
import type { Driver } from './driver';
import {
  ProviderCredentialReferenceSchema,
  type ProviderCredentialReference,
} from './provider-credential';

/**
 * Port of the driver half of T3's provider system:
 * `packages/contracts/src/providerInstance.ts` (kind ids) and
 * `apps/server/src/provider/builtInDrivers.ts` (the drivers a build ships).
 *
 * T3 splits two responsibilities. `ProviderInstanceRegistry` owns user instances,
 * their secrets and their live drivers; `builtInDrivers.ts` names the drivers
 * that exist in the build. MemoFlow's `AgentInstanceRegistry` already owns
 * instances, conversation bindings and native configuration, so this registry
 * owns only which Agent provider kinds exist and how a driver for one is built.
 * It never spawns, probes, persists or reads a credential.
 */

/**
 * T3 `ProviderDriverKind` is an open slug constrained by
 * `PROVIDER_SLUG_PATTERN` in `providerInstance.ts`; a kind is not required to be
 * a built-in, which is what leaves room for user-added providers.
 */
export const AgentProviderKindSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z][a-zA-Z0-9_-]*$/u, 'Agent provider kind must be a provider slug');
export type AgentProviderKind = z.infer<typeof AgentProviderKindSchema>;

/** Kinds this build ships a driver for; the enum is the local Agent contract. */
export const BUILT_IN_AGENT_PROVIDER_KINDS: readonly LocalAgentDriver[] =
  LocalAgentDriverSchema.options;

export function isBuiltInAgentProviderKind(kind: string): kind is LocalAgentDriver {
  return (BUILT_IN_AGENT_PROVIDER_KINDS as readonly string[]).includes(kind);
}

/**
 * `built-in` ships with MemoFlow. `custom` is the placeholder for providers a
 * user adds at runtime (T3 adds those through its ACP registry); no custom
 * provider is registered in this slice.
 */
export type AgentProviderOrigin = 'built-in' | 'custom';

export interface AgentProviderCreateInput {
  readonly connection: LocalAgentConnection;
  readonly cwd: string;
  /** Test seam for ACP transports; a production host leaves it unset. */
  readonly openStream?: import('../provider-acp/session-runtime').AcpStreamOpener;
  /**
   * Resolve a host-vault credential handle to a value at the spawn edge.
   *
   * Only a user-added ACP Agent declares a credential environment variable; the
   * value is never stored on the definition, a connection or an event.
   */
  readonly resolveCredential?: (credentialRef: string) => Promise<string | null>;
}

export interface AgentProviderDefinition {
  readonly kind: AgentProviderKind;
  readonly displayName: string;
  readonly origin: AgentProviderOrigin;
  /** Reference only (see `provider-credential.ts`); never a credential value. */
  readonly credential?: ProviderCredentialReference;
  /**
   * T3 `ProviderDriver.create`: builds one driver for one connection.
   * Registration itself must stay cheap and start no process.
   */
  readonly createDriver: (input: AgentProviderCreateInput) => Driver;
}

export class AgentProviderRegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentProviderRegistryError';
  }
}

const displayNameSchema = z.string().trim().min(1).max(120);

/**
 * T3 has no runtime register/unregister API — its driver list is a constant —
 * so the shape here follows the mutable registry T3 does expose,
 * `makeSecretProviderDefinitionRegistry` in
 * `packages/secret-provider-core/src/shared/definition.ts`, which also refuses
 * duplicate kinds instead of letting the last registration win.
 */
export class AgentProviderRegistry {
  private readonly providers = new Map<AgentProviderKind, AgentProviderDefinition>();

  register(definition: AgentProviderDefinition): void {
    const kind = AgentProviderKindSchema.parse(definition.kind);
    const displayName = displayNameSchema.parse(definition.displayName);
    if (definition.origin === 'custom' && isBuiltInAgentProviderKind(kind)) {
      throw new AgentProviderRegistryError(
        `Custom provider '${kind}' cannot shadow a built-in provider kind.`,
      );
    }
    if (definition.credential !== undefined) {
      ProviderCredentialReferenceSchema.parse(definition.credential);
    }
    if (this.providers.has(kind)) {
      throw new AgentProviderRegistryError(
        `Agent provider '${kind}' is registered more than once.`,
      );
    }
    this.providers.set(kind, { ...definition, kind, displayName });
  }

  /** Returns false when the kind was not registered. */
  unregister(kind: AgentProviderKind): boolean {
    return this.providers.delete(kind);
  }

  get(kind: AgentProviderKind): AgentProviderDefinition | undefined {
    return this.providers.get(kind);
  }

  has(kind: AgentProviderKind): boolean {
    return this.providers.has(kind);
  }

  /** Registration order; a copy, so callers cannot mutate the registry. */
  list(): readonly AgentProviderDefinition[] {
    return [...this.providers.values()];
  }
}
