import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { LocalAgentConnection } from '@memoflow/ai-contracts';
import type { NativeRpcTransport } from '../native-rpc-transport';
import { CodexDriver } from '../drivers/codex/driver';
import type { NativeAgentEvent } from '../native-events';
import { sanitizeTrace } from './sanitize-trace';
import { normalizeCodexTrace, type NormalizedTraceEvent } from './normalize-trace';

/**
 * Offline differential harness for the public driver port.
 *
 * Both paths receive exactly the same sanitized NDJSON trace. One path is the
 * shipped Codex driver (the legacy class was replaced by
 * `codex/driver.ts` in slice 3). The other is the independent reducer added in
 * slice 1, which was originally differential-tested against the legacy driver
 * and therefore keeps the pre-replacement semantics as a frozen baseline.
 * The two sequences are then compared as turn/item semantics.
 *
 * Deliberate differences (asserted below, never ignored):
 * 1. The independent reducer preserves an `interrupted` turn/item status; the
 *    shipped event vocabulary collapses it to `cancelled` (known P1 baseline
 *    #1165, unchanged by this slice).
 * 2. A completion-only reasoning summary has no synthetic `item.started` on
 *    the reducer path: the wire never started or streamed it. The shipped
 *    driver fabricates a start at completion time, preserving legacy behavior.
 * 3. `session` (handshake identity) and `activity` (presentation duplicate of
 *    item start/complete) are outside the normalized turn/item sequence. They
 *    are dropped on both sides; the port reducer never emits them.
 *
 * Corpus gaps are measured, not fabricated: the four fixtures contain no
 * approval, question or in-turn model-option records, so D4/D5/D6 have no
 * differential evidence here.
 */

const CONNECTION: LocalAgentConnection = {
  id: 'connection',
  driver: 'codex',
  name: 'Codex',
  executablePath: '/fake/codex',
  enabled: true,
  revision: 1,
  createdAt: 1,
  updatedAt: 1,
  writeScopes: [],
};

const FIXTURES = [
  't3-original-web-search.ndjson',
  'codex-native-research-run.ndjson',
  't3-reasoning-completed.ndjson',
  't3-reasoning-interrupted.ndjson',
] as const;
type FixtureName = (typeof FIXTURES)[number];

type TurnEndStatus = 'completed' | 'interrupted' | 'failed' | 'cancelled';
type SequenceEvent =
  | Exclude<NormalizedTraceEvent, { type: 'turn.completed' }>
  | { type: 'turn.completed'; turnId: string; status: TurnEndStatus };

interface TraceFrame {
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
}

function fixtureText(name: FixtureName): string {
  return readFileSync(fileURLToPath(new URL(`../__fixtures__/${name}`, import.meta.url)), 'utf8');
}

function sanitized(name: FixtureName): string {
  return sanitizeTrace(fixtureText(name));
}

function protocolFrames(trace: string): TraceFrame[] {
  return trace
    .split('\n')
    .filter((line) => line.trim() !== '')
    .flatMap((line) => {
      const entry = JSON.parse(line) as { type?: string; frame?: TraceFrame };
      return entry.type === 'emit_inbound' && entry.frame ? [entry.frame] : [];
    })
    .filter((frame) => frame.method !== undefined && !('result' in frame) && !('error' in frame));
}

/** Minimal in-process implementation of the transport CodexDriver drives. */
class ReplayTransport {
  onNotification?: (method: string, params: unknown) => void;
  onRequest?: unknown;
  onFailure?: unknown;
  constructor(
    private readonly frames: TraceFrame[],
    private readonly threadId: string,
    private readonly turnId: string,
  ) {}
  async request(method: string) {
    if (method === 'initialize') return {};
    if (method === 'account/read')
      return {
        account: { type: 'chatgpt', email: 'fixture@example.test', planType: 'team' },
        requiresOpenaiAuth: true,
      };
    if (method === 'thread/start' || method === 'thread/resume')
      return { thread: { id: this.threadId } };
    if (method === 'turn/start') {
      for (const frame of this.frames)
        this.onNotification?.(frame.method as string, frame.params ?? {});
      return { turn: { id: this.turnId } };
    }
    throw new Error(`unexpected request ${method}`);
  }
  notify() {}
  respond() {}
  rejectRequest() {}
  async close() {}
}

