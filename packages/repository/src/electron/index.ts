/** Local Vault IPC lifecycle. The host never manages Git synchronization. */
import { ipcMain } from 'electron';
import {
  createDomainApiModule,
  createIpcChannelRegistry,
  type IpcChannelRegistry,
  type IpcListener,
} from '@memoflow/host-runtime/electron-ipc';
import { RepositoryChannels, type IElectronModuleContext } from '@memoflow/desktop-contracts';
import {
  ListKnowledgeNotesReqSchema,
  UpdateKnowledgeNoteCollectionSettingsReqSchema,
} from '@memoflow/repository-contracts';
import { fail, ok, type Result } from '@memoflow/transport-contracts/result';
import { createLogger } from '@memoflow/utils/logger';
import { withAuthenticatedValue } from './authenticated-ipc';
import { LocalVaultRuntimeError, type LocalVaultElectronPort } from './local-vault-runtime';

export {
  createLocalVaultRuntime,
  createElectronLocalVaultPlatform,
  LocalVaultRuntime,
  LocalVaultRuntimeError,
  type LocalVaultElectronPort,
  type LocalVaultPlatform,
  type LocalVaultRuntimeOptions,
} from './local-vault-runtime';
// Residual 957: sole vault FS guards (isMissing + isTemporaryFile) for Local Vault + Desktop knowledge repo.
export { isMissing, isTemporaryFile } from './vault-fs-guards';

const logger = createLogger('RepositoryElectron');

const allChannels = Object.entries(RepositoryChannels)
  .filter(([name]) => name.startsWith('LOCAL_VAULT_'))
  .map(([, channel]) => channel);

export interface RepositoryElectronModuleDef {
  readonly name: string;
  register(context: IElectronModuleContext): Promise<void>;
  destroy(): Promise<void>;
}

export interface RepositoryElectronModuleOptions {
  localVaultPort?: LocalVaultElectronPort;
}

async function invokeLocalVault<T>(operation: () => Promise<T>): Promise<Result<T>> {
  try {
    return ok(await operation());
  } catch (error) {
    if (error instanceof LocalVaultRuntimeError) {
      return fail({ code: error.code, message: error.message });
    }
    // Pass the Error itself so Winston preserves name, message and stack.
    logger.error('Local Vault operation failed', error);
    return fail({ code: 'INTERNAL_ERROR', message: 'Local Vault operation failed' });
  }
}

