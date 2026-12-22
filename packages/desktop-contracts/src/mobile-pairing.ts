import { z } from 'zod';

/**
 * One-time desktop→mobile pairing invite payload (#1690 B2-a1).
 *
 * The encoded string is `MFPAIR1:<base64url(json)>`; the QR code carries
 * `memoflow://pair?code=<encoded>`. Only a restricted one-time pairing
 * credential issued by the T3 pairing adapter is ever placed here — the
 * desktop bootstrap credential and any bearer token never enter this payload.
 */
export const MOBILE_PAIRING_INVITE_VERSION = 1;
export const MOBILE_PAIRING_INVITE_PREFIX = 'MFPAIR1:';
export const MOBILE_PAIRING_URI_PREFIX = 'memoflow://pair?code=';

export const MobilePairingBaseUrlSchema = z
  .string()
  .min(1)
  .refine((value) => {
    try {
      const url = new URL(value);
      return (
        (url.protocol === 'http:' || url.protocol === 'https:') &&
        url.hostname.length > 0 &&
        url.username.length === 0 &&
        url.password.length === 0
      );
    } catch {
      return false;
    }
  }, 'baseUrl must be an http(s) URL without embedded credentials');

const NonEmptyIdSchema = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => value.trim().length > 0, 'must be non-empty');

export const MobilePairingInvitePayloadSchema = z
  .strictObject({
    version: z.literal(MOBILE_PAIRING_INVITE_VERSION),
    baseUrl: MobilePairingBaseUrlSchema,
    environmentId: NonEmptyIdSchema,
    identityId: NonEmptyIdSchema,
    profileId: NonEmptyIdSchema,
    grantId: NonEmptyIdSchema,
    credential: NonEmptyIdSchema,
    label: z
      .string()
      .min(1)
      .max(80)
      .refine((value) => value.trim().length > 0, 'label must be non-empty')
      .optional(),
    expiresAt: z
      .string()
      .min(1)
      .refine((value) => Number.isFinite(Date.parse(value)), 'expiresAt must be a timestamp'),
  })
  .superRefine((payload, ctx) => {
    if (payload.label !== undefined && payload.label.trim().length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['label'],
        message: 'label must be non-empty',
      });
    }
  });

export type MobilePairingInvitePayload = z.infer<typeof MobilePairingInvitePayloadSchema>;

function normalizeBaseUrl(value: string): string {
  const url = new URL(value);
  return url.origin;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}