function replayTransport(trace: string): ReplayTransport {
  const frames = protocolFrames(trace);
  const started = frames.find((frame) => frame.method === 'turn/started');
  const params = started?.params ?? {};
  const turn = (params.turn ?? {}) as { id?: string };
  const threadId = typeof params.threadId === 'string' ? params.threadId : '<thread>';
  const turnId =
    typeof turn.id === 'string'
      ? turn.id
      : typeof params.turnId === 'string'
        ? params.turnId
        : '<turn>';
  return new ReplayTransport(frames, threadId, turnId);
}

/** Project the shipped driver event stream onto the same turn/item sequence. */
async function legacySequence(trace: string): Promise<SequenceEvent[]> {
  const transport = replayTransport(trace);
  const driver = new CodexDriver(
    CONNECTION,
    '/offline',
    () => transport as unknown as NativeRpcTransport,
  );
  const sequence: SequenceEvent[] = [];
  let turnId: string | undefined;
  for await (const event of driver.run({ modelId: 'model', content: 'offline replay' })) {
    switch (event.type) {
      case 'session':
      case 'activity':
        break;
      case 'item.started':
      case 'item.completed':
        if (event.item.turnId && event.item.turnId !== turnId) {
          turnId = event.item.turnId;
          sequence.push({ type: 'turn.started', turnId });
        }
        sequence.push(event);
        break;
      case 'item.delta':
        sequence.push(event);
        break;
      case 'completed':
        if (turnId) sequence.push({ type: 'turn.completed', turnId, status: 'completed' });
        break;
      case 'cancelled':
        if (turnId) sequence.push({ type: 'turn.completed', turnId, status: 'cancelled' });
        break;
      default:
        break;
    }
  }
  return sequence;
}

function completedReasoning(sequence: SequenceEvent[], body: string) {
  return sequence.filter(
    (event): event is Extract<SequenceEvent, { type: 'item.completed' }> =>
      event.type === 'item.completed' &&
      event.item.kind === 'reasoning_summary' &&
      event.item.text === body,
  );
}

function reasoningKey(sequence: SequenceEvent[], body: string): string {
  const matches = completedReasoning(sequence, body);
  expect(matches).toHaveLength(1);
  return matches[0]!.item.itemId;
}

function withoutEvent(sequence: SequenceEvent[], predicate: (event: SequenceEvent) => boolean) {
  return sequence.filter((event) => !predicate(event));
}

