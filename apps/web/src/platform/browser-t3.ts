import {
  decodeMobilePairingInvite,
  MOBILE_PAIRING_URI_PREFIX,
  parseMobilePairingQrUri,
} from '@memoflow/desktop-contracts/mobile-pairing';
import { buildNativeT3PairingUrl } from './mobile/t3/browser-session';

export function resolveBrowserInvite(input: string) {
  const raw = input.trim();
  if (raw.length > 8192) return { error: 'invalid' } as const;
  let invite;
  try {
    invite = decodeMobilePairingInvite(
      raw.startsWith(MOBILE_PAIRING_URI_PREFIX) ? parseMobilePairingQrUri(raw) : raw,
    );
  } catch {
    return { error: 'invalid' } as const;
  }
  const { baseUrl, credential, expiresAt } = invite;
  const { origin, protocol, hostname } = new URL(baseUrl);
  if (protocol !== 'https:' && hostname !== '127.0.0.1' && hostname !== '[::1]') {
    return { error: 'insecure' } as const;
  }
  return {
    origin,
    pairingUrl: () =>
      Date.now() < Date.parse(expiresAt) ? buildNativeT3PairingUrl(origin, credential) : null,
  } as const;
}