function fromBase64Url(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/u.test(value) || value.length % 4 === 1) {
    throw new Error('Invalid mobile pairing invite encoding');
  }
  const padded =
    value.replace(/-/gu, '+').replace(/_/gu, '/') + '='.repeat((4 - (value.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw new Error('Invalid mobile pairing invite encoding');
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function parsePayload(value: unknown, now: number): MobilePairingInvitePayload {
  const parsed = MobilePairingInvitePayloadSchema.safeParse(value);
  if (!parsed.success) throw new Error('Invalid mobile pairing invite payload');
  if (Date.parse(parsed.data.expiresAt) <= now) {
    throw new Error('Mobile pairing invite expired');
  }
  return Object.freeze({
    ...parsed.data,
    baseUrl: normalizeBaseUrl(parsed.data.baseUrl),
  });
}

/** Validate and encode an invite payload; expiry must still be in the future. */
export function encodeMobilePairingInvite(
  payload: MobilePairingInvitePayload,
  options: { now?: number } = {},
): string {
  const normalized = parsePayload(payload, options.now ?? Date.now());
  const encoded = toBase64Url(new TextEncoder().encode(JSON.stringify(normalized)));
  return `${MOBILE_PAIRING_INVITE_PREFIX}${encoded}`;
}

/** Decode and strictly validate an invite code, rejecting tampered/expired invites. */
export function decodeMobilePairingInvite(
  code: string,
  options: { now?: number } = {},
): MobilePairingInvitePayload {
  if (typeof code !== 'string' || !code.startsWith(MOBILE_PAIRING_INVITE_PREFIX)) {
    throw new Error('Invalid mobile pairing invite prefix');
  }
  const encoded = code.slice(MOBILE_PAIRING_INVITE_PREFIX.length);
  if (encoded.length === 0) throw new Error('Invalid mobile pairing invite encoding');
  let json: string;
  try {
    json = new TextDecoder('utf-8', { fatal: true }).decode(fromBase64Url(encoded));
  } catch {
    throw new Error('Invalid mobile pairing invite encoding');
  }
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new Error('Invalid mobile pairing invite payload');
  }
  return parsePayload(value, options.now ?? Date.now());
}

/** Build the QR URI the mobile app scans: `memoflow://pair?code=<encoded>`. */
export function createMobilePairingQrUri(code: string): string {
  if (typeof code !== 'string' || !code.startsWith(MOBILE_PAIRING_INVITE_PREFIX)) {
    throw new Error('Invalid mobile pairing invite prefix');
  }
  return `${MOBILE_PAIRING_URI_PREFIX}${encodeURIComponent(code)}`;
}

/** Extract the invite code from a scanned `memoflow://pair?code=...` URI. */
export function parseMobilePairingQrUri(uri: string): string {
  if (typeof uri !== 'string' || !uri.startsWith(MOBILE_PAIRING_URI_PREFIX)) {
    throw new Error('Invalid mobile pairing QR URI');
  }
  const code = decodeURIComponent(uri.slice(MOBILE_PAIRING_URI_PREFIX.length));
  if (!code.startsWith(MOBILE_PAIRING_INVITE_PREFIX)) {
    throw new Error('Invalid mobile pairing invite prefix');
  }
  return code;
}

export const MobilePairingGrantSchema = z
  .strictObject({
    id: z.string().min(1).max(512),
    scopes: z.array(z.string().min(1)).max(64),
    label: z.string().min(1).max(80).optional(),
    subject: z.string().min(1).max(512).optional(),
    createdAt: z.string().min(1),
    expiresAt: z.string().min(1),
    profileId: z.string().min(1).max(128),
    identityId: z.string().min(1).max(512),
    environmentId: z.string().min(1).max(512),
  })
  .strict();
export type MobilePairingGrantDTO = z.infer<typeof MobilePairingGrantSchema>;

/** Sanitized pairing status; never contains a credential or grant secret. */
export const MobilePairingStatusSchema = z
  .strictObject({
    profileId: z.string().min(1).max(128),
    remoteAccessEnabled: z.boolean(),
    lanBaseUrls: z.array(MobilePairingBaseUrlSchema).max(16),
  })
  .strict();
export type MobilePairingStatusDTO = z.infer<typeof MobilePairingStatusSchema>;

export const MobilePairingInviteSchema = z
  .strictObject({
    code: z.string().min(1),
    qrUri: z.string().min(1),
    baseUrl: MobilePairingBaseUrlSchema,
    expiresAt: z.string().min(1),
    label: z.string().min(1).max(80).optional(),
  })
  .strict();
export type MobilePairingInviteDTO = z.infer<typeof MobilePairingInviteSchema>;

export const MobilePairingRevokeGrantResultSchema = z.strictObject({
  revoked: z.boolean(),
});
export type MobilePairingRevokeGrantResultDTO = z.infer<
  typeof MobilePairingRevokeGrantResultSchema
>;

export const MobilePairingRevokeAllResultSchema = z.strictObject({
  revoked: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
});
export type MobilePairingRevokeAllResultDTO = z.infer<typeof MobilePairingRevokeAllResultSchema>;

export const MobilePairingProfileRequestSchema = z.strictObject({
  profileId: z.string().min(1).max(128),
});

export const MobilePairingSetRemoteAccessRequestSchema = z.strictObject({
  profileId: z.string().min(1).max(128),
  enabled: z.boolean(),
});

export const MobilePairingCreateInviteRequestSchema = z.strictObject({
  profileId: z.string().min(1).max(128),
  label: z.string().trim().min(1).max(80).optional(),
});

export const MobilePairingRevokeGrantRequestSchema = z.strictObject({
  profileId: z.string().min(1).max(128),
  grantId: z.string().min(1).max(512),
});

export type MobilePairingProfileRequest = z.infer<typeof MobilePairingProfileRequestSchema>;
export type MobilePairingSetRemoteAccessRequest = z.infer<
  typeof MobilePairingSetRemoteAccessRequestSchema
>;
export type MobilePairingCreateInviteRequest = z.infer<
  typeof MobilePairingCreateInviteRequestSchema
>;
export type MobilePairingRevokeGrantRequest = z.infer<typeof MobilePairingRevokeGrantRequestSchema>;
