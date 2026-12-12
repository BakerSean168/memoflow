import { z } from 'zod';

/** Session machine permissions; never a MemoFlow business permission preset. */
export const AIChatPermissionModeSchema = z.enum([
  'approval-required',
  'auto-accept-edits',
  'auto',
  'full-access',
]);
export type AIChatPermissionMode = z.infer<typeof AIChatPermissionModeSchema>;

/** Capabilities of the adapters, not inferred from a model's display name. */
export const AGENT_SUPPORTED_RUNTIME_MODES = {
  // No Codex auto_review equivalent: do not advertise auto as an equivalent mode.
  codex: ['approval-required', 'auto-accept-edits', 'full-access'],
  claude: ['approval-required', 'auto-accept-edits', 'auto', 'full-access'],
  pi: ['approval-required', 'auto-accept-edits', 'full-access'],
  // ACP exposes permission callbacks, but no dependable routine-action classifier.
  dsh: ['approval-required', 'full-access'],
  antigravity: ['approval-required', 'full-access'],
  // Generic ACP stable v1: permission callbacks only, same as the existing ACP path.
  gemini: ['approval-required', 'full-access'],
  opencode: ['approval-required', 'full-access'],
  goose: ['approval-required', 'full-access'],
  // A user-added ACP Agent is generic stable v1: permission callbacks only.
  'custom-acp': ['approval-required', 'full-access'],
} as const satisfies Record<string, readonly AIChatPermissionMode[]>;

export function resolveCompatibleRuntimeMode(
  mode: AIChatPermissionMode,
  supported: readonly AIChatPermissionMode[] = AIChatPermissionModeSchema.options,
): AIChatPermissionMode {
  return supported.includes(mode) ? mode : (supported[0] ?? 'approval-required');
}
