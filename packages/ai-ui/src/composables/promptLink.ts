/** T3 Code caps a shareable prompt at 8,000 characters. */
export const PROMPT_LINK_MAX_PROMPT_LENGTH = 8_000;

/**
 * Shareable new-chat link carrying a prompt, ported from T3 Code's "copy prompt
 * link" message action. Returns null when the prompt is empty, too long, or the
 * current renderer has no http(s) origin to share (for example Electron loads
 * the renderer from `file:`).
 */
export function promptLinkFor(prompt: string, origin = shareableOrigin()): string | null {
  const trimmed = prompt.trim();
  if (!trimmed || trimmed.length > PROMPT_LINK_MAX_PROMPT_LENGTH) return null;
  if (!origin) return null;
  const url = new URL('/', origin);
  url.searchParams.set('prompt', trimmed);
  return url.toString();
}

function shareableOrigin(): string | null {
  if (typeof window === 'undefined') return null;
  const { protocol, origin } = window.location;
  return protocol === 'http:' || protocol === 'https:' ? origin : null;
}
