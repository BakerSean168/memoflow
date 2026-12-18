import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { sanitizeTrace } from './sanitize-trace';

interface TraceLine {
  type?: string;
  label?: string;
  frame?: {
    method?: string;
    params?: {
      threadId?: string;
      turnId?: string;
      itemId?: string;
      item?: { id?: string; type?: string; phase?: string };
      turn?: { id?: string; status?: string };
      status?: string;
    };
  };
}

const FIXTURES = [
  't3-original-web-search.ndjson',
  'codex-native-research-run.ndjson',
  't3-reasoning-completed.ndjson',
  't3-reasoning-interrupted.ndjson',
] as const;

const SENSITIVE_LITERALS: Record<(typeof FIXTURES)[number], readonly string[]> = {
  't3-original-web-search.ndjson': [
    '01a0d5ee-87e4-7461-9ab7-5c316b503107',
    'msg_03bceefdcc0be4af016ab5be1abc7887d09187d9bc35241854',
    '/home/replay-user',
    'rollout-2026',
    'replay-host',
    't3code_desktop/0.156.1',
  ],
  'codex-native-research-run.ndjson': [
    '0190aaaa-0000-7000-8000-000000000001',
    '0190aaaa-0000-7000-8000-000000000101',
    'msg_1150_final',
    'ws_1150_search_1',
    '/home/fixture-user',
    'memoflow_desktop/0.156.1',
  ],
  't3-reasoning-completed.ndjson': [
    '0190aaaa-0000-7000-8000-000000000001',
    '0190aaaa-0000-7000-8000-000000000101',
    '/workspace',
    'after-thought',
    '"processId":"42"',
  ],
  't3-reasoning-interrupted.ndjson': [
    '0190aaaa-0000-7000-8000-000000000001',
    '0190aaaa-0000-7000-8000-000000000101',
    '/workspace',
    'after-thought',
    '"processId":"42"',
  ],
};

function fixture(name: string): string {
  return readFileSync(fileURLToPath(new URL(`../__fixtures__/${name}`, import.meta.url)), 'utf8');
}

function parseLines(text: string): TraceLine[] {
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as TraceLine);
}

function eventRefs(line: TraceLine): string[] {
  const params = line.frame?.params;
  return [
    params?.threadId,
    params?.turnId,
    params?.itemId,
    params?.item?.id,
    params?.turn?.id,
  ].filter((value): value is string => typeof value === 'string' && value.length > 0);
}

function assertSameIdRelationships(raw: TraceLine[], clean: TraceLine[]): void {
  const rawRefs = raw.flatMap(eventRefs);
  const cleanRefs = clean.flatMap(eventRefs);
  expect(cleanRefs).toHaveLength(rawRefs.length);
  const relations = new Map<string, string>();
  rawRefs.forEach((identifier, index) => {
    const normalized = cleanRefs[index]!;
    expect(normalized).toMatch(/^<id:\d+>$/);
    const previous = relations.get(identifier);
    if (previous === undefined) relations.set(identifier, normalized);
    else expect(normalized).toBe(previous);
  });
  // An injective mapping keeps distinct turns/items distinct.
  expect(new Set(relations.values()).size).toBe(relations.size);
}

