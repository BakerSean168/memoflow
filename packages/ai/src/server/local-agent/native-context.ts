/**
 * Native provider context layering, aligned with T3 Code's Codex `additionalContext`
 * (T3 Code 0b42e2e2: `apps/server/src/provider/CodexDeveloperInstructions.ts` and
 * `packages/effect-codex-app-server/src/client.ts`).
 *
 * Codex accepts a keyed map of `{ kind, value }` entries on `turn/start`. `application`
 * entries are host guidance; `untrusted` entries are user-selected reference material.
 * A single value is silently truncated by Codex above roughly 1,000 tokens, so values
 * are split across ordered keys instead of being inlined into the user message.
 */
export type NativeContextKind = 'application' | 'untrusted';
export interface NativeAgentAdditionalContextEntry {
  readonly kind: NativeContextKind;
  readonly value: string;
}
export type NativeAgentAdditionalContext = Record<string, NativeAgentAdditionalContextEntry>;
/** Codex counts a single `additionalContext` value in UTF-8 bytes / 4 tokens. */
export const NATIVE_CONTEXT_ENTRY_MAX_BYTES = 4_000;
/** Bounded total so a large selection cannot crowd out the conversation. */
export const NATIVE_CONTEXT_TOTAL_MAX_BYTES = 16_000;
const TRUNCATION_MARKER = '\n\n[truncated]';

export interface NativeContextSection {
  readonly key: string;
  readonly value: string;
}

export interface NativeContextSections {
  /** Host policy. Never dropped; oversized values are split across keys. */
  readonly application?: readonly NativeContextSection[];
  /** User-selected reference material. Trimmed first when the budget is exhausted. */
  readonly untrusted?: readonly NativeContextSection[];
}

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

/** Largest prefix that fits `max` bytes without splitting a surrogate pair. */
function bytePrefixLength(value: string, max: number): number {
  if (utf8Bytes(value) <= max) return value.length;
  let low = 0;
  let high = value.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (utf8Bytes(value.slice(0, middle)) <= max) low = middle;
    else high = middle - 1;
  }
  // A lone high surrogate is not a valid cut point; back off one code unit.
  const unit = value.charCodeAt(low - 1);
  return unit >= 0xd800 && unit <= 0xdbff ? low - 1 : low;
}

function splitByBytes(value: string, max: number): string[] {
  const chunks: string[] = [];
  let rest = value;
  while (utf8Bytes(rest) > max) {
    const end = bytePrefixLength(rest, max);
    if (end <= 0) break;
    chunks.push(rest.slice(0, end));
    rest = rest.slice(end);
  }
  if (rest.length > 0) chunks.push(rest);
  return chunks;
}

function orderedKey(key: string, index: number, total: number): string {
  if (total === 1) return key;
  return `${key}_${String(index + 1).padStart(2, '0')}`;
}

/**
 * Compose provider context entries.
 *
 * Trim order matches T3: dynamic (`untrusted`) material loses its tail first; host
 * `application` guidance is preserved. User text is never part of this structure, so
 * trimming cannot remove it.
 */
export function buildNativeAdditionalContext(
  sections: NativeContextSections,
  limits: { entryBytes?: number; totalBytes?: number } = {},
): NativeAgentAdditionalContext {
  const entryBytes = limits.entryBytes ?? NATIVE_CONTEXT_ENTRY_MAX_BYTES;
  const totalBytes = limits.totalBytes ?? NATIVE_CONTEXT_TOTAL_MAX_BYTES;
  const context: NativeAgentAdditionalContext = {};
  let used = 0;

  for (const section of sections.application ?? []) {
    if (section.value.length === 0) continue;
    const chunks = splitByBytes(section.value, entryBytes);
    for (const [index, chunk] of chunks.entries()) {
      const key = orderedKey(section.key, index, chunks.length);
      context[key] = { kind: 'application', value: chunk };
      used += utf8Bytes(chunk);
    }
  }

  for (const section of sections.untrusted ?? []) {
    if (section.value.length === 0) continue;
    const remaining = totalBytes - used;
    if (remaining <= utf8Bytes(TRUNCATION_MARKER)) break;
    const chunks = splitByBytes(section.value, Math.min(entryBytes, remaining));
    let truncated = false;
    for (const [index, chunk] of chunks.entries()) {
      const available = totalBytes - used;
      if (available <= 0) {
        truncated = true;
        break;
      }
      let value = chunk;
      if (utf8Bytes(value) > available) {
        const markerBytes = utf8Bytes(TRUNCATION_MARKER);
        const body = bytePrefixLength(value, Math.max(0, available - markerBytes));
        value = body > 0 ? `${value.slice(0, body)}${TRUNCATION_MARKER}` : '';
        truncated = true;
      }
      if (value.length === 0) break;
      const key = orderedKey(section.key, index, chunks.length);
      context[key] = { kind: 'untrusted', value };
      used += utf8Bytes(value);
    }
    if (truncated) break;
  }

  return context;
}

/** Flatten context for providers whose protocol has no keyed context field. */
export function formatNativeAdditionalContext(
  context: NativeAgentAdditionalContext | undefined,
  kinds: readonly NativeContextKind[] = ['application', 'untrusted'],
): string | undefined {
  if (!context) return undefined;
  const parts = Object.entries(context)
    .filter(([, entry]) => kinds.includes(entry.kind))
    .map(([key, entry]) => `[${key}]\n${entry.value}`);
  return parts.length === 0 ? undefined : parts.join('\n\n');
}
