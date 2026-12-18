// Ported from pingdotgg/t3code (MIT) at baseline 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5; upstream path recorded in THIRD_PARTY_NOTICES.md.
import type * as schema from '@agentclientprotocol/sdk';
import type { LocalAgentRequest } from '@memoflow/ai-contracts';

/**
 * Port of T3 `provider-acp/src/server/elicitationForm.ts`.
 *
 * ACP elicitation is the only protocol-native question channel (permission is
 * an approval, not a questionnaire). MemoFlow's `user_input` request carries
 * single choice, multi choice and free text, so the form schema is reduced to
 * those shapes. Anything outside the supported subset is declined on the wire
 * instead of being shown as a misleading question.
 */

const MAX_QUESTIONS = 10;
const MAX_OPTIONS = 30;
const MAX_PROMPT = 4_000;
const MAX_VALUE = 8000;

type Field =
  | { name: string; kind: 'text'; prompt: string }
  | { name: string; kind: 'single'; prompt: string; options: { label: string; value: string }[] }
  | { name: string; kind: 'multi'; prompt: string; options: { label: string; value: string }[] };

export interface AcpElicitationForm {
  request: Extract<LocalAgentRequest, { type: 'user_input' }>;
  fields: Field[];
  required: Set<string>;
}

export type AcpElicitationOutcome =
  | { type: 'form'; form: AcpElicitationForm }
  | { type: 'decline' }
  | { type: 'cancel' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function labels(raw: unknown): { label: string; value: string }[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const options: { label: string; value: string }[] = [];
  for (const entry of raw) {
    if (typeof entry === 'string') options.push({ label: entry, value: entry });
    else if (isRecord(entry) && typeof entry.const === 'string') {
      options.push({
        label: typeof entry.title === 'string' && entry.title ? entry.title : entry.const,
        value: entry.const,
      });
    } else return undefined;
  }
  if (options.length === 0 || options.length > MAX_OPTIONS) return undefined;
  if (new Set(options.map((option) => option.label)).size !== options.length) return undefined;
  return options;
}

function field(name: string, prompt: string, raw: unknown): Field | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.type === 'string') {
    const options = labels(raw.enum) ?? labels(raw.oneOf);
    return options ? { name, kind: 'single', prompt, options } : { name, kind: 'text', prompt };
  }
  if (raw.type === 'array' && isRecord(raw.items)) {
    const options = labels(raw.items.enum) ?? labels(raw.items.anyOf);
    return options ? { name, kind: 'multi', prompt, options } : undefined;
  }
  return undefined;
}

/**
 * Convert an elicitation request into MemoFlow's question contract. URL mode,
 * non-form modes, unsupported property types and ambiguous labels all decline:
 * the Agent then knows the client cannot answer rather than receiving a guess.
 */
export function acpElicitationRequest(
  params: schema.CreateElicitationRequest,
): AcpElicitationOutcome {
  if (params.mode !== 'form') return { type: 'decline' };
  const form = params as { requestedSchema: schema.ElicitationSchema };
  const schemaObject = isRecord(form.requestedSchema) ? form.requestedSchema : undefined;
  const properties =
    schemaObject && isRecord(schemaObject.properties) ? schemaObject.properties : undefined;
  if (!properties) return { type: 'decline' };
  const names = Object.keys(properties);
  if (names.length === 0 || names.length > MAX_QUESTIONS) return { type: 'decline' };
  const prompt = typeof params.message === 'string' ? params.message.slice(0, MAX_PROMPT) : '';
  if (!prompt) return { type: 'decline' };
  const fields: Field[] = [];
  for (const name of names) {
    const parsed = field(name, prompt, properties[name]);
    if (!parsed) return { type: 'decline' };
    fields.push(parsed);
  }
  const required = new Set(
    Array.isArray(schemaObject?.required)
      ? schemaObject.required.filter((value): value is string => typeof value === 'string')
      : [],
  );
  return {
    type: 'form',
    form: {
      request: {
        type: 'user_input',
        requestId: '',
        questions: fields.map((entry) => ({
          id: entry.name,
          prompt: entry.prompt,
          options: entry.kind === 'text' ? [] : entry.options.map((option) => option.label),
        })),
      },
      fields,
      required,
    },
  };
}

/**
 * Map the UI answer back to elicitation content. Missing required fields,
 * unknown values and multi-select on a single-choice field decline the whole
 * request; the Agent must not receive a partially invented form response.
 */
export function acpElicitationResponse(
  form: AcpElicitationForm,
  answers: readonly { questionId: string; values: readonly string[] }[],
): schema.CreateElicitationResponse {
  const byId = new Map(answers.map((answer) => [answer.questionId, answer.values]));
  const content: Record<string, string | string[]> = {};
  for (const entry of form.fields) {
    const values = byId.get(entry.name) ?? [];
    if (values.length === 0) {
      if (form.required.has(entry.name)) return { action: 'decline' };
      continue;
    }
    if (entry.kind === 'text') {
      const text = values[0]?.slice(0, MAX_VALUE);
      if (values.length !== 1 || !text) return { action: 'decline' };
      content[entry.name] = text;
      continue;
    }
    if (entry.kind === 'single') {
      if (values.length !== 1) return { action: 'decline' };
      const option = entry.options.find((candidate) => candidate.label === values[0]);
      if (!option) return { action: 'decline' };
      content[entry.name] = option.value;
      continue;
    }
    const resolved = values.map((value) => entry.options.find((option) => option.label === value));
    if (resolved.some((option) => !option)) return { action: 'decline' };
    content[entry.name] = resolved.map((option) => option!.value);
  }
  return { action: 'accept', content };
}
