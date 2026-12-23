import {
  CloudAuthResponseSchema,
  type CloudSessionClientPort,
  type CloudSessionState,
} from '@memoflow/cloud-auth-contracts';
import { sha256Hex } from '@memoflow/shared-primitives';
import type { WebRuntime } from './runtime';
import { isGuestRuntime } from './runtime';
import { sessionSnapshotStore } from './token-store';

const snapshotSchema = CloudAuthResponseSchema.pick({ account: true, session: true });

/** Only a transport failure can reuse the last server-confirmed identity. */
export async function resolveStartupSession(
  runtime: WebRuntime,
  client: Pick<CloudSessionClientPort, 'getSession'>,
): Promise<CloudSessionState | null> {
  // Guest mode must not make any account request or read cloud credentials.
  if (isGuestRuntime(runtime)) return null;
  const token = runtime.getToken();
  const origin = runtime.authBaseUrl;
  const result = await client.getSession();
  const live = result.ok ? result.data : null;
  if (runtime.mode !== 'bundled') return live;
  if (origin !== runtime.authBaseUrl || token !== runtime.getToken()) return null;
  if (!token) return null;

  try {
    const store = await sessionSnapshotStore(origin, runtime.profile ?? 'default');
    if (
      !result.ok &&
      result.error.code === 'NETWORK_ERROR' &&
      result.error.context?.status == null
    ) {
      const raw = await store.load();
      if (!raw) return null;
      const cached = JSON.parse(raw);
      if (cached.tokenHash !== (await sha256Hex(token))) return null;
      const parsed = snapshotSchema.safeParse(cached);
      if (
        !parsed.success ||
        !parsed.data.session ||
        Date.parse(parsed.data.session.expiresAt) <= Date.now()
      )
        return null;
      return parsed.data;
    }
    if (live?.account && live.session) {
      await store.save(JSON.stringify({ ...live, tokenHash: await sha256Hex(token) }));
    } else if (
      result.ok ||
      result.error.code === 'UNAUTHORIZED' ||
      result.error.context?.status === 401 ||
      result.error.context?.status === 403
    ) {
      await store.clear();
    }
  } catch {
    // Missing, corrupt or inaccessible secure storage must never block a live session.
  }
  return live;
}
