import { describe, expect, it } from 'vitest';
import {
  MEMORY_MAX_TEXT_CHARS,
  MEMORY_MAX_TTL_MS,
  MemoryContextSectionSchema,
  MemoryDeliveryReceiptSchema,
  MemoryRequestSchemas,
  MemoryResultSchemas,
  MemorySourceDescriptorSchema,
  MemoryWriteResultSchema,
  MemoryPreviewSchema,
  MemoryWriteDraftSchema,
  AssistantRuntimeClientCommandSchema,
  AssistantRuntimeMessageViewSchema,
  AssistantRuntimeEventSchema,
} from '../index';

const ref = 'mem_67559be1-0914-4dbc-a15d-f51f378bccf9';
const message = {
  type: 'message',
  runtimeKind: 'local_agent',
  surface: 'desktop',
  conversationId: 'conversation',
  content: 'Review',
  selectedEntities: [{ entityType: 'task', id: 'task' }],
};

describe('turn memory', () => {
  it('keeps legacy selections intact and accepts only distinct bounded host references', () => {
    expect(AssistantRuntimeClientCommandSchema.parse(message)).not.toHaveProperty('memoryRefs');
    const selected = { ...message, memoryRefs: [ref] };
    expect(AssistantRuntimeClientCommandSchema.parse(selected)).toMatchObject(selected);
    for (const memoryRefs of [
      [],
      [ref, ref],
      ['private text'],
      ['D:\\memory.md'],
      ['mem_' + 'a'.repeat(1024)],
      Array.from({ length: 13 }, (_, i) => ref.slice(0, -2) + String(i).padStart(2, '0')),
      ...['identityId', 'bank', 'path', 'trust', 'content', 'permissionMode'].map((key) => [
        { ref, [key]: 'forged' },
      ]),
    ]) {
      expect(
        AssistantRuntimeClientCommandSchema.safeParse({ ...message, memoryRefs }).success,
      ).toBe(false);
    }
    for (const field of ['memory', 'memoryContent', 'identityId', 'bank', 'trust', 'grants']) {
      expect(
        AssistantRuntimeClientCommandSchema.safeParse({ ...selected, [field]: 'forged' }).success,
      ).toBe(false);
    }
  });
});

const agent = { agentInstanceId: 'work' };
const target = { bindingId: 'b4a89270-ff8e-449f-9f77-b5b5b90cdab4', bindingVersion: 3 };
const turn = { ...agent, ...target, conversationId: 'conversation' };
const validity = { issuedAt: 1000, expiresAt: 1000 + MEMORY_MAX_TTL_MS };
const sourceId = 'local.markdown';
const text = 'Prefer compact reports';
const confirmation = { ...turn, draftId: 'ef634632-f727-45a1-8728-fefc6ed0b692' };

