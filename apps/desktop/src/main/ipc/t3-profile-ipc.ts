import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { AIChannels, AIStreamChannels, ProfileIdSchema } from '@memoflow/desktop-contracts';
import { fail, ok } from '@memoflow/transport-contracts/result';
import { z } from 'zod';
import type { DesktopProfileRuntimeManager } from '../profile/desktop-profile-runtime-manager';
import type { T3ProfileConnection } from '../runtime/t3-profile';

const instance = z.strictObject({ instanceId: z.string().min(1) });
const registry = z.strictObject({ query: z.string() });
const setup = z.union([
  registry.extend({ operation: z.literal('search') }),
  registry.extend({ operation: z.literal('registry'), agentId: z.string().min(1) }),
  instance.extend({ operation: z.enum(['install', 'refresh']) }),
  instance.extend({ operation: z.literal('login'), methodId: z.string().optional() }),
  instance.extend({ operation: z.literal('cancelInstall'), operationId: z.string().min(1) }),
  instance.extend({ operation: z.literal('cancel'), flowId: z.string() }),
  instance.extend({
    operation: z.literal('consent'),
    flowId: z.string(),
    interactionId: z.string(),
  }),
]);
const profile = z.strictObject({ profileId: ProfileIdSchema });
const projection = profile.extend({ threadId: z.string().min(1).optional() });
const stream = profile.extend({ streamId: z.string().min(1).max(128) });
// Host policy only. T3's RPC codec owns the full command schema.
const fields = {
  'thread.create': [
    'projectId',
    'title',
    'modelSelection',
    'runtimeMode',
    'interactionMode',
    'branch',
    'worktreePath',
    'createdBy',
    'creationSource',
  ],
  'thread.archive': [],
  'thread.unarchive': [],
  'thread.delete': [],
  'thread.metadata.update': ['title', 'regenerateTitle'],
  'message.dispatch': [
    'messageId',
    'text',
    'modelSelection',
    'attachments',
    'createdBy',
    'creationSource',
    'deliveryIntent',
    'dispatchMode',
  ],
  'run.interrupt': ['runId', 'holdQueue'],
  'runtime-request.respond': ['requestId', 'decision', 'drafts'],
  'thread.user-input.dismiss': ['requestId'],
  'queued-run.cancel': ['runId'],
  'queued-run.edit': ['runId', 'text'],
  'queued-run.reorder': ['runId', 'beforeRunId'],
  'queue.resume': [],
  'queued-message.promote-to-steer': ['queuedRunId', 'targetRunId'],
};
const command = z
  .looseObject({
    type: z.enum(Object.keys(fields) as (keyof typeof fields)[]),
    threadId: z.string().min(1),
    commandId: z.string().min(1),
  })
  .refine((value) => {
    const allowed = new Set(['type', 'threadId', 'commandId', ...fields[value.type]]);
    if (!Object.keys(value).every((key) => allowed.has(key))) return false;
    if (value.type === 'runtime-request.respond') {
      if (value.drafts !== undefined)
        return (
          value.decision === undefined &&
          z
            .record(
              z.string(),
              z.strictObject({
                customAnswer: z.string().optional(),
                selectedOptionValues: z.array(z.string()).optional(),
              }),
            )
            .safeParse(value.drafts).success
        );
      return z.enum(['accept', 'decline', 'cancel']).safeParse(value.decision).success;
    }
    if (value.type === 'thread.create' || value.type === 'message.dispatch') {
      if (value.createdBy !== 'user' || value.creationSource !== 'web') return false;
      if (value.type === 'thread.create')
        return (
          value.runtimeMode === 'approval-required' &&
          value.worktreePath === null &&
          value.branch === null
        );
      return z
        .strictObject({ type: z.enum(['start_immediately', 'queue_after_active']) })
        .safeParse(value.dispatchMode).success;
    }
    return true;
  });

