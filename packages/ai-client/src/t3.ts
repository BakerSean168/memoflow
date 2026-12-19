import { AIChannels, AIStreamChannels } from '@memoflow/desktop-contracts';
import type { IResultIpcClient } from '@memoflow/ipc-client';
import { unwrapOrThrowError } from '@memoflow/transport-contracts/result';
import { createStreamId } from './shared/create-stream-id';
import { lastArg } from './shared/last-arg';

// View fields from the JSON projections encoded by the pinned T3 contracts in main.
export interface T3Model {
  instanceId: string;
  model: string;
}

export interface T3Installation {
  operationId: string | null;
  phase: string;
  downloadedBytes: number;
  totalBytes: number | null;
  message: string | null;
}
export interface T3Auth {
  instanceId: string;
  phase: string;
  flowId: string | null;
  message: string | null;
  authorizationUrl: string | null;
  methods?: { id: string; name: string; type: string }[];
  interaction?: {
    id: string;
    type: string;
    url?: string;
    userCode?: string;
    requiresConsent?: boolean;
  } | null;
}
export interface T3RegistryAgent {
  id: string;
  name: string;
  description: string;
  version: string;
}
export interface T3Provider {
  auth: string;
  canAuthenticate?: boolean;
  canInstall?: boolean;
  instanceId: string;
  driver: string;
  displayName?: string;
  enabled: boolean;
  installed: boolean;
  status: string;
  models: { slug: string; name: string; isDefault?: boolean }[];
}
export interface T3Thread {
  id: string;
  title: string;
  updatedAt: string;
  activeRunId: string | null;
  modelSelection: T3Model;
  status: string;
  lastError?: string | null;
  pendingRuntimeRequest?: { id: string; kind: string } | null;
}
export interface T3Shell {
  threads: T3Thread[];
  archivedThreads: T3Thread[];
}
export interface T3Approval {
  requestId: string;
  requestKind: string;
  detail?: string;
  reason?: string;
  responseCapability: string;
  options?: { decision: string; label: string; warning?: string }[];
}
export interface T3QuestionRequest {
  requestId: string;
  responseCapability: string;
  dismissible: boolean;
  questions: {
    id: string;
    question: string;
    header: string;
    options: { label: string; value?: string; description: string; preview?: string }[];
    multiSelect: boolean;
    minSelections?: number;
    initialAnswer?: string;
    required?: boolean;
    allowCustomAnswer?: boolean;
  }[];
}
export interface T3Projection {
  queue: {
    isHeld: boolean;
    rows: {
      runId: string;
      messageId: string;
      text: string;
      targetRunId?: string;
      moves: { id: string; title: string; beforeRunId?: string | null }[];
    }[];
  };
  pending: {
    approvals: T3Approval[];
    userInputs: T3QuestionRequest[];
  };
  thread: { id: string; title: string; modelSelection: T3Model };
  messages: { id: string; role: string; text: string; streaming?: boolean }[];
  runs: { id: string; status: string }[];
}
export type T3Client = ReturnType<typeof createT3Client>;
export function createT3Client(ipc: IResultIpcClient, profileId: string) {
  async function invoke<T>(channel: string, fields: Record<string, unknown> = {}) {
    return unwrapOrThrowError(await ipc.invoke<T>(channel, { ...fields, profileId }));
  }
  function subscribe<T>(
    threadId: string | undefined,
    receive: (data: T) => void,
    disconnected: () => void,
    source:
      | { providers: true }
      | { setupStream: { kind: 'auth' | 'install'; instanceId: string } }
      | undefined = undefined,
  ) {
    const bridge = ipc.getBridge?.();
    if (!bridge) throw new Error('T3 requires the Desktop bridge');
    const streamId = createStreamId();
    let closed = false;
    const listener = (...args: unknown[]) => {
      const item = lastArg<{ profileId: string; streamId: string; data: T | null }>(args);
      if (closed || item?.profileId !== profileId || item.streamId !== streamId) return;
      if (item.data === null) end();
      else receive(item.data);
    };
    function end() {
      if (closed) return;
      closed = true;
      bridge?.off(AIStreamChannels.T3_UPDATE, listener);
      disconnected();
    }
    bridge.on(AIStreamChannels.T3_UPDATE, listener);
    const started = invoke(AIChannels.T3_SUBSCRIBE, {
      streamId,
      threadId,
      ...source,
    });
    void started.catch(end);
    return () => {
      if (closed) return;
      closed = true;
      bridge.off(AIStreamChannels.T3_UPDATE, listener);
      // Opening a cold server may outlive the view. Unsubscribe after registration.
      void started.then(() => invoke(AIChannels.T3_UNSUBSCRIBE, { streamId })).catch(() => {});
    };
  }
  return {
    profileId,
    onProviders(receive: (providers: T3Provider[]) => void, disconnected: () => void = () => {}) {
      return subscribe(undefined, receive, disconnected, { providers: true });
    },
    onAuth: (instanceId: string, receive: (state: T3Auth) => void, end: () => void) =>
      subscribe(undefined, receive, end, { setupStream: { kind: 'auth', instanceId } }),
    onInstallation: (
      instanceId: string,
      receive: (state: T3Installation) => void,
      end: () => void,
    ) => subscribe(undefined, receive, end, { setupStream: { kind: 'install', instanceId } }),
    shell: (receive: (shell: T3Shell) => void, end: () => void) =>
      subscribe(undefined, receive, end),
    thread: (id: string, receive: (data: T3Projection) => void, end: () => void) =>
      subscribe(id, receive, end),
    setup: <T = unknown>(setup: Record<string, unknown>) =>
      invoke<T>(AIChannels.T3_SETUP, { setup }),
    async providers() {
      const rows = await invoke<T3Provider[]>(AIChannels.T3_PROVIDERS);
      return rows;
    },
    scratch: () => invoke<{ projectId: string }>(AIChannels.T3_SCRATCH),
    command: (command: Record<string, unknown>) =>
      invoke<{ sequence: number }>(AIChannels.T3_COMMAND, {
        commandId: crypto.randomUUID(),
        ...command,
      }),
  };
}
