// ──────────────────────────────────────────────
// Account and Settings
// ──────────────────────────────────────────────

import { column, Table } from '@powersync/common';

// The Account row is this device's local identity truth: sync rules never
// stream it, and cloud profile delivery goes through account_profile_sync_*.
// Declaring it local-only keeps the bootstrap row out of the upload queue, so
// it cannot pin the first user_data checkpoint as un-applied local data.
export const accounts = new Table(
  {
    status: column.text,
    profile: column.text, // JSON
    created_at: column.text, // DateTime
    updated_at: column.text, // DateTime
    closed_at: column.text, // DateTime
  },
  { localOnly: true },
);

/**
 * Coalesced local intent for projecting the registered Profile display data
 * to the cloud Account API. The Account row remains the local source of truth;
 * this table only records that the latest projection still needs delivery.
 */
export const account_profile_sync_outbox = new Table(
  {
    owner_id: column.text,
    revision: column.integer,
    requested_at: column.integer,
  },
  { localOnly: true },
);

/**
 * Last successfully delivered account profile used to derive a field-level
 * pending list while `account_profile_sync_outbox` only records a revision.
 * `synced_at` is null for the pre-edit baseline written before the first
 * successful flush.
 */
export const account_profile_sync_snapshot = new Table(
  {
    owner_id: column.text,
    nickname: column.text,
    bio: column.text,
    avatar_url: column.text,
    synced_at: column.integer,
  },
  { localOnly: true },
);

/**
 * Persisted cloud-avatar delivery intent. A local avatar edit bumps
 * `pending_revision` and must reach `PUT /accounts/me/avatar`; a receipt may
 * only clear `pending` for the revision it actually pushed. The row lives in
 * the Profile database so the offline-change guard can prove, after a restart
 * or after the Profile is closed, that an avatar is still unsynced.
 */
export const account_profile_avatar_sync = new Table(
  {
    owner_id: column.text,
    pending: column.integer,
    pending_revision: column.integer,
    last_synced_at: column.integer,
    last_aligned_at: column.integer,
  },
  { localOnly: true },
);

/**
 * Local-only marker set BEFORE a cloud account-close request starts (the
 * requested/revoking window where the remote Account row is still Active).
 * Local new-work entrypoints (AI / scheduler / use-cases) fail-closed against
 * this marker so the device stops creating work the moment the user initiates
 * close, not only after the cloud saga completes.
 */
export const account_closure_requested = new Table(
  {
    identity_id: column.text,
    requested_at: column.integer,
  },
  { localOnly: true },
);

export const user_preference_records = new Table(
  {
    identity_id: column.text,
    namespace: column.text,
    payload: column.text, // JSON
    revision: column.integer,
    created_at: column.text,
    updated_at: column.text,
  },
  // Uplink revision recovery needs the pre-edit payload to replay only the
  // user's local intent onto the server's latest namespace baseline.
  { trackPrevious: true },
);
