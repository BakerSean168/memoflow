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
/**
 * The one context budget (T3 `DEFAULT_HANDOFF_TOKEN_CAP`, 16k tokens at four
 * bytes per token). Host policy, this turn's explicit selections and a switch
 * handoff digest all draw from this single pool in priority order, so a large
 * digest can never silently crowd out what the user just selected.
 */
export const NATIVE_CONTEXT_TOTAL_MAX_BYTES = 64_000;
const TRUNCATION_MARKER = '\n\n[truncated]';

export interface NativeContextSection {
  readonly key: string;
  readonly kind: NativeContextKind;
  readonly value: string;
}

/** What the shared budget kept for one requested section, recorded during allocation. */
export interface NativeContextSectionAllocation {
  readonly status: 'assembled' | 'omitted';
  /** Exact payload entry keys owned by this section, in payload order. */
  readonly keys: readonly string[];
  /** UTF-8 bytes of the payload entries owned by this section, marker inclusive. */
  readonly bytes: number;
  /** A tail of the requested section was cut (by its profile or the shared budget). */
  readonly truncated: boolean;
  readonly reason?: 'budget' | 'empty';
}

export interface NativeContextAllocation {
  readonly context: NativeAgentAdditionalContext;
  /** One allocation per requested section, in request order. */
  readonly sections: readonly NativeContextSectionAllocation[];
  /** Total UTF-8 bytes of every payload value; never exceeds `totalBytes`. */
  readonly bytes: number;
}

export function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

/** Largest prefix that fits `max` bytes without splitting a code point. */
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

export interface NativeContextLimits {
  /** Byte cap of a single payload value (Codex chunks above it). */
  readonly entryBytes?: number;
  /** The shared budget all sections draw from. */
  readonly totalBytes?: number;
  /**
   * Section profile that sizes its own payload (a switch handoff digest
   * carries its own counts and recovery list). Return the value to place for
   * a section, or `undefined` to keep `section.value` unchanged.
   * `sectionValueKey` restricts the profile to one section key, so a profile
   * can never rewrite another section's content.
   */
  readonly sectionValueKey?: string;
  readonly sectionValue?: (
    section: NativeContextSection,
    remainingBytes: number,
  ) => string | undefined;
  /**
   * Inspect the payload actually allocated for a profiled section (its entry
   * keys and byte count) so the profile can reconcile its own report against
   * the real payload; may throw to refuse an inconsistent assembly.
   */
  readonly sectionSettled?: (
    section: NativeContextSection,
    index: number,
    actual: {
      readonly keys: readonly string[];
      /** UTF-8 bytes of the payload entries, marker inclusive. */
      readonly bytes: number;
      readonly truncated: boolean;
      /** The payload entries this section owns, keyed and verbatim. */
      readonly entries: ReadonlyArray<readonly [string, NativeAgentAdditionalContextEntry]>;
    },
  ) => void;
}

/**
 * Allocate the shared provider context budget once, in priority order.
 *
 * Every section is charged the UTF-8 bytes its entries occupy; the profile is
 * offered exactly the bytes that remain, so a bounded profile (the switch
 * handoff digest) and the payload can never disagree. Earlier sections are
 * kept whole, the section that exhausts the budget loses its tail (marked),
 * and lower-priority sections after it are dropped. The returned payload and
 * the per-section allocations come from the same pass, so a receipt or any
 * other projection never reverse-engineers the payload by key prefix.
 * User text is never part of this structure, so trimming cannot remove it.
 */
export function allocateNativeContext(
  sections: readonly NativeContextSection[],
  limits: NativeContextLimits = {},
): NativeContextAllocation {
  const entryBytes = limits.entryBytes ?? NATIVE_CONTEXT_ENTRY_MAX_BYTES;
  const totalBytes = limits.totalBytes ?? NATIVE_CONTEXT_TOTAL_MAX_BYTES;
  const markerBytes = utf8Bytes(TRUNCATION_MARKER);
  const context: NativeAgentAdditionalContext = {};
  const allocations: NativeContextSectionAllocation[] = [];
  let used = 0;
  let exhausted = false;

  for (const section of sections) {
    if (section.value.length === 0) {
      allocations.push({
        status: 'omitted',
        keys: [],
        bytes: 0,
        truncated: false,
        reason: 'empty',
      });
      continue;
    }
    const remaining = totalBytes - used;
    // A section cannot be represented by less than the marker: budget spent.
    if (exhausted || remaining <= markerBytes) {
      exhausted = true;
      allocations.push({
        status: 'omitted',
        keys: [],
        bytes: 0,
        truncated: false,
        reason: 'budget',
      });
      continue;
    }
    const profiled =
      limits.sectionValue &&
      (limits.sectionValueKey === undefined || limits.sectionValueKey === section.key)
        ? limits.sectionValue(section, remaining)
        : undefined;
    const source = profiled ?? section.value;
    // A profile may itself decline the section (a digest that fits nothing).
    if (source.length === 0) {
      allocations.push({
        status: 'omitted',
        keys: [],
        bytes: 0,
        truncated: false,
        reason: 'budget',
      });
      continue;
    }
    // A section that cannot fit whole loses its tail to the marker, so the
    // provider is told material was omitted instead of silently cut.
    const cutByBudget = utf8Bytes(source) > remaining;
    const value = cutByBudget
      ? `${source.slice(0, bytePrefixLength(source, remaining - markerBytes))}${TRUNCATION_MARKER}`
      : source;
    const keys: string[] = [];
    let bytes = 0;
    const chunks = splitByBytes(value, entryBytes);
    for (const [index, chunk] of chunks.entries()) {
      const available = totalBytes - used;
      if (available <= 0) break;
      let kept = chunk;
      if (utf8Bytes(kept) > available) {
        const body = bytePrefixLength(kept, available - markerBytes);
        kept = body > 0 ? `${kept.slice(0, body)}${TRUNCATION_MARKER}` : '';
      }
      if (kept.length === 0) break;
      const allocKey = orderedKey(section.key, index, chunks.length);
      context[allocKey] = { kind: section.kind, value: kept };
      keys.push(allocKey);
      used += utf8Bytes(kept);
      bytes += utf8Bytes(kept);
    }
    // A tail cut anywhere in this section means lower-priority sections cannot fit.
    const truncated = cutByBudget || bytes !== utf8Bytes(value) || value !== section.value;
    allocations.push({
      status: keys.length ? 'assembled' : 'omitted',
      keys,
      bytes,
      truncated,
      ...(keys.length ? {} : { reason: 'budget' as const }),
    });
    if (
      limits.sectionSettled &&
      (limits.sectionValueKey === undefined || limits.sectionValueKey === section.key)
    )
      limits.sectionSettled(section, allocations.length - 1, {
        keys,
        bytes,
        truncated,
        entries: keys.map((key) => [key, context[key]!] as const),
      });
    if (truncated) exhausted = true;
  }
  return { context, sections: allocations, bytes: used };
}

/** Payload only, for callers that drive a provider without receipts. */
export function buildNativeAdditionalContext(
  sections: readonly NativeContextSection[],
  limits: NativeContextLimits = {},
): NativeAgentAdditionalContext {
  return allocateNativeContext(sections, limits).context;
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