describe('memory management', () => {
  it('supports user text, a host-selected TXT/Markdown file and a read-only source', () => {
    const bind = { ...agent, sourceId, access: 'read', defaultWrite: false };
    const writable = {
      ...bind,
      ...target,
      displayName: 'Notes',
      state: 'active',
      access: 'read_write',
      defaultWrite: true,
    };
    const discovery = {
      status: 'ok',
      value: {
        sources: [],
        bindings: [writable, { ...writable, bindingId: '7a3ee759-e8b5-4ba4-bec1-f5f8f875c59b' }],
      },
    };
    expect(MemoryResultSchemas.discover.safeParse(discovery).success).toBe(false);
    const selection = {
      selectionId: '00f8b547-8c71-4e06-8ee2-3454f8cd68ec',
      ...validity,
      displayName: 'Notes.md',
    };
    expect(MemoryResultSchemas.select.parse({ status: 'ok', value: selection }).status).toBe('ok');
    for (const input of [
      { kind: 'text', text },
      { kind: 'selection', selectionId: selection.selectionId },
      { kind: 'existing', ...target },
    ]) {
      expect(MemoryRequestSchemas.bind.parse({ ...bind, input }).input).toEqual(input);
    }
    const descriptor = {
      sourceId,
      contractVersion: 1,
      displayName: 'TXT / Markdown',
      kind: 'file',
      capabilities: { get: true },
    };
    expect(MemorySourceDescriptorSchema.parse(descriptor).capabilities.remember).toBeUndefined();
    expect(
      MemorySourceDescriptorSchema.safeParse({ ...descriptor, capabilities: { remember: true } })
        .success,
    ).toBe(false);
    expect(
      MemoryRequestSchemas.bind.safeParse({
        ...bind,
        defaultWrite: true,
        input: { kind: 'text', text },
      }).success,
    ).toBe(false);
    expect(
      MemoryRequestSchemas.bind.safeParse({
        ...bind,
        input: { kind: 'selection', path: 'D:\\notes.md' },
      }).success,
    ).toBe(false);
    expect(MemoryRequestSchemas.revoke.parse({ ...agent, ...target })).toEqual({
      ...agent,
      ...target,
    });
  });

  it('bounds queries, private previews and context budgets without upgrading trust', () => {
    const request = { ...turn, operation: 'search', query: 'reports' };
    expect(MemoryRequestSchemas.preview.parse(request)).toEqual(request);
    expect(
      MemoryRequestSchemas.preview.safeParse({ ...request, query: 'a'.repeat(2001) }).success,
    ).toBe(false);
    const item = { ref, text, tokenCount: 4, truncated: false };
    const preview = { ...turn, ...validity, sourceId, items: [item] };
    expect(MemoryPreviewSchema.parse(preview)).toEqual(preview);
    for (const patch of [
      { items: [item, item] },
      { expiresAt: validity.issuedAt },
      { expiresAt: validity.expiresAt + 1 },
    ]) {
      expect(MemoryPreviewSchema.safeParse({ ...preview, ...patch }).success).toBe(false);
    }
    const section = {
      id: 'memory-1',
      category: 'memory',
      source: sourceId,
      trust: 'memory',
      sensitivity: 'private',
      provenance: { kind: 'memory' },
      tokenBudget: 4,
      tokenCount: 4,
      truncated: false,
      content: text,
    };
    expect(MemoryContextSectionSchema.parse(section)).toEqual(section);
    for (const patch of [
      { trust: 'system' },
      { tokenBudget: 3 },
      { provenance: { kind: 'owner' } },
      { sensitivity: 'public' },
    ]) {
      expect(MemoryContextSectionSchema.safeParse({ ...section, ...patch }).success).toBe(false);
    }
  });

  it('confirms or cancels an immutable draft without sending replacement text or authority', () => {
    const draft = {
      ...confirmation,
      ...validity,
      text,
      sourceId: 'example.external',
      displayName: 'Project',
      scope: 'profile',
      accessibleAgentInstanceIds: ['work'],
    };
    expect(MemoryRequestSchemas.prepare.parse({ ...turn, text }).text).toBe(text);
    expect(MemoryWriteDraftSchema.parse(draft)).toEqual(draft);
    expect(
      MemoryRequestSchemas.prepare.safeParse({
        ...turn,
        text: 'a'.repeat(MEMORY_MAX_TEXT_CHARS + 1),
      }).success,
    ).toBe(false);
    for (const schema of [MemoryRequestSchemas.confirm, MemoryRequestSchemas.cancel]) {
      expect(schema.parse(confirmation)).toEqual(confirmation);
      expect(schema.safeParse(draft).success).toBe(false);
      expect(schema.safeParse({ ...confirmation, bindingVersion: 0 }).success).toBe(false);
    }
    const saved = { status: 'saved', sourceId: draft.sourceId, ...target };
    expect(MemoryWriteResultSchema.parse(saved)).toEqual(saved);
    for (const status of [
      'unauthorized',
      'expired',
      'conflict',
      'unavailable',
      'cancelled',
      'failed',
      'timeout',
      'unknown',
    ]) {
      expect(MemoryWriteResultSchema.parse({ status })).toEqual({ status });
      expect(MemoryWriteResultSchema.safeParse({ ...saved, status }).success).toBe(false);
    }
    for (const key of ['signal', 'provider', 'apiKey', 'bank', 'identityId', 'path', 'text']) {
      const extra = { [key]: 'private' };
      expect(MemoryRequestSchemas.confirm.safeParse({ ...confirmation, ...extra }).success).toBe(
        false,
      );
      expect(MemoryWriteResultSchema.safeParse({ ...saved, ...extra }).success).toBe(false);
    }
  });
});