export function createRepositoryElectronModule(
  options: RepositoryElectronModuleOptions = {},
): RepositoryElectronModuleDef {
  const searches = new Map<number, AbortController>();
  const cancelSearches = () => {
    for (const controller of searches.values()) controller.abort();
    searches.clear();
  };
  // Created lazily per register() call so each handle owns exactly the
  // channels it installed.
  let registry: IpcChannelRegistry | null = null;
  // `lifecycleClosed` mirrors the shared lifecycle state for withLocalVault's
  // fail-closed guard: a disposed/failed registration handle must refuse
  // further Local Vault work. The shared factory owns the module instance
  // lifecycle; this module only owns channels + the Local Vault port.
  let lifecycleClosed = false;

  const handle = createDomainApiModule<IElectronModuleContext>({
    name: 'Repository',
    errorLabel: 'RepositoryElectronModule',
    instance: {
      start: async () => {},
      dispose: async () => {
        lifecycleClosed = true;
      },
    },
    async register(ctx: IElectronModuleContext) {
      const channels = createIpcChannelRegistry(ipcMain);
      registry = channels;
      const registerChannel = (channel: string, handler: IpcListener): void => {
        channels.install(channel, () => {
          ipcMain.handle(channel, handler);
        });
      };

      try {
        const localVault = options.localVaultPort;
        const withLocalVault = async <T>(
          operation: (port: LocalVaultElectronPort) => Promise<T>,
        ): Promise<Result<T>> => {
          if (!localVault || lifecycleClosed) {
            return fail({
              code: 'SERVICE_UNAVAILABLE',
              message: 'Local Vault is only available in the Desktop runtime',
            });
          }
          return invokeLocalVault(() => operation(localVault));
        };

        registerChannel(RepositoryChannels.LOCAL_VAULT_GET, (_) =>
          withAuthenticatedValue(ctx, () => withLocalVault((port) => port.getBinding())),
        );
        registerChannel(RepositoryChannels.LOCAL_VAULT_SELECT, (_, request) =>
          withAuthenticatedValue(ctx, async () => {
            const result = await withLocalVault((port) => port.selectVault(request));
            return result;
          }),
        );
        registerChannel(RepositoryChannels.LOCAL_VAULT_DETACH, (_) =>
          withAuthenticatedValue(ctx, async () => {
            const result = await withLocalVault((port) => port.detachVault());
            return result;
          }),
        );
        registerChannel(RepositoryChannels.LOCAL_VAULT_WRITES, (_) =>
          withAuthenticatedValue(ctx, () => withLocalVault((port) => port.listRecentWrites())),
        );
        registerChannel(RepositoryChannels.LOCAL_VAULT_GIT_CHANGES, (_) =>
          withAuthenticatedValue(ctx, () => withLocalVault((port) => port.getGitChanges())),
        );
        registerChannel(RepositoryChannels.LOCAL_VAULT_FOLDERS, (_) =>
          withAuthenticatedValue(ctx, () => withLocalVault((port) => port.listVaultFolders())),
        );
        registerChannel(RepositoryChannels.LOCAL_VAULT_SCAN, (_) =>
          withAuthenticatedValue(ctx, () => withLocalVault((port) => port.scanVault())),
        );
        registerChannel(RepositoryChannels.LOCAL_VAULT_NOTE_READ, (_, request) =>
          withAuthenticatedValue(ctx, () => withLocalVault((port) => port.readNote(request))),
        );
        registerChannel(RepositoryChannels.LOCAL_VAULT_SEARCH, (event, request) =>
          withAuthenticatedValue(ctx, async () => {
            const sender = event.sender;
            searches.get(sender.id)?.abort();
            const controller = new AbortController();
            searches.set(sender.id, controller);
            const cancel = () => controller.abort();
            sender.once('destroyed', cancel);
            try {
              return await withLocalVault((port) =>
                port.searchVault(request, { signal: controller.signal }),
              );
            } finally {
              sender.removeListener('destroyed', cancel);
              if (searches.get(sender.id) === controller) searches.delete(sender.id);
            }
          }),
        );
        registerChannel(RepositoryChannels.LOCAL_VAULT_OPEN_OBSIDIAN, (_, request) =>
          withAuthenticatedValue(ctx, () => withLocalVault((port) => port.openInObsidian(request))),
        );
        registerChannel(RepositoryChannels.LOCAL_VAULT_NOTE_WRITE_CONFIRMED, (_, request) =>
          withAuthenticatedValue(ctx, () =>
            withLocalVault((port) => port.writeConfirmedNote(request)),
          ),
        );
        registerChannel(RepositoryChannels.LOCAL_VAULT_NOTE_WRITE, (_, request) =>
          withAuthenticatedValue(ctx, () => withLocalVault((port) => port.writeNote(request))),
        );
        registerChannel(RepositoryChannels.LOCAL_VAULT_NOTE_COLLECTION_LIST, (_, request) =>
          withAuthenticatedValue(ctx, async () => {
            const parsed = ListKnowledgeNotesReqSchema.safeParse(request ?? {});
            if (!parsed.success) {
              return fail({ code: 'VALIDATION_ERROR', message: 'Invalid note collection query' });
            }
            return withLocalVault((port) => port.listKnowledgeNotes(parsed.data));
          }),
        );
        registerChannel(RepositoryChannels.LOCAL_VAULT_NOTE_COLLECTION_SETTINGS, (_) =>
          withAuthenticatedValue(ctx, () =>
            withLocalVault((port) => port.getNoteCollectionSettings()),
          ),
        );
        registerChannel(
          RepositoryChannels.LOCAL_VAULT_NOTE_COLLECTION_SETTINGS_UPDATE,
          (_, request) =>
            withAuthenticatedValue(ctx, async () => {
              const parsed = UpdateKnowledgeNoteCollectionSettingsReqSchema.safeParse(request);
              if (!parsed.success) {
                return fail({
                  code: 'VALIDATION_ERROR',
                  message: 'Invalid note collection settings',
                });
              }
              return withLocalVault((port) => port.updateNoteCollectionSettings(parsed.data));
            }),
        );
        registerChannel(RepositoryChannels.LOCAL_VAULT_NOTE_COLLECTION_SETTINGS_RESET, (_) =>
          withAuthenticatedValue(ctx, () =>
            withLocalVault((port) => port.resetNoteCollectionSettings()),
          ),
        );

        logger.info('Repository module registered');
      } catch (error) {
        cancelSearches();
        channels.rollback();
        await options.localVaultPort?.dispose().catch((disposeError) => {
          logger.warn('Failed to dispose Local Vault', { error: disposeError });
        });
        throw error;
      }
    },
    onDestroy() {
      cancelSearches();
      registry?.removeAll(allChannels);
      logger.info('Repository module destroyed');
    },
    async onDestroyed() {
      await options.localVaultPort?.dispose();
    },
  });

  return handle as RepositoryElectronModuleDef;
}
