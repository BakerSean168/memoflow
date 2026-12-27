import { parsePairingInvite } from './mobile/pairing-invite';
import { buildNativeT3PairingUrl } from './mobile/t3/browser-session';

export function resolveBrowserInvite(input: string) {
  const parsed = parsePairingInvite(input);
  if (!parsed.ok) return { error: 'invalid' } as const;
  const { baseUrl, credential, expiresAtMillis } = parsed.invite;
  const { origin, protocol, hostname } = new URL(baseUrl);
  if (protocol !== 'https:' && hostname !== '127.0.0.1' && hostname !== '[::1]') {
    return { error: 'insecure' } as const;
  }
  return {
    origin,
    pairingUrl: () => Date.now() < expiresAtMillis ? buildNativeT3PairingUrl(origin, credential) : null,
  } as const;
}