export function registerT3ProfileIpc(
  profiles: Pick<
    DesktopProfileRuntimeManager,
    'getActiveProfileId' | 'getProfileGeneration' | 'openT3Session'
  >,
  mainWindow: () => BrowserWindow | null,
) {
  const subscriptions = new Map<string, AbortController>();
  function register<T extends { profileId: string }>(
    channel: string,
    schema: z.ZodType<T>,
    action: (
      session: T3ProfileConnection,
      input: T,
      event: IpcMainInvokeEvent,
      current: () => boolean,
    ) => Promise<unknown>,
  ) {
    ipcMain.handle(channel, async (event, raw: unknown) => {
      const input = schema.safeParse(raw);
      if (!input.success) return fail({ code: 'VALIDATION_ERROR', message: '无效的会话请求' });
      const { profileId } = input.data;
      const generation = profiles.getProfileGeneration();
      const frame = event.senderFrame;
      const denied = () => fail({ code: 'PROFILE_CHANGED', message: '当前账户不可用' });
      function current() {
        const window = mainWindow();
        return (
          !!window &&
          !window.isDestroyed() &&
          window.webContents === event.sender &&
          !!frame &&
          frame === window.webContents.mainFrame &&
          profiles.getActiveProfileId() === profileId &&
          profiles.getProfileGeneration() === generation
        );
      }
      if (!current()) return denied();
      try {
        if (channel === AIChannels.T3_UNSUBSCRIBE) {
          subscriptions.get(stream.parse(input.data).streamId)?.abort();
          return ok(null);
        }
        const session = await profiles.openT3Session(profileId);
        if (!current()) return denied();
        const result = await action(session, input.data, event, current);
        return current() ? ok(result) : denied();
      } catch {
        if (!current()) return denied();
        return fail({ code: 'T3_UNAVAILABLE', message: '无法完成会话请求，请检查本地 AI 服务。' });
      }
    });
  }
  register(AIChannels.T3_PROJECTION, projection, (session, input) =>
    session.wireProjection(input.threadId),
  );
  register(AIChannels.T3_COMMAND, profile.extend({ command }), (session, input) =>
    session.dispatch(input.command),
  );
  register(AIChannels.T3_SCRATCH, profile, (session) => session.ensureScratch());
  register(AIChannels.T3_SETUP, profile.extend({ setup }), (session, input) =>
    session.setupProvider(input.setup),
  );
  register(AIChannels.T3_PROVIDERS, profile, (session) => session.providers());
  register(AIChannels.T3_UNSUBSCRIBE, stream, async () => null);
  register(
    AIChannels.T3_SUBSCRIBE,
    projection
      .extend({
        ...stream.shape,
        providers: z.literal(true).optional(),
        setupStream: instance.extend({ kind: z.enum(['auth', 'install']) }).optional(),
      })
      .refine(
        (input) => [input.providers, input.threadId, input.setupStream].filter(Boolean).length <= 1,
      ),
    async (session, { streamId, profileId, threadId, providers, setupStream }, event, current) => {
      if (subscriptions.has(streamId) || subscriptions.size >= 8)
        throw new Error('Invalid subscription');
      const controller = new AbortController();
      const stop = () => controller.abort();
      const sender = event.sender;
      const cleanup = () => {
        if (subscriptions.get(streamId) === controller) subscriptions.delete(streamId);
        sender.off('destroyed', stop);
        sender.off('did-navigate', stop);
      };
      subscriptions.set(streamId, controller);
      sender.once('destroyed', stop);
      sender.once('did-navigate', stop);
      controller.signal.addEventListener('abort', cleanup, { once: true });
      const send = (data: unknown) => {
        if (controller.signal.aborted) return;
        if (!current()) return stop();
        event.senderFrame?.send(AIStreamChannels.T3_UPDATE, { profileId, streamId, data });
      };
      const listen = async () => {
        try {
          if (setupStream) await session.subscribeSetup(setupStream, send, controller.signal);
          else if (providers) await session.subscribeProviders(send, controller.signal);
          else await session.subscribeProjection(threadId, send, controller.signal);
        } catch {
          /* Only send a terminal marker, never service errors. */
        } finally {
          try {
            send(null);
          } finally {
            stop();
          }
        }
      };
      void listen().catch(stop);
      return null;
    },
  );
}
