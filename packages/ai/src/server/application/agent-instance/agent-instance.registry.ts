import {
  AgentRegistryCommandSchema,
  LOCAL_AGENT_DEFAULT_EXECUTABLES,
  AgentInstanceSchema,
  AgentRegistrySnapshotSchema,
  LocalAgentAcpLaunchSchema,
  type AgentConversationSelection,
  type AgentDriverKind,
  type AgentInstance,
  type AgentRegistryCommand,
  type AgentRegistrySnapshot,
  type UpdateAgentNativeConfig,
} from '@memoflow/ai-contracts';
import { AgentRegistryError, type IAgentInstanceRepository } from './agent-instance.repository';
import type { IAIProviderSecretVault } from '../ports/provider-secret-vault.port';
import { validatedAcpDrivers } from '../../local-agent/acp-registry/registry-support';

const names = {
  codex: 'Codex',
  claude: 'Claude Code',
  pi: 'Pi',
  dsh: 'DSH',
  antigravity: 'Antigravity (AGY)',
  gemini: 'Gemini CLI',
  opencode: 'OpenCode',
  goose: 'Goose',
  /** User-added ACP Agents; each named instance carries its own launch config. */
  'custom-acp': 'Custom ACP Agent',
};
/**
 * Kinds a user may create. A user-added Agent has no implicit default instance:
 * every one is an explicit, separately named configuration.
 */
const USER_ADDABLE_DRIVERS: readonly AgentDriverKind[] = ['custom-acp'];
/** Kinds with a synthesized default instance; user-added kinds are never implicit. */
const IMPLICIT_DRIVERS: readonly AgentDriverKind[] = [
  'codex',
  'claude',
  'pi',
  'dsh',
  'antigravity',
  ...validatedAcpDrivers(),
];
export function defaultAgentInstance(driver: AgentDriverKind): AgentInstance {
  return {
    instanceId: driver,
    driver,
    name: names[driver],
    accentColor: '#6469da',
    enabled: true,
    revision: 0,
    createdAt: 0,
    updatedAt: 0,
  };
}
/** Host-owned native runtime hook. The Registry persists identity; the runtime owns live turns. */
export interface AgentInstanceNativeLifecycle {
  /** Stop work that still holds the pre-change connection revision. */
  cancelConnection(owner: string, connectionId: string): void;
}
/**
 * Identity/configuration authority only for external Agents.
 *
 * BYOA is the only execution direction: the registry never lists or accepts a
 * retired built-in execution driver. Web composes no Agent execution at all.
 */
