import {
  decodeMobilePairingInvite,
  MOBILE_PAIRING_URI_PREFIX,
  parseMobilePairingQrUri,
} from '@memoflow/desktop-contracts/mobile-pairing';

const T3_BROWSER_PAIR_PATH = '/pair';
const MAX_URL_LENGTH = 8192;

function hasUnsafeControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Normalize a paired desktop T3 origin: an http(s) URL without embedded
 * credentials, path, query or hash.
 */
function normalizeT3BrowserOrigin(rawOrigin: unknown): string | null {
  if (
    typeof rawOrigin !== 'string' ||
    rawOrigin.length === 0 ||
    rawOrigin.length > MAX_URL_LENGTH
  ) {
    return null;
  }
  if (hasUnsafeControlChars(rawOrigin)) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawOrigin);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  if (parsed.hostname.length === 0) return null;
  if (parsed.pathname !== '' && parsed.pathname !== '/') return null;
  if (parsed.search !== '' || parsed.hash !== '') return null;
  return parsed.origin;
}

/**
 * Build an upstream T3 native browser pairing URL (`/pair#token=<credential>`).
 * Allows plain `http:` and `https:` origins without embedded credentials and
 * adds no custom LAN or plaintext restriction (the invite validation in
 * `resolveBrowserInvite` owns that policy).
 */
export function buildNativeT3PairingUrl(origin: string, credential: string): string {
  const normalizedOrigin = normalizeT3BrowserOrigin(origin);
  if (!normalizedOrigin) {
    throw new TypeError('Pairing origin must be an http(s) URL without embedded credentials');
  }
  if (typeof credential !== 'string' || credential.trim().length === 0) {
    throw new TypeError('Pairing credential is required');
  }
  return `${normalizedOrigin}${T3_BROWSER_PAIR_PATH}#token=${encodeURIComponent(credential)}`;
}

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
