import { ipcMain, dialog, type BrowserWindow } from 'electron';
import { realpath } from 'node:fs/promises';
import { normalize, isAbsolute } from 'node:path';
import {
  ProviderMaintenanceChannels,
  type ProviderMaintenanceStatus,
} from '@memoflow/desktop-contracts';
import { ok, fail } from '@memoflow/transport-contracts/result';
import { getPowerSyncDatabase } from '../database/powersync';
import { maintain, managedReleases, type Guard, type Action } from './provider-maintenance-runner';
import { supportsManagedProvider, versionsFor, type Version } from './vendor-cli-installation';

const labels = {
  install: '安装',
  update: '并排更新至',
  repair: '修复',
  remove: '卸载',
  select: '使用',
};
const key = (path: string) =>
  normalize(path)
    .toLowerCase()
    .replace(/\.exe$/i, '');
async function referenced(value: unknown, path: string): Promise<boolean> {
  if (typeof value === 'string') {
    if (key(value) === key(path)) return true;
    if (!isAbsolute(value)) return false;
    for (const candidate of process.platform === 'win32' ? [value, value + '.exe'] : [value]) {
      try {
        if (key(await realpath(candidate)) === key(path)) return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return true;
      }
    }
  }
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) if (await referenced(child, path)) return true;
  }
  return false;
}
export function registerManagedProviderCli(
  root: string,
  window: () => BrowserWindow | null,
  active: () => string | null,
  exclusive: (profile: string, work: () => Promise<void>) => Promise<void>,
  idle: (db: NonNullable<ReturnType<typeof getPowerSyncDatabase>>) => boolean,
) {
  let current: { controller: AbortController; channel: string; profile: string } | undefined;
  let stage = 'idle';
  let listing = false;
  const refused = () =>
    fail({ code: 'VALIDATION_ERROR', message: 'Provider maintenance unavailable' });
  for (const product of ['codex', 'opencode'] as const) {
    const isOpenCode = product === 'opencode';
    const channel = isOpenCode
      ? ProviderMaintenanceChannels.MANAGED_OPENCODE
      : ProviderMaintenanceChannels.MANAGED_CODEX;
    const versions = versionsFor(product);
    ipcMain.handle(
      channel,
      async (
        event,
        request: {
          action?: Action | 'cancel' | 'status' | 'list';
          locale?: string;
          version?: Version;
          configuredPath?: string;
        },
      ) => {
        const owner = window();
        if (
          !owner ||
          event.sender !== owner.webContents ||
          event.senderFrame !== owner.webContents.mainFrame
        )
          return refused();
        if (
          !request ||
          Object.keys(request).some(
            (key) => !['action', 'version', 'locale', 'configuredPath'].includes(key),
          )
        )
          return refused();
        const { action, version, configuredPath } = request;
        if (
          configuredPath !== undefined &&
          (isOpenCode ||
            action !== 'list' ||
            typeof configuredPath !== 'string' ||
            !isAbsolute(configuredPath) ||
            configuredPath.length > 4096)
        )
          return refused();
        const supported = supportsManagedProvider(product);
        const profile = active();
        const ownsOperation =
          current !== undefined && current.channel === channel && current.profile === profile;
        if (action === 'status')
          return ok({
            supported,
            stage: ownsOperation ? stage : 'idle',
          } satisfies ProviderMaintenanceStatus);
        if (!supported || (current && !ownsOperation)) return refused();
        if (action === 'cancel') {
          current?.controller.abort();
          return ok({ stage });
        }
        const db = getPowerSyncDatabase();
        if (action === 'list') {
          if (!profile || !db || current || listing) return refused();
          listing = true;
          try {
            const releases = await managedReleases(root, product, configuredPath);
            if (active() !== profile || db !== getPowerSyncDatabase() || current) return refused();
            return ok({ releases });
          } catch {
            return refused();
          } finally {
            listing = false;
          }
        }
        if (
          !profile ||
          !db ||
          current ||
          listing ||
          typeof action !== 'string' ||
          !Object.keys(labels).includes(action) ||
          !version ||
          !versions.includes(version) ||
          (isOpenCode && action === 'update')
        )
          return refused();
        const controller = new AbortController();
        current = { controller, channel, profile };
        stage = 'confirm';
        const guard: Guard = async (path, commit) => {
          await exclusive(profile, () =>
            db.writeTransaction(async (tx) => {
              const rows = await tx.getAll<{ record_json: string }>(
                'SELECT record_json FROM ai_agent_instances UNION ALL SELECT record_json FROM ai_local_agent_connections',
              );
              for (const row of rows) {
                if (!row.record_json || (await referenced(JSON.parse(row.record_json), path)))
                  throw Error('referenced');
              }
              if (active() !== profile || db !== getPowerSyncDatabase())
                throw Error('profile changed');
              await commit(() => {
                controller.signal.throwIfAborted();
                if (active() !== profile || db !== getPowerSyncDatabase() || !idle(db))
                  throw Error('active or changed');
              });
            }),
          );
        };
        try {
          const zh = request.locale !== 'en';
          const verb = zh
            ? labels[action]
            : {
                install: 'Install',
                update: 'Update alongside to',
                repair: 'Repair',
                remove: 'Uninstall',
                select: 'Use',
              }[action];
          const { response } = await dialog.showMessageBox(owner, {
            type: 'question',
            message:
              verb + (isOpenCode ? ' OpenCode ' : ' Codex CLI ') + version + (zh ? '？' : '?'),
            detail: isOpenCode
              ? zh
                ? 'OpenCode 官方发行版 · Windows x64 · MemoFlow 独立目录。仅校验文件，不运行程序。修复和卸载须在唯一账户空闲且未引用时进行。'
                : 'Official OpenCode release · Windows x64 · isolated MemoFlow directory. Checks files without running them. Repair and removal require a single idle profile and no references.'
              : zh
                ? 'OpenAI 官方发行版 · 本机 x64 · MemoFlow 独立目录。不会自动保存实例设置。更新保留旧版。修复和卸载要求仅有一个账户且已解除所有引用。'
                : 'Official OpenAI release · local x64 · isolated MemoFlow directory. Settings will not be saved automatically. Updates keep the prior version. Repair and uninstall require a single idle profile with no references.',
            buttons: [zh ? '取消' : 'Cancel', verb],
            defaultId: 0,
            cancelId: 0,
          });
          if (response !== 1 || active() !== profile || db !== getPowerSyncDatabase())
            return ok({ stage: 'cancelled' });
          controller.signal.throwIfAborted();
          const path = await maintain(root, version, action, controller.signal, guard, (s) => {
            stage = s;
          });
          if (active() !== profile || db !== getPowerSyncDatabase()) return refused();
          return ok({ stage: 'done', path });
        } catch {
          return controller.signal.aborted ? ok({ stage: 'cancelled' }) : refused();
        } finally {
          stage = 'idle';
          current = undefined;
        }
      },
    );
  }
}