export class AgentInstanceRegistry {
  constructor(
    private readonly repository: IAgentInstanceRepository,
    private readonly host: 'web' | 'desktop',
    private readonly nativeLifecycle?: AgentInstanceNativeLifecycle,
    /**
     * Host secret vault for a user-added ACP Agent's write-only credential.
     *
     * T3 stores a custom Agent's headers in `ServerSecretStore` and never returns
     * them; MemoFlow does the same through `IAIProviderSecretVault`. The registry
     * only ever hands the vault a value and persists the opaque handle.
     */
    private readonly secretVault?: Pick<IAIProviderSecretVault, 'store' | 'revoke'>,
  ) {}
  async list(owner: string): Promise<AgentRegistrySnapshot> {
    if (this.host === 'web') return { instances: [], bindings: [] };
    const snapshot = AgentRegistrySnapshotSchema.parse(await this.repository.list(owner));
    // Only providers with acceptance evidence appear here. A user-added Agent is
    // listed from its saved instances, never synthesized.
    const drivers: readonly AgentDriverKind[] = IMPLICIT_DRIVERS;
    // A named instance never suppresses a driver's implicit default.
    for (const driver of drivers) {
      if (!snapshot.instances.some((instance) => instance.instanceId === driver))
        snapshot.instances.push(defaultAgentInstance(driver));
    }
    return snapshot;
  }
  async execute(
    owner: string,
    command: AgentRegistryCommand,
  ): Promise<AgentRegistrySnapshot | AgentInstance | AgentConversationSelection | null> {
    const input = AgentRegistryCommandSchema.parse(command);
    if (input.action === 'list') return this.list(owner);
    if (input.action === 'conversation_selection')
      return this.repository.getConversationSelection(owner, input.conversationId);
    if (this.host === 'web') throw new AgentRegistryError('FORBIDDEN');
    if (input.action === 'create') {
      this.assertDriver(input.instance.driver);
      if (
        Object.keys(names).includes(input.instance.instanceId) &&
        input.instance.instanceId !== input.instance.driver
      )
        throw new AgentRegistryError('VALIDATION_ERROR');
      // A user-added Agent must carry its own launch configuration: there is no
      // default command or entry argument list to fall back to.
      if (USER_ADDABLE_DRIVERS.includes(input.instance.driver)) {
        if (!input.instance.nativeConfig?.executablePath)
          throw new AgentRegistryError('VALIDATION_ERROR');
      }
      const now = Date.now();
      const credential = await this.mintCredential(
        owner,
        input.instance.driver,
        input.instance.nativeConfig,
        input.credentialValue,
      );
      try {
        return await this.repository.create(
          owner,
          AgentInstanceSchema.parse({
            ...input.instance,
            nativeConfig: credential.nativeConfig,
            revision: 1,
            createdAt: now,
            updatedAt: now,
          }),
        );
      } catch (error) {
        // A rejected instance must not leave an orphaned secret behind.
        await credential.rollback();
        throw error;
      }
    }
    const current = (await this.list(owner)).instances.find(
      (instance) => instance.instanceId === input.instanceId,
    );
    if (!current) throw new AgentRegistryError('NOT_FOUND');
    this.assertDriver(current.driver);
    if (current.revision !== input.expectedRevision) throw new AgentRegistryError('CONFLICT');
    const nativeConnectionId = current.legacyConnectionId;
    // Stop live turns only after the revision-guarded write committed: a rejected
    // (stale) write must not cancel work on the still-current revision. Between
    // commit and cancel the tool bridge already rejects the old revision.
    const stopNativeTurns = () => {
      if (nativeConnectionId) this.nativeLifecycle?.cancelConnection(owner, nativeConnectionId);
    };
    if (input.action === 'reset') {
      // Only a driver's implicit default instance can be reset to that default;
      // a user-added Agent has no factory configuration to restore.
      if (current.instanceId !== current.driver) throw new AgentRegistryError('VALIDATION_ERROR');
      if (USER_ADDABLE_DRIVERS.includes(current.driver))
        throw new AgentRegistryError('VALIDATION_ERROR');
      const defaults = defaultAgentInstance(current.driver);
      const reset = await this.repository.replace(
        owner,
        AgentInstanceSchema.parse({
          ...current,
          name: defaults.name,
          accentColor: defaults.accentColor,
          enabled: defaults.enabled,
          nativeConfig: {
            executablePath: LOCAL_AGENT_DEFAULT_EXECUTABLES[current.driver],
            writeScopes: [],
          },
          revision: current.revision + 1,
          createdAt: current.createdAt || Date.now(),
          updatedAt: Date.now(),
        }),
        input.expectedRevision,
      );
      stopNativeTurns();
      return reset;
    }
    if (input.action === 'remove') {
      if (
        current.instanceId === current.driver ||
        !current.revision ||
        (await this.repository.hasConversationBindings(owner, current.instanceId))
      )
        throw new AgentRegistryError('CONFLICT');
      const revoked = current.nativeConfig?.acpLaunch?.credential?.credentialRef;
      await this.repository.remove(owner, current.instanceId, input.expectedRevision);
      // Revocation follows the committed removal so a failed delete keeps the
      // credential usable; an idempotent revoke makes a retry safe.
      if (revoked) await this.revokeCredential(owner, revoked);
      stopNativeTurns();
      return null;
    }
    const credential =
      input.action === 'update'
        ? await this.mintCredential(
            owner,
            current.driver,
            input.patch.nativeConfig,
            input.credentialValue,
            current.nativeConfig,
          )
        : { nativeConfig: current.nativeConfig, rollback: async () => undefined };
    const { nativeConfig: _patchNativeConfig, ...patchIdentity } =
      input.action === 'update' ? input.patch : {};
    const next = AgentInstanceSchema.parse({
      ...current,
      ...patchIdentity,
      nativeConfig: credential.nativeConfig,
      revision: current.revision + 1,
      createdAt: current.createdAt || Date.now(),
      updatedAt: Date.now(),
    });
    if (input.action === 'update') {
      let updated: AgentInstance;
      try {
        updated = await this.repository.replace(owner, next, input.expectedRevision);
      } catch (error) {
        await credential.rollback();
        throw error;
      }
      // A replaced or explicitly cleared handle is dead once the write commits.
      await this.revokeCredential(owner, credential.replacedRef);
      stopNativeTurns();
      return updated;
    }
    // Model-service bindings belonged to the retired builtin runtime and no
    // local driver stores them; reject rather than reviving the old contract.
    throw new AgentRegistryError('VALIDATION_ERROR');
  }
  /**
   * Executable selections must point to an enabled local Agent instance. Model
   * catalogue membership and capabilities remain owned by that Agent; the
   * retired builtin model-service binding table is not consulted.
   */
  async assertModelBinding(
    owner: string,
    instanceId: string,
    providerId?: string | null,
    modelId?: string | null,
  ): Promise<void> {
    if (!providerId || !modelId) throw new AgentRegistryError('AI_CONFIGURATION_REQUIRED');
    const { instances } = await this.list(owner);
    const instance = instances.find((candidate) => candidate.instanceId === instanceId);
    if (!instance || !instance.enabled) throw new AgentRegistryError('AI_CONFIGURATION_REQUIRED');
  }

