import { describe, expect, it, vi } from 'vitest';
import { AIChannels } from '@memoflow/desktop-contracts';
import {
  MemoryRequestSchemas,
  type MemoryOperation,
  type MemoryRequest,
  type MemoryResult,
} from '@memoflow/ai-contracts';
import { fail, ok } from '@memoflow/transport-contracts/result';
import type { IResultIpcClient } from '@memoflow/ipc-client';
import type { IResultHttpClient } from '@memoflow/http-client';
import {
  createMemoryHttpClient,
  createMemoryIpcClient,
  createMemoryUnavailableClient,
} from './memory';

const ref = 'mem_67559be1-0914-4dbc-a15d-f51f378bccf9';
const agent = { agentInstanceId: 'work' };
const target = {
  bindingId: 'b4a89270-ff8e-449f-9f77-b5b5b90cdab4',
  bindingVersion: 3,
};
const turn = { ...agent, ...target, conversationId: 'conversation' };
const validity = { issuedAt: 1000, expiresAt: 1000 + 5 * 60_000 };
const sourceId = 'local.markdown';
const text = 'Prefer compact reports';
const draftId = 'ef634632-f727-45a1-8728-fefc6ed0b692';

const requests: { [K in MemoryOperation]: MemoryRequest<K> } = {
  discover: { ...agent },
  select: { ...agent, sourceId },
  bind: {
    ...agent,
    sourceId,
    access: 'read',
    defaultWrite: false,
    input: { kind: 'text', text },
  },
  revoke: { ...agent, ...target },
  preview: { ...turn, operation: 'search', query: 'reports' },
  prepare: { ...turn, text },
  confirm: { ...turn, draftId },
  cancel: { ...turn, draftId },
};

const results: { [K in MemoryOperation]: MemoryResult<K> } = {
  discover: { status: 'ok', value: { sources: [], bindings: [] } },
  select: {
    status: 'ok',
    value: {
      selectionId: '00f8b547-8c71-4e06-8ee2-3454f8cd68ec',
      displayName: 'Notes.md',
      ...validity,
    },
  },
  bind: {
    status: 'ok',
    value: {
      ...agent,
      ...target,
      access: 'read',
      defaultWrite: false,
      sourceId,
      displayName: 'Notes',
      state: 'active',
    },
  },
  revoke: { status: 'ok', value: null },
  preview: {
    status: 'ok',
    value: {
      ...turn,
      ...validity,
      sourceId,
      items: [{ ref, text, tokenCount: 4, truncated: false }],
    },
  },
  prepare: {
    status: 'ok',
    value: {
      ...turn,
      draftId,
      ...validity,
      sourceId,
      displayName: 'Project',
      text,
      scope: 'profile',
      accessibleAgentInstanceIds: ['work'],
    },
  },
  confirm: { status: 'saved', sourceId, ...target },
  cancel: { status: 'ok', value: null },
};

function createIpc(invoke: ReturnType<typeof vi.fn>): IResultIpcClient {
  return { invoke } as unknown as IResultIpcClient;
}

