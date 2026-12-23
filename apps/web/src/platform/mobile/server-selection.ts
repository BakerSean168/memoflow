/**
 * Bitwarden-style server selection persistence for the bundled client (#1687).
 *
 * The selection (official cloud / self-hosted single address / guest) is not a
 * secret, so it is kept in WebView storage. Secrets (session tokens) never land
 * here — they go through the native secure store (see token-store.ts).
 */
export type ServerKind = 'official' | 'self-hosted' | 'guest';

export interface ServerSelection {
  readonly kind: ServerKind;
  /** Resolved HTTPS origin; null for the device-local guest selection. */
  readonly baseUrl: string | null;
}

/** Device-local guest selection: no cloud server is contacted. */
export function guestServerSelection(): ServerSelection {
  return { kind: 'guest', baseUrl: null };
}

export function isGuestServerSelection(selection: ServerSelection): boolean {
  return selection.kind === 'guest';
}

/** Public official cloud endpoint. */
export const OFFICIAL_SERVER_URL = 'https://memoflow.bakersean.top';

const STORAGE_KEY = 'memoflow.mobile.server-selection';

function storageOrUndefined(storage?: Storage): Storage | undefined {
  if (storage) return storage;
  try {
    return typeof localStorage !== 'undefined' ? localStorage : undefined;
  } catch {
    return undefined;
  }
}

export function defaultServerSelection(): ServerSelection {
  return { kind: 'official', baseUrl: OFFICIAL_SERVER_URL };
}

export function readServerSelection(storage?: Storage): ServerSelection {
  const store = storageOrUndefined(storage);
  if (!store) return defaultServerSelection();
  try {
    const raw = store.getItem(STORAGE_KEY);
    if (!raw) return defaultServerSelection();
    const parsed = JSON.parse(raw) as Partial<ServerSelection>;
    if (parsed.kind === 'guest') return { kind: 'guest', baseUrl: null };
    if (
      (parsed.kind === 'official' || parsed.kind === 'self-hosted') &&
      typeof parsed.baseUrl === 'string' &&
      parsed.baseUrl
    ) {
      return { kind: parsed.kind, baseUrl: parsed.baseUrl };
    }
    return defaultServerSelection();
  } catch {
    return defaultServerSelection();
  }
}

export function writeServerSelection(selection: ServerSelection, storage?: Storage): void {
  const store = storageOrUndefined(storage);
  if (!store) return;
  try {
    store.setItem(STORAGE_KEY, JSON.stringify(selection));
  } catch {
    // Best-effort preference persistence; a lost selection only re-prompts.
  }
}

export function clearServerSelection(storage?: Storage): void {
  const store = storageOrUndefined(storage);
  if (!store) return;
  try {
    store.removeItem(STORAGE_KEY);
  } catch {
    // Best-effort.
  }
}