  /**
   * Claim on first explicitly bound turn. Missing selection rows designate legacy
   * conversations and retain their existing providerId/modelId semantics.
   * Later turns can select another enabled local instance. Omitting the instance is never a fallback.
   */
  async assertTurnSelection(input: {
    owner: string;
    conversationId: string;
    agentInstanceId?: string;
    providerId?: string | null;
    modelId?: string | null;
  }): Promise<void> {
    const { owner, conversationId, agentInstanceId, providerId, modelId } = input;
    if (!agentInstanceId) {
      if (await this.repository.getConversationInstance(owner, conversationId))
        throw new AgentRegistryError('AI_CONFIGURATION_REQUIRED');
      return;
    }
    await this.assertModelBinding(owner, agentInstanceId, providerId, modelId);
    await this.repository.claimConversationInstance(
      owner,
      conversationId,
      agentInstanceId,
      providerId ?? undefined,
      modelId ?? undefined,
    );
  }

  /**
   * Turn a write-only credential into a vault handle on the instance's launch.
   *
   * The plaintext never enters the instance record: only the minted opaque handle
   * and the environment variable name are persisted. A rollback handle revokes a
   * just-minted secret when the surrounding write fails.
   */
  private async mintCredential(
    owner: string,
    driver: AgentDriverKind,
    supplied: UpdateAgentNativeConfig | AgentInstance['nativeConfig'] | undefined,
    value: string | undefined,
    previous?: AgentInstance['nativeConfig'],
  ): Promise<{
    nativeConfig: AgentInstance['nativeConfig'];
    rollback: () => Promise<void>;
    replacedRef?: string;
  }> {
    const savedLaunch = previous?.acpLaunch;
    const saved = savedLaunch?.credential;
    // Tri-state acpLaunch: omitted preserves the saved launch, `null` clears
    // it, an object replaces it. Editing any other field therefore never
    // erases the launch arguments or orphans the vault credential.
    const launchSupplied = supplied !== undefined && 'acpLaunch' in supplied;
    if (driver !== 'custom-acp' && (launchSupplied || value !== undefined))
      throw new AgentRegistryError('VALIDATION_ERROR');
    const { acpLaunch: suppliedLaunch, wslDistribution, ...suppliedFields } = supplied ?? {};
    const base: NonNullable<AgentInstance['nativeConfig']> = {
      ...previous,
      ...suppliedFields,
    };
    delete base.acpLaunch;
    if (wslDistribution === null) delete base.wslDistribution;
    else if (wslDistribution !== undefined) base.wslDistribution = wslDistribution;
    const launch = launchSupplied ? suppliedLaunch : savedLaunch;
    if (!launch) {
      if (value !== undefined) throw new AgentRegistryError('VALIDATION_ERROR');
      return {
        nativeConfig: Object.keys(base).length ? base : undefined,
        rollback: async () => undefined,
        // Explicitly cleared launch: its credential dies with the commit.
        ...(saved?.credentialRef ? { replacedRef: saved.credentialRef } : {}),
      };
    }
    // A client can never choose a vault handle: whatever it sent is dropped.
    const { credential: _supplied, ...launchFields } = launch;
    if (value === undefined) {
      // No new value: the saved handle survives, re-pointed at the (possibly
      // renamed) variable. Dropping the variable name removes the credential.
      const credential =
        saved && launchFields.credentialEnvName
          ? { envName: launchFields.credentialEnvName, credentialRef: saved.credentialRef }
          : undefined;
      return {
        nativeConfig: {
          ...base,
          acpLaunch: LocalAgentAcpLaunchSchema.parse({
            ...launchFields,
            ...(credential ? { credential } : {}),
          }),
        },
        rollback: async () => undefined,
        ...(saved && !credential ? { replacedRef: saved.credentialRef } : {}),
      };
    }
    const envName = launchFields.credentialEnvName;
    if (!envName) throw new AgentRegistryError('VALIDATION_ERROR');
    if (!this.secretVault) throw new AgentRegistryError('AI_CONFIGURATION_REQUIRED');
    const credentialRef = await this.secretVault.store({ identityId: owner, value });
    return {
      nativeConfig: {
        ...base,
        acpLaunch: LocalAgentAcpLaunchSchema.parse({
          ...launchFields,
          credential: { envName, credentialRef },
        }),
      },
      rollback: async () => {
        await this.revokeCredential(owner, credentialRef);
      },
      ...(saved?.credentialRef ? { replacedRef: saved.credentialRef } : {}),
    };
  }

  private async revokeCredential(owner: string, credentialRef: string | undefined): Promise<void> {
    if (!credentialRef || !this.secretVault) return;
    await this.secretVault
      .revoke({
        identityId: owner,
        credentialRef: credentialRef as Parameters<
          IAIProviderSecretVault['revoke']
        >[0]['credentialRef'],
      })
      .catch(() => undefined);
  }

  private assertDriver(driver: AgentDriverKind) {
    if (this.host === 'web') throw new AgentRegistryError('FORBIDDEN');
    if (!(driver in names)) throw new AgentRegistryError('VALIDATION_ERROR');
  }
}
