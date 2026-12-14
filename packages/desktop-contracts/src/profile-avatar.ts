import { z } from 'zod';

/**
 * Per-Profile avatar file transport (Issue #858).
 *
 * The renderer owns the image processing (long edge ≤ 1024, format normalized to
 * PNG) and sends the resulting data URL here; the main process writes it to the
 * active Profile's fixed data-directory slot. Reading returns a data URL so the
 * same rendering path works for every surface without a custom protocol.
 */
export const ProfileAvatarChannels = {
  LOAD: 'profile-avatar:load',
  SAVE: 'profile-avatar:save',
  CLOUD_SYNC_STATE_LOAD: 'profile-avatar:cloud-sync-state:load',
  CLOUD_SYNC_STATE_SAVE: 'profile-avatar:cloud-sync-state:save',
} as const;

/** Upper bound for the normalized PNG; a 1024px avatar stays far below this. */
export const PROFILE_AVATAR_MAX_BYTES = 8 * 1024 * 1024;
export const PROFILE_AVATAR_DATA_URL_PREFIX = 'data:image/png;base64,';

export const ProfileAvatarDataUrlSchema = z
  .string()
  .startsWith(PROFILE_AVATAR_DATA_URL_PREFIX, 'Avatar must be a PNG data URL')
  .max(
    PROFILE_AVATAR_DATA_URL_PREFIX.length + Math.ceil((PROFILE_AVATAR_MAX_BYTES * 4) / 3) + 4,
    'Avatar payload is too large',
  );

export const SaveProfileAvatarRequestSchema = z.object({
  profileId: z.string().min(1),
  dataUrl: ProfileAvatarDataUrlSchema,
});

export type SaveProfileAvatarRequest = z.infer<typeof SaveProfileAvatarRequestSchema>;

/**
 * Persisted cloud-avatar delivery intent (Issue #1368 finding 06).
 *
 * The local edit counter is monotonic: an upload/download receipt may only
 * clear `pending` for the revision it observed, so an edit made while a request
 * is in flight is never acknowledged by an older response.
 */
export interface ProfileAvatarCloudSyncState {
  readonly lastSyncedAt: number | null;
  readonly pending: boolean;
  readonly pendingRevision: number;
  readonly lastAlignedAt: number | null;
}

export const ProfileAvatarCloudSyncStateSchema = z.object({
  lastSyncedAt: z.number().int().finite().nullable(),
  pending: z.boolean(),
  pendingRevision: z.number().int().nonnegative(),
  lastAlignedAt: z.number().int().finite().nullable(),
});
