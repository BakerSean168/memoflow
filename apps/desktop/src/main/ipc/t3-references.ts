import { z } from 'zod';

const key = z.strictObject({
  kind: z.enum(['goal', 'task', 'schedule', 'note']),
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
});
const request = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('active') }),
  z.strictObject({ action: z.literal('search'), query: z.string().max(100) }),
  z.strictObject({ action: z.literal('resolve'), keys: z.array(key).min(1).max(30) }),
  z.strictObject({ action: z.literal('open'), key }),
]);
const result = z
  .array(key.extend({ name: z.string().trim().min(1).max(160), source: z.enum(['tab', 'search']) }))
  .max(60);

// Scoped to the chat WebContents. No renderer-selected channel, window, URL or Profile.
export function bindReferences(
  web: Electron.WebContents,
  owner: Electron.WebContents,
  current: () => boolean,
  currentIdentity: () => string | null,
) {
  web.ipc.handle('memoflow:t3-references', async (event, raw: unknown) => {
    const parsed = request.safeParse(raw);
    const identity = currentIdentity();
    const frame = event.senderFrame;
    const valid = () =>
      current() &&
      !!identity &&
      identity === currentIdentity() &&
      !!frame &&
      frame === web.mainFrame &&
      event.sender === web;
    if (!parsed.success || !valid()) return null;
    try {
      const response = await owner.executeJavaScript(
        'window.memoFlowReferenceLookup?.(' +
          JSON.stringify(parsed.data) +
          ',' +
          JSON.stringify(identity) +
          ')',
      );
      if (!valid()) return null;
      const refs = result.parse(response);
      const input = parsed.data;
      if (input.action === 'active' && refs.length > 1) return null;
      const keys =
        input.action === 'open' ? [input.key] : input.action === 'resolve' ? input.keys : null;
      if (
        keys &&
        (keys.length !== refs.length ||
          keys.some((k, i) => k.kind !== refs[i]?.kind || k.id !== refs[i]?.id))
      )
        return null;
      return refs;
    } catch {
      return null;
    }
  });
}