describe('createMemoryIpcClient', () => {
  it('validates requests and round-trips every operation without identity or signal in the envelope', async () => {
    const invoke = vi.fn(async (channel: string, payload: { operation?: MemoryOperation }) => {
      expect(channel).toBe(AIChannels.MEMORY_OPERATION);
      return ok(results[payload.operation!]);
    });
    const client = createMemoryIpcClient(createIpc(invoke));
    for (const operation of Object.keys(requests) as MemoryOperation[]) {
      const result = await (
        client[operation] as (request: unknown) => Promise<MemoryResult<MemoryOperation>>
      )(requests[operation]);
      expect(result).toEqual(results[operation]);
    }
    expect(invoke).toHaveBeenCalledTimes(8);
    for (const [index, operation] of (Object.keys(requests) as MemoryOperation[]).entries()) {
      const call = invoke.mock.calls[index]!;
      expect(call[1]).toEqual({
        requestId: expect.any(String),
        operation,
        request: MemoryRequestSchemas[operation].parse(requests[operation]),
      });
      expect(JSON.stringify(call)).not.toContain('identityId');
      expect(JSON.stringify(call)).not.toContain('signal');
    }
  });

  it('rejects forged requests before IPC and validates responses strictly', async () => {
    const invoke = vi.fn();
    const client = createMemoryIpcClient(createIpc(invoke));
    await expect(
      client.discover({ ...requests.discover, identityId: 'attacker' } as never),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(
      client.preview({ ...requests.preview, path: 'C:\\notes.md' } as never),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(invoke).not.toHaveBeenCalled();

    const malformed = createMemoryIpcClient(
      createIpc(vi.fn(async () => ok({ status: 'ok', value: { private: 'secret' } }))),
    );
    await expect(malformed.discover(requests.discover)).rejects.toMatchObject({
      code: 'AI_MEMORY_PROTOCOL_ERROR',
    });
    const malformedEnvelope = createMemoryIpcClient(
      createIpc(vi.fn(async () => ({ ok: true, data: results.discover }))),
    );
    await expect(malformedEnvelope.discover(requests.discover)).resolves.toEqual(results.discover);
    const nonEnvelope = createMemoryIpcClient(createIpc(vi.fn(async () => 'not-a-result')));
    await expect(nonEnvelope.discover(requests.discover)).rejects.toMatchObject({
      code: 'AI_MEMORY_PROTOCOL_ERROR',
    });
  });

  it('maps transport failures and permission errors to stable memory failures', async () => {
    const cases: Array<[string, unknown]> = [
      ['AUTH_REQUIRED', { status: 'unauthorized' }],
      ['FORBIDDEN', { status: 'unauthorized' }],
      ['SERVICE_UNAVAILABLE', { status: 'unavailable' }],
      ['TIMEOUT', { status: 'timeout' }],
      ['CONFLICT', { status: 'conflict' }],
      ['ABORTED', { status: 'cancelled' }],
      ['INTERNAL_ERROR', { status: 'failed' }],
    ];
    for (const [code, expected] of cases) {
      const client = createMemoryIpcClient(
        createIpc(vi.fn(async () => fail({ code, message: 'transport failure' }))),
      );
      await expect(client.discover(requests.discover)).resolves.toEqual(expected);
    }
    const validation = createMemoryIpcClient(
      createIpc(vi.fn(async () => fail({ code: 'VALIDATION_ERROR', message: 'invalid' }))),
    );
    await expect(validation.discover(requests.discover)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    const disconnected = createMemoryIpcClient(
      createIpc(
        vi.fn(async () => {
          throw new Error('bridge lost');
        }),
      ),
    );
    await expect(disconnected.discover(requests.discover)).resolves.toEqual({ status: 'failed' });
  });

  it('reports unknown when a dispatched confirmation loses its acknowledgement', async () => {
    const lost = createMemoryIpcClient(
      createIpc(
        vi.fn(async () => {
          throw new Error('lost');
        }),
      ),
    );
    await expect(lost.confirm(requests.confirm)).resolves.toEqual({ status: 'unknown' });
    const controller = new AbortController();
    const pending = createMemoryIpcClient(createIpc(vi.fn(() => new Promise(() => {}))));
    const confirmation = pending.confirm(requests.confirm, controller.signal);
    controller.abort();
    await expect(confirmation).resolves.toEqual({ status: 'unknown' });
    await expect(pending.confirm(requests.confirm, controller.signal)).resolves.toEqual({
      status: 'cancelled',
    });
  });

  it('cancels locally, aborts the host request and ignores late responses', async () => {
    const invoke = vi.fn(
      (channel: string, _payload?: unknown) =>
        new Promise((resolve) => {
          if (channel === AIChannels.MEMORY_ABORT) resolve(ok({ accepted: true }));
        }),
    );
    const client = createMemoryIpcClient(createIpc(invoke));
    await expect(client.discover(requests.discover, AbortSignal.abort())).resolves.toEqual({
      status: 'cancelled',
    });
    expect(invoke).not.toHaveBeenCalled();

    const controller = new AbortController();
    const pending = client.preview(requests.preview, controller.signal);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
    controller.abort();
    await expect(pending).resolves.toEqual({ status: 'cancelled' });
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(AIChannels.MEMORY_ABORT, {
        requestId: expect.any(String),
      }),
    );
    const operationEnvelope = invoke.mock.calls[0]![1] as { requestId: string };
    const abortEnvelope = invoke.mock.calls[1]![1] as { requestId: string };
    expect(abortEnvelope.requestId).toBe(operationEnvelope.requestId);
  });
});

describe('Web memory client parity', () => {
  it('reports unavailable explicitly without issuing HTTP requests', async () => {
    const http: IResultHttpClient = {
      get: vi.fn(),
      post: vi.fn(),
      put: vi.fn(),
      patch: vi.fn(),
      delete: vi.fn(),
      stream: vi.fn(),
    };
    for (const client of [createMemoryHttpClient(http), createMemoryUnavailableClient()]) {
      for (const operation of Object.keys(requests) as MemoryOperation[]) {
        const result = await (
          client[operation] as (request: unknown) => Promise<MemoryResult<MemoryOperation>>
        )(requests[operation]);
        expect(result).toEqual({ status: 'unavailable' });
      }
      await expect(
        client.discover({ ...requests.discover, identityId: 'attacker' } as never),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      await expect(client.discover(requests.discover, AbortSignal.abort())).resolves.toEqual({
        status: 'cancelled',
      });
    }
    for (const method of ['get', 'post', 'put', 'patch', 'delete', 'stream'] as const) {
      expect(http[method]).not.toHaveBeenCalled();
    }
  });
});
