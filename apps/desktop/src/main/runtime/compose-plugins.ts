import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import type { GoalApplicationPort } from '@memoflow/goal';
import type { PlatformContextService } from '@memoflow/ai';
import type { NotificationRequestedWriterPort } from '@memoflow/notification-contracts';
import type { RelationService } from '@memoflow/relation';
import type { CapabilityId } from '@memoflow/plugin-contracts';
import { BusinessCapabilityCatalog } from '../plugins/business-capability-catalog';
import { createContextCapabilityFacade } from '../plugins/context-capability-facade';
import { createGoalCapabilityFacade } from '../plugins/goal-capability-facade';
import { createNotificationCapabilityFacade } from '../plugins/notification-capability-facade';
import { createRelationCapabilityFacade } from '../plugins/relation-capability-facade';
import {
  createKnowledgeCapabilityFacade,
  type KnowledgeCapabilityPort,
} from '../plugins/knowledge-capability-facade';
import { createTaskCapabilityFacade } from '../plugins/task-capability-facade';
import {
  createPluginCapabilityProxy,
  type BusinessCapabilityBindings,
  type PluginCapabilitySession,
} from '../plugins/plugin-capability-proxy';
import type { PluginInstallation } from '../plugins/plugin-registry';
import { PluginRegistry } from '../plugins/plugin-registry';
import { PluginInstaller } from '../plugins/plugin-installer';
import { DesktopPluginHost } from '../plugins/plugin-host';
import type { PluginLocalToolProvider } from '../plugins/plugin-local-tool-provider';
import { createSidecarToolProvider } from '../plugins/plugin-sidecar-adapter';
import {
  PluginRuntimeSupervisor,
  type PluginRuntimeHost,
} from '../plugins/plugin-runtime-supervisor';
import type { PluginTool } from '../plugins/plugin-tool-registry';
import { PluginToolRegistry } from '../plugins/plugin-tool-registry';
import { PluginSelectionStore } from '../plugins/plugin-selection-store';
import { createPluginElectronModule } from '../plugins/plugin.electron-module';
import { createPluginUiRuntime } from '../plugins/plugin-ui-runtime';
import type { PluginUiHostPorts } from '../plugins/plugin-ui-runtime';
import { createPluginCardService } from '../plugins/plugin-cards';
import { createPluginManagementService } from '../plugins/plugin-management';
import type { PluginUiCapabilityFace } from '../plugins/plugin-ui-bridge';
import type { ComposedMemory } from './compose-memory';

export interface PluginCapabilitySources {
  readonly goals?: Pick<GoalApplicationPort, 'getGoal'>;
  readonly knowledge?: KnowledgeCapabilityPort;
  /** Shared profile context repository; bound to each plugin's own datasets. */
  readonly context?: PlatformContextService;
  /** Shared relation service; bound to the plugin's own selection and datasets. */
  readonly relation?: Pick<RelationService, 'add'>;
  /** Durable NotificationRequested writer; attribution is fixed to the plugin. */
  readonly notification?: NotificationRequestedWriterPort;
}

/** Host-owned selection; a plugin can never substitute its own identity or scope. */
export interface PluginCapabilitySelection {
  readonly identityId?: string;
  readonly selectedGoalIds?: ReadonlySet<string>;
  readonly selectedKnowledgeDocumentIds?: ReadonlySet<string>;
}

export interface ComposePluginsDependencies {
  readonly db: IElectronDatabase;
  readonly paths: {
    readonly pluginCodeRoot: string;
    readonly pluginDataRoot: string;
  };
  readonly registry: PluginRegistry;
  readonly tools: PluginToolRegistry;
  readonly capabilitySources?: PluginCapabilitySources;
  readonly toolsFor?: (
    installation: Readonly<PluginInstallation>,
  ) => readonly PluginTool[] | Promise<readonly PluginTool[]>;
  /**
   * Local providers keyed by plugin id. Composed into the host's `toolsFor`;
   * an explicit `toolsFor` above still wins when both are supplied.
   */
  readonly localToolProviders?: ReadonlyMap<string, PluginLocalToolProvider>;
  readonly installer?: PluginInstaller;
  /** Profile memory composition; receives plugin invalidation (M11). */
  readonly memory?: Pick<ComposedMemory, 'attachSupervisor'>;
  readonly developmentUpdate?: {
    pluginId: string;
    archive: string;
    onError: (error: unknown) => void;
  };
  /** Electron ports for the UI sandbox; absent in tests and non-Electron hosts. */
  readonly pluginUi?: {
    readonly ports: PluginUiHostPorts;
    readonly openExternal?: (url: string) => Promise<void>;
    readonly profileIdentity?: import('../plugins/plugin-ui-bridge').PluginUiBridgeHostDeps['profileIdentity'];
    /** Host-owned identity and static fallback selection the plugin cannot widen. */
    readonly selection?: PluginCapabilitySelection;
    /**
     * Live aggregation of the AI-chat references and the open panel object.
     * When present it replaces the static `selectedGoalIds` on every call.
     */
    readonly selectionStore?: PluginSelectionStore;
  };
}

