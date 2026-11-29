import type { MastraDBMessage } from '@mastra/core/agent';
import {
  ASSISTANT_TOOL_DETAIL_MAX_TEXT,
  AssistantToolNameSchema,
  AssistantToolActivityViewSchema,
  type AssistantToolActivityView,
  type AssistantToolDetail,
  type AssistantToolName,
} from '@memoflow/ai-contracts';
import { sanitizeAIContextValue } from '../context/ai-context-assembler';

/**
 * Which argument fields a tool kind may publish as detail. Provider arguments and
 * results never cross this boundary: only identifiers and enum values of a known
 * tool become text, and model-authored free text (a search query, a routine name,
 * a reason) is never projected, so a detail is a finite shape rather than a dump.
 */
const COMMAND_FIELDS: Partial<Record<AssistantToolName, readonly string[]>> = {
  routine_create: ['routineId'],
  routine_set_profile_active: ['profileId', 'active'],
  routine_set_temporary_override: ['routineId'],
  routine_clear_temporary_override: ['routineId'],
  routine_start_protocol: ['methodId'],
  routine_pause_protocol: ['sessionId'],
  routine_resume_protocol: ['sessionId'],
  routine_end_protocol: ['sessionId'],
  notification_execute_action: ['actionKey'],
};

/** Tools whose persisted result carries a bounded list the detail may count. */
const COUNTED_RESULT_TOOLS = new Set<AssistantToolName>(['knowledge_search']);

function readArgs(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

/** Redacts secret-shaped text with the repository-wide context redactor, then caps it. */
function bounded(value: string): { text: string; truncated: boolean } {
  const redacted = String(sanitizeAIContextValue(value)).trim();
  if (redacted.length <= ASSISTANT_TOOL_DETAIL_MAX_TEXT)
    return { text: redacted, truncated: false };
  return { text: `${redacted.slice(0, ASSISTANT_TOOL_DETAIL_MAX_TEXT - 1)}…`, truncated: true };
}

function scalar(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() ? value.trim() : undefined;
  if (typeof value === 'boolean') return value ? 'active' : 'inactive';
  return undefined;
}

function resultCount(value: unknown): number | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const notes = (value as Record<string, unknown>).notes;
  return Array.isArray(notes) ? notes.length : undefined;
}

/**
 * The finite detail a tool call publishes. Returns `undefined` when the tool has
 * no detail kind or the call carried none of the projection's fields, so callers
 * never emit an empty detail.
 */
export function projectAssistantToolDetail(input: {
  toolName: string;
  args?: unknown;
  result?: unknown;
}): AssistantToolDetail | undefined {
  const name = AssistantToolNameSchema.safeParse(input.toolName);
  if (!name.success) return undefined;

  if (COUNTED_RESULT_TOOLS.has(name.data)) {
    const count = resultCount(input.result);
    return count === undefined
      ? undefined
      : {
          kind: 'result',
          resultCount: Math.min(count, 1_000),
          ...(count > 1_000 ? { truncated: true } : {}),
        };
  }

  const fields = COMMAND_FIELDS[name.data];
  const args = readArgs(input.args);
  if (!fields?.length || !args) return undefined;
  const parts = fields.flatMap((field) => {
    const value = scalar(args[field]);
    return value === undefined ? [] : [value];
  });
  if (!parts.length) return undefined;
  const command = bounded([name.data, ...parts].join(' '));
  return {
    kind: 'command',
    command: command.text,
    ...(command.truncated ? { truncated: true } : {}),
  };
}

export function projectAssistantToolActivities(
  content: MastraDBMessage['content'],
): AssistantToolActivityView[] {
  const calls = new Map<string, AssistantToolActivityView>();
  for (const part of content.parts) {
    if (part.type !== 'tool-invocation') continue;
    const call = part.toolInvocation;
    // Only persisted results prove a terminal outcome. Never infer success
    // from a call that has no result (it may have been interrupted).
    if (call.state !== 'result' && call.state !== 'output-error' && call.state !== 'output-denied')
      continue;
    const result: unknown = 'result' in call ? call.result : undefined;
    const failed =
      call.state === 'output-error' ||
      ('isError' in call && call.isError === true) ||
      (result !== null && typeof result === 'object' && 'error' in result);
    const denied = call.state === 'output-denied' || call.approval?.approved === false;
    const detail = projectAssistantToolDetail({
      toolName: call.toolName,
      args: call.args,
      result,
    });
    const activity = AssistantToolActivityViewSchema.safeParse({
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      state: denied ? 'denied' : failed ? 'failed' : 'completed',
      ...(detail ? { detail } : {}),
    });
    if (activity.success) calls.set(activity.data.toolCallId, activity.data);
  }
  return [...calls.values()].slice(-256);
}