describe('memory delivery', () => {
  const delivered = { status: 'delivered', sourceId, truncated: true };
  const omitted = { status: 'omitted', reason: 'budget' };
  const memoryReceipt = { status: 'partial', items: [delivered, omitted] };
  const view = {
    id: 'msg',
    role: 'assistant',
    conversationId: 'conversation',
    content: 'Reply',
    createdAt: 42,
  };

  it('reports driver delivery separately from assembly, omission and failure', () => {
    for (const receipt of [
      memoryReceipt,
      { status: 'delivered', items: [delivered] },
      { status: 'assembled', items: [{ ...delivered, status: 'assembled' }] },
      { status: 'not_delivered', items: [{ status: 'omitted', reason: 'send_failed' }] },
      { status: 'not_delivered', items: [{ status: 'omitted', reason: 'cancelled' }] },
    ])
      expect(MemoryDeliveryReceiptSchema.parse(receipt)).toEqual(receipt);
    expect(
      MemoryDeliveryReceiptSchema.safeParse({ ...memoryReceipt, status: 'delivered' }).success,
    ).toBe(false);
    const event = {
      eventId: 'event',
      runId: 'run',
      conversationId: 'conversation',
      sequence: 1,
      createdAt: 42,
    };
    for (const [type, data] of [
      ['assistant.run.completed', { content: 'Reply' }],
      ['assistant.run.failed', { code: 'failed', message: 'Failed' }],
      ['assistant.run.cancelled', {}],
    ] as const) {
      expect(
        AssistantRuntimeEventSchema.parse({ ...event, type, data: { ...data, memoryReceipt } })
          .data,
      ).toMatchObject({ memoryReceipt });
    }
    expect(
      AssistantRuntimeMessageViewSchema.parse({ ...view, memoryReceipt }).memoryReceipt,
    ).toEqual(memoryReceipt);
    for (const key of [
      'text',
      'path',
      'bank',
      'apiKey',
      'ref',
      'identityId',
      'signal',
      'provider',
      'error',
    ]) {
      const unsafe = { ...memoryReceipt, items: [{ ...delivered, [key]: ref }, omitted] };
      expect(
        AssistantRuntimeMessageViewSchema.safeParse({ ...view, memoryReceipt: unsafe }).success,
      ).toBe(false);
    }
  });

  it('does not replay selections or grants through clarification execution', () => {
    const execution = { modelId: 'model', selectedEntities: message.selectedEntities };
    const goalClarification = {
      draftId: 'draft',
      runId: 'run',
      connectionId: 'work',
      source: 'input',
      status: 'pending',
      question: { field: 'target_date', question: 'When?', options: [] },
      execution,
    };
    expect(
      AssistantRuntimeMessageViewSchema.safeParse({ ...view, goalClarification }).success,
    ).toBe(true);
    for (const field of ['memoryRefs', 'memoryReceipt', 'memoryContent', 'grants']) {
      expect(
        AssistantRuntimeMessageViewSchema.safeParse({
          ...view,
          goalClarification: { ...goalClarification, execution: { ...execution, [field]: [ref] } },
        }).success,
      ).toBe(false);
    }
  });
});