describe('public driver trace differential', () => {
  it.each([
    [{ type: 'webSearch', results: null }, { kind: 'search' }],
    [
      { type: 'webSearch', results: [] },
      { kind: 'search', resultCount: 0 },
    ],
    [
      { type: 'webSearch', query: 'q'.repeat(241), results: [{ text: 'PRIVATE_RESULT' }] },
      { kind: 'search', query: 'q'.repeat(240), resultCount: 1, truncated: true },
    ],
    [
      { type: 'commandExecution', command: 'x'.repeat(240) },
      { kind: 'command', command: 'x'.repeat(240) },
    ],
    [
      { type: 'commandExecution', command: 'x'.repeat(241) },
      { kind: 'command', command: 'x'.repeat(240), truncated: true },
    ],
    [{ type: 'fileChange' }, { kind: 'file' }],
    [
      { type: 'fileChange', changes: [] },
      { kind: 'file', changeCount: 0 },
    ],
    [
      { type: 'fileChange', changes: Array(1001).fill('PRIVATE_PATH') },
      { kind: 'file', changeCount: 1000, truncated: true },
    ],
  ] as const)('preserves bounded public evidence on native replay %#', async (input, expected) => {
    const trace = sanitized('t3-original-web-search.ndjson')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const record = JSON.parse(line);
        const params = record.frame?.params;
        if (params?.item?.type === 'webSearch') params.item = { id: params.item.id, ...input };
        return JSON.stringify(record);
      })
      .join('\n');
    const port = normalizeCodexTrace(trace);
    expect(await legacySequence(trace)).toEqual(port);
    const details = port.flatMap((event) =>
      event.type === 'item.completed' && event.item.detail ? [event.item.detail] : [],
    );
    expect(details).toEqual([expected]);
    expect(JSON.stringify(port)).not.toContain('PRIVATE_');
  });

  it.each(['t3-original-web-search.ndjson', 'codex-native-research-run.ndjson'] as const)(
    'matches the shipped driver turn/item sequence for %s',
    async (name) => {
      const trace = sanitized(name);
      const legacy = await legacySequence(trace);
      const port = normalizeCodexTrace(trace);

      expect(trace).not.toBe(fixtureText(name));
      expect(port.length).toBeGreaterThan(1);
      expect(port).toEqual(legacy);
      // Both sequences are semantic items only; presentation/identity events never leak in.
      expect(port.some((event) => event.type === 'item.started')).toBe(true);
      expect(JSON.stringify(port)).not.toContain('/home/');
      expect(JSON.stringify(port)).not.toContain('/workspace');
    },
  );

  it('covers text/tool interleaving and commentary/final phases (D1, D2)', () => {
    const port = normalizeCodexTrace(sanitized('t3-original-web-search.ndjson'));
    const items = port.flatMap((event) =>
      event.type === 'item.started' ? [{ ...event.item }] : [],
    );
    expect(items.map((item) => `${item.kind}:${item.phase}`)).toEqual([
      'assistant_text:commentary',
      'web_search:unknown',
      'assistant_text:final_answer',
    ]);

    const research = normalizeCodexTrace(sanitized('codex-native-research-run.ndjson')).flatMap(
      (event) => (event.type === 'item.started' ? [{ ...event.item }] : []),
    );
    expect(research.map((item) => item.phase)).toEqual([
      'commentary',
      'unknown',
      'unknown',
      'commentary',
      'unknown',
      'unknown',
      'partial_answer',
      'final_answer',
    ]);

    // D7 normal-exit side: both recorded turns end as completed, not interrupted.
    for (const name of [
      't3-original-web-search.ndjson',
      'codex-native-research-run.ndjson',
    ] as const)
      expect(normalizeCodexTrace(sanitized(name)).at(-1)).toEqual({
        type: 'turn.completed',
        turnId: expect.any(String),
        status: 'completed',
      });
  });

  it('is deterministic for the same sanitized trace', () => {
    const trace = sanitized('codex-native-research-run.ndjson');
    expect(normalizeCodexTrace(trace)).toEqual(normalizeCodexTrace(trace));
  });

  it('preserves multiple reasoning summaries and the completion snapshot (D3)', async () => {
    const trace = sanitized('t3-reasoning-completed.ndjson');
    const port = normalizeCodexTrace(trace);
    const legacy = await legacySequence(trace);

    const keys = port
      .flatMap((event) =>
        event.type === 'item.completed' && event.item.kind === 'reasoning_summary'
          ? [{ key: event.item.itemId, text: event.item.text, ordinal: event.item.ordinal }]
          : [],
      )
      .filter((item) => item.text !== 'Completion without deltas');
    expect(keys.map((item) => item.text)).toEqual(['Final summary one', 'Summary two']);
    expect(new Set(keys.map((item) => item.key)).size).toBe(2);
    expect(new Set(keys.map((item) => item.ordinal)).size).toBe(2);
    // The delta stream said "Summary one"; the completion snapshot wins.
    expect(port.some((event) => event.type === 'item.delta' && event.delta === 'Summary ')).toBe(
      true,
    );
    expect(port.some((event) => event.type === 'item.delta' && event.delta === 'one')).toBe(true);
    expect(
      port.some((event) => event.type === 'item.delta' && event.delta === 'Final summary one'),
    ).toBe(false);

    // Deliberate difference 2: no synthetic start for the completion-only summary.
    const completionOnlyKey = reasoningKey(port, 'Completion without deltas');
    expect(
      port.some(
        (event) => event.type === 'item.started' && event.item.itemId === completionOnlyKey,
      ),
    ).toBe(false);
    expect(
      legacy.filter(
        (event) => event.type === 'item.started' && event.item.itemId === completionOnlyKey,
      ),
    ).toHaveLength(1);
    expect(port).toEqual(
      withoutEvent(
        legacy,
        (event) => event.type === 'item.started' && event.item.itemId === completionOnlyKey,
      ),
    );
  });

  it('preserves interrupted terminal semantics instead of collapsing to cancelled (D7)', async () => {
    const trace = sanitized('t3-reasoning-interrupted.ndjson');
    const legacy = await legacySequence(trace);
    const port = normalizeCodexTrace(trace);

    const completedStatus = (sequence: SequenceEvent[]) =>
      sequence.flatMap((event) =>
        event.type === 'item.completed' && event.item.kind === 'reasoning_summary'
          ? [event.item.status]
          : [],
      );
    expect(completedStatus(legacy)).toEqual(['cancelled', 'cancelled']);
    expect(completedStatus(port)).toEqual(['interrupted', 'interrupted']);
    expect(legacy.at(-1)).toEqual({
      type: 'turn.completed',
      turnId: expect.any(String),
      status: 'cancelled',
    });
    expect(port.at(-1)).toEqual({
      type: 'turn.completed',
      turnId: expect.any(String),
      status: 'interrupted',
    });

    // Deliberate difference 1: only the interrupted terminal status changes.
    const alignedLegacy = legacy.map((event) => {
      if (event.type === 'turn.completed' && event.status === 'cancelled')
        return { ...event, status: 'interrupted' as const };
      if (event.type === 'item.completed' && event.item.status === 'cancelled')
        return { ...event, item: { ...event.item, status: 'interrupted' as const } };
      return event;
    });
    expect(port).toEqual(alignedLegacy);
  });

  it('keeps session identity and presentation activity out of the semantic sequence', async () => {
    const raw: NativeAgentEvent[] = [];
    const transport = replayTransport(sanitized('t3-original-web-search.ndjson'));
    const driver = new CodexDriver(
      CONNECTION,
      '/offline',
      () => transport as unknown as NativeRpcTransport,
    );
    for await (const event of driver.run({ modelId: 'model', content: 'offline replay' }))
      raw.push(event);

    expect(raw.some((event) => event.type === 'session')).toBe(true);
    expect(raw.some((event) => event.type === 'activity')).toBe(true);

    const port = normalizeCodexTrace(sanitized('t3-original-web-search.ndjson'));
    expect(port.some((event) => (event.type as string) === 'session')).toBe(false);
    expect(port.some((event) => (event.type as string) === 'activity')).toBe(false);
  });

  it('records the uncovered dimensions as a corpus gap, not invented evidence', () => {
    for (const name of FIXTURES) {
      const frames = protocolFrames(sanitized(name));
      // No inbound server requests => no approval or user-input records.
      expect(frames.some((frame) => frame.id !== undefined)).toBe(false);
      expect(
        frames.some((frame) =>
          /requestApproval|requestUserInput|request_permission|elicitation/i.test(
            frame.method ?? '',
          ),
        ),
      ).toBe(false);
      // No in-turn model/effort/tier change notification.
      expect(
        frames.some((frame) =>
          /^(?:turn|session)\/(?:model|effort|config)/i.test(frame.method ?? ''),
        ),
      ).toBe(false);
    }
  });
});