describe('sanitizeTrace', () => {
  it.each(FIXTURES)('is byte-deterministic and idempotent for %s', (name) => {
    const raw = fixture(name);
    const once = sanitizeTrace(raw);
    expect(sanitizeTrace(raw)).toBe(once);
    expect(sanitizeTrace(once)).toBe(once);
    expect(once).not.toBe(raw);
  });

  it.each(FIXTURES)('preserves event, turn and item structure for %s', (name) => {
    const raw = fixture(name);
    const clean = sanitizeTrace(raw);
    const rawLines = parseLines(raw);
    const cleanLines = parseLines(clean);
    expect(cleanLines).toHaveLength(rawLines.length);
    const projection = (line: TraceLine) => ({
      type: line.type ?? null,
      label: line.label ?? null,
      method: line.frame?.method ?? null,
      itemType: line.frame?.params?.item?.type ?? null,
      itemPhase: line.frame?.params?.item?.phase ?? null,
      turnStatus: line.frame?.params?.turn?.status ?? line.frame?.params?.status ?? null,
    });
    expect(cleanLines.map(projection)).toEqual(rawLines.map(projection));
    assertSameIdRelationships(rawLines, cleanLines);
  });

  it('removes random ids, clocks, absolute paths and session/machine identity', () => {
    const thread = '01a0d5ee-87e4-7461-9ab7-5c316b503107';
    const item = 'msg_03bceefdcc0be4af016ab5be1abc7887d09187d9bc35241854';
    const raw = [
      JSON.stringify({
        type: 'emit_inbound',
        frame: {
          method: 'turn/started',
          params: {
            threadId: thread,
            turnId: '01a0d5ee-8888-7d30-8f2b-68fe28f521bc',
            sessionId: 'session-b3f1',
            itemId: item,
            cwd: '/home/alice/work/memoflow',
            createdAt: 1790295574,
            emittedAtMs: 1790295574652,
            durationMs: 10290,
          },
        },
      }),
      JSON.stringify({
        type: 'credential',
        accessToken: 'sk-live-abcdefghijklmnop',
        refreshToken: 'rt_live_abcdefghijkl',
        authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9',
        email: 'alice@example.com',
        userAgent: 'memoflow_desktop/1.0 (Linux 6.1; x86_64)',
        path: '/home/alice/.codex/sessions/rollout-2026-09-24.jsonl',
      }),
      JSON.stringify({
        type: 'emit_inbound',
        frame: {
          method: 'item/agentMessage/delta',
          params: {
            threadId: thread,
            itemId: item,
            delta: `read /home/alice/.ssh/id_rsa then use sk-live-abcdefghijklmnop (${item})`,
          },
        },
      }),
    ].join('\n');
    const clean = sanitizeTrace(raw);
    for (const secret of [
      thread,
      '01a0d5ee-8888-7d30-8f2b-68fe28f521bc',
      item,
      '/home/alice',
      'session-b3f1',
      'sk-live-abcdefghijklmnop',
      'rt_live_abcdefghijkl',
      'eyJhbGciOiJIUzI1NiJ9',
      'alice@example.com',
      'memoflow_desktop/1.0',
    ])
      expect(clean).not.toContain(secret);
    expect(clean).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/i);
    expect(clean).not.toContain('/home/');
    expect(clean).not.toContain('/workspace');
    expect(clean).toContain('<redacted>');
    expect(clean).toContain('<path>');
    expect(clean).toContain('<id:1>');
    expect(clean).toContain('<id:2>');
    expect(clean).toContain('"emittedAtMs":0');
    expect(clean).toContain('"durationMs":0');
    expect(parseLines(clean)).toHaveLength(3);
  });

  it('numbers first-seen event ids in appearance order', () => {
    const first = '11111111-1111-4111-8111-111111111111';
    const second = '22222222-2222-4222-8222-222222222222';
    const raw = [
      JSON.stringify({
        type: 'emit_inbound',
        frame: { method: 'turn/started', params: { threadId: second, turnId: first } },
      }),
      JSON.stringify({
        type: 'emit_inbound',
        frame: { method: 'turn/completed', params: { threadId: second, turnId: first } },
      }),
    ].join('\n');
    const clean = sanitizeTrace(raw);
    expect(clean.match(/"threadId":"<id:1>"/g)).toHaveLength(2);
    expect(clean.match(/"turnId":"<id:2>"/g)).toHaveLength(2);
    expect(clean).not.toContain(first);
    expect(clean).not.toContain(second);
  });

  it.each(FIXTURES)('drops the known sensitive literals in %s', (name) => {
    const clean = sanitizeTrace(fixture(name));
    for (const literal of SENSITIVE_LITERALS[name]) expect(clean).not.toContain(literal);
    expect(clean).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    expect(clean).not.toContain('/home/');
    expect(clean).not.toContain('/workspace');
    expect(clean).toContain('<redacted>');
  });
});