/**
 * Per-profile plugin composition root. Runs after composeAI so the mutable
 * tool registry already belongs to the single MCP server; activation fills it.
 */
export function composePlugins(dependencies: ComposePluginsDependencies) {
  const catalog = new BusinessCapabilityCatalog();
  const installer =
    dependencies.installer ?? new PluginInstaller(dependencies.paths.pluginCodeRoot);
  const sidecarProviders = new Map<string, PluginLocalToolProvider>();
  /**
   * Providers are consulted at enable time, so a sidecar-backed provider is
   * created only for installations whose manifest declares one. A plugin
   * without `sidecar` keeps the previous zero-tool behavior.
   */
  const localToolsFor = async (
    installation: Readonly<PluginInstallation>,
  ): Promise<readonly PluginTool[]> => {
    const pluginId = installation.manifest.id;
    let provider = dependencies.localToolProviders?.get(pluginId);
    if (!provider && installation.manifest.sidecar) {
      provider =
        sidecarProviders.get(pluginId) ??
        createSidecarToolProvider({
          currentGeneration: () =>
            dependencies.registry.installations.get(pluginId)?.generation ?? -1,
          pluginDataRoot: dependencies.paths.pluginDataRoot,
        });
      sidecarProviders.set(pluginId, provider);
    }
    return provider ? provider.toolsFor(installation) : [];
  };
  const toolsFor = dependencies.toolsFor ?? localToolsFor;
  // Export revocation applies to every execution face, re-read per call.
  dependencies.tools.setExportGrantGate((pluginId, capability) =>
    dependencies.registry.grantedExports(pluginId).has(capability),
  );

  /**
   * One selection per profile: renderer updates feed it, every capability call
   * re-reads it, and the plugin UI bridge pushes its revisions to frames.
   */
  const suppliedSelection = dependencies.pluginUi?.selectionStore;
  const selection =
    suppliedSelection ?? new PluginSelectionStore(dependencies.pluginUi?.selection?.identityId);
  const currentSelection = (): PluginCapabilitySelection => {
    const scoped = dependencies.pluginUi?.selection;
    // Without an explicit store the static mapping stays authoritative, which
    // keeps non-Electron hosts and existing compositions unchanged.
    if (!suppliedSelection) return scoped ?? {};
    return {
      ...scoped,
      identityId: suppliedSelection.identityId ?? scoped?.identityId,
      selectedGoalIds: suppliedSelection.selectedGoalIds(),
      selectedKnowledgeDocumentIds: suppliedSelection.selectedKnowledgeDocumentIds(),
    };
  };
  const desktopHost = new DesktopPluginHost(
    dependencies.paths.pluginCodeRoot,
    dependencies.paths.pluginDataRoot,
    dependencies.db,
    toolsFor,
  );
  /**
   * Wraps the existing host handle only to release a provider-owned process
   * after the handle's own dispose. `DesktopPluginHost` and the supervisor keep
   * their public shape; disable/uninstall therefore leave no sidecar behind.
   */
  const host: PluginRuntimeHost = {
    async start(installation) {
      const handle = await desktopHost.start(installation);
      return {
        tools: handle.tools,
        async dispose() {
          try {
            await handle.dispose();
          } finally {
            await sidecarProviders.get(installation.manifest.id)?.dispose?.(installation);
          }
        },
      };
    },
    removeCode: (installation) => desktopHost.removeCode(installation),
    deleteData: (pluginId) => desktopHost.deleteData(pluginId),
    setSourceDisabled: (pluginId, disabled) => desktopHost.setSourceDisabled(pluginId, disabled),
  };

  function capabilityBindings(
    selection: PluginCapabilitySelection,
    installation: Readonly<PluginInstallation>,
  ): Partial<BusinessCapabilityBindings> {
    const task = createTaskCapabilityFacade();
    const bindings: Partial<BusinessCapabilityBindings> = {
      'memoflow.task.propose': task.propose,
    };
    if (dependencies.capabilitySources?.goals && selection.identityId) {
      const goal = createGoalCapabilityFacade(
        dependencies.capabilitySources.goals,
        selection.identityId,
        selection.selectedGoalIds ?? new Set(),
      );
      bindings['memoflow.goal.read:selected'] = goal.readSelected;
    }
    if (dependencies.capabilitySources?.knowledge) {
      const knowledge = createKnowledgeCapabilityFacade(
        dependencies.capabilitySources.knowledge,
        selection.selectedKnowledgeDocumentIds ?? new Set(),
      );
      bindings['memoflow.knowledge.read:selected'] = knowledge.readSelected;
      bindings['memoflow.knowledge.write:report'] = knowledge.saveReport;
    }
    // A declaration is necessary but not sufficient. Consult the live registry
    // each time: restored ownership conflicts must not be resolved by load order.
    const datasetIds = {
      has: (datasetId: string) =>
        dependencies.registry.ownsDataset(installation.manifest.id, datasetId),
    };
    if (dependencies.capabilitySources?.context) {
      const context = createContextCapabilityFacade(dependencies.capabilitySources.context, {
        pluginId: installation.manifest.id,
        datasetIds,
      });
      bindings['memoflow.context.read:own'] = context.readOwn;
      bindings['memoflow.context.write:own'] = context.writeOwn;
    }
    if (dependencies.capabilitySources?.relation && selection.identityId) {
      // The plugin's own selection plus its own declared datasets; the facade
      // owns the goal↔assessment shape, RelationService owns the edge.
      const relation = createRelationCapabilityFacade(dependencies.capabilitySources.relation, {
        pluginId: installation.manifest.id,
        identityId: selection.identityId,
        selectedGoalIds: selection.selectedGoalIds ?? new Set(),
        datasetIds,
      });
      bindings['memoflow.relation.link:selected'] = relation.linkSelected;
    }
    if (dependencies.capabilitySources?.notification && selection.identityId) {
      // Attribution and identity are host-owned; the caller supplies text only.
      const notification = createNotificationCapabilityFacade(
        dependencies.capabilitySources.notification,
        {
          pluginId: installation.manifest.id,
          identityId: selection.identityId,
        },
      );
      bindings['memoflow.notification.emit:self'] = notification.emitSelf;
    }
    return bindings;
  }

  /**
   * Builds one bounded capability facade for an active plugin generation.
   * Declared imports are the manifest contract; the grant set is re-read on
   * every call from `plugin_grants` so a grants-UI write applies immediately,
   * while a plugin with no explicit row keeps the full declaration.
   */
  function createCapabilityProxy(
    installation: Readonly<PluginInstallation>,
    selection: PluginCapabilitySelection = {},
  ) {
    const declared = new Set<CapabilityId>(
      installation.manifest.capabilities.imports as CapabilityId[],
    );
    const session: PluginCapabilitySession = {
      pluginId: installation.manifest.id,
      declared,
      granted: declared,
      currentGranted: () =>
        new Set([
          ...dependencies.registry.grantedImports(installation.manifest.id),
        ] as CapabilityId[]),
      generation: installation.generation,
      currentGeneration: () =>
        dependencies.registry.installations.get(installation.manifest.id)?.generation ?? -1,
      enabled: () =>
        dependencies.registry.installations.get(installation.manifest.id)?.state === 'enabled',
    };
    return createPluginCapabilityProxy(
      catalog,
      capabilityBindings(selection, installation),
      session,
    );
  }

  const ui = createPluginUiRuntime({
    invokePluginTool: async (pluginId, capability, input) => {
      try {
        return await dependencies.tools.invokeOwned(pluginId, capability, input);
      } catch {
        throw Object.assign(new Error('Unavailable'), { code: 'UNAVAILABLE' });
      }
    },
    registry: dependencies.registry,
    codeRoot: dependencies.paths.pluginCodeRoot,
    selection,
    selectionSnapshot: () => selection.snapshot(),
    createCapabilities: (installation) => {
      const proxy = createCapabilityProxy(installation, currentSelection());
      // The proxy's generic `require` is narrowed to the catalogued keys; the
      // bridge face takes the wire value and the proxy re-checks declaration,
      // grant and generation at call time.
      return { require: proxy.require as unknown as PluginUiCapabilityFace['require'] };
    },
    openExternal: dependencies.pluginUi?.openExternal,
    profileIdentity: dependencies.pluginUi?.profileIdentity,
  });

  const supervisor = new PluginRuntimeSupervisor(
    dependencies.registry,
    dependencies.tools,
    installer,
    host,
    (pluginId) => ui.notifyInvalidated(pluginId),
  );
  // Memory sources share this supervisor: disable/update/uninstall aborts
  // the contribution generation before any late result can be delivered.
  dependencies.memory?.attachSupervisor(supervisor);

  /**
   * Host management face: list, lifecycle transitions and explicit grant
   * writes. IPC handlers delegate here; the supervisor stays the owner of
   * lifecycle rules and the registry owns grant persistence.
   */
  const management = createPluginManagementService({
    registry: dependencies.registry,
    supervisor,
  });

  /**
   * Cards read manifest descriptors from the registry and live values from the
   * plugin's declared exports; link cards stay static. Export grants come from
   * `plugin_grants` on each fetch, so a grants-UI write applies to the next
   * read; a plugin without an explicit row keeps the full declaration. The card
   * service caps each fetch at its own budget so a slow export cannot hold the
   * plugin-home surface.
   */
  const cards = createPluginCardService({
    registry: dependencies.registry,
    exports: {
      call: (capability, input) => dependencies.tools.invokeRead(capability, input),
    },
    granted: (pluginId) => dependencies.registry.grantedExports(pluginId),
  });

  return {
    module: createPluginElectronModule(
      supervisor,
      {
        runtime: ui,
        ports: dependencies.pluginUi?.ports,
        cards,
        management,
      },
      dependencies.developmentUpdate,
    ),
    supervisor,
    management,
    installer,
    catalog,
    createCapabilityProxy,
    ui,
    cards,
    selection,
  };
}
