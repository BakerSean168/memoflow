/**
 * Web/ bundled runtime composition (issue #1687, M1-A).
 *
 * A single process-wide runtime tells the HTTP layer which API/auth base to use,
 * whether to send cookies, and how to read the Bearer token. In a browser tab it
 * keeps today's same-origin cookie behavior; in a Capacitor bundled shell it
 * points at the discovered server and authenticates with a Bearer token held in
 * native secure storage.
 */
import type { ServerInfo } from '@memoflow/cloud-auth-contracts';
import { isCapacitorNative } from './capacitor';
import {
  OFFICIAL_SERVER_URL,
  guestServerSelection,
  readServerSelection,
  writeServerSelection,
  type ServerSelection,
} from './server-selection';
import {
  createMemoryTokenStore,
  createTokenStore,
  sessionSnapshotStore,
  type TokenStore,
} from './token-store';

export interface RuntimeTokenProvider {
  getAccessToken(): string | null;
}

export interface WebRuntime {
  readonly profile?: string;
  readonly mode: 'web' | 'bundled';
  /** ResultHttpClient baseURL: `/api/v1` on web, `<origin>/api/v1` when bundled. */
  readonly apiBaseUrl: string;
  /** Better Auth origin used by createCloudAuthHttpClient. */
  readonly authBaseUrl: string;
  readonly withCredentials: boolean;
  readonly tokenProvider?: RuntimeTokenProvider;
  getToken(): string | null;
  /** Persist (or clear) the token; awaited so navigation cannot race the write. */
  persistToken(token: string | null): Promise<void>;
  readonly selection: ServerSelection;
  readonly serverInfo: ServerInfo | null;
  configureServer(selection: ServerSelection, info: ServerInfo | null): Promise<void>;
}

function browserOrigin(): string {
  try {
    return typeof window !== 'undefined' ? window.location.origin : '';
  } catch {
    return '';
  }
}

function createWebRuntime(): WebRuntime {
  return {
    mode: 'web',
    apiBaseUrl: '/api/v1',
    authBaseUrl: browserOrigin(),
    withCredentials: true,
    getToken: () => null,
    async persistToken() {
      // Browser lane keeps cookies; no token persistence.
    },
    selection: { kind: 'official', baseUrl: browserOrigin() || OFFICIAL_SERVER_URL },
    serverInfo: null,
    async configureServer() {
      // The browser lane is always same-origin; selection is a no-op there.
    },
  };
}

class BundledRuntime implements WebRuntime {
  readonly mode = 'bundled' as const;
  readonly withCredentials = false;
  readonly tokenProvider: RuntimeTokenProvider;

  private selectionValue: ServerSelection;
  private serverInfoValue: ServerInfo | null;
  private tokenValue: string | null = null;
  private tokenStore: TokenStore = createMemoryTokenStore();

  constructor(
    selection: ServerSelection,
    serverInfo: ServerInfo | null,
    readonly profile = 'default',
  ) {
    this.selectionValue = selection;
    this.serverInfoValue = serverInfo;
    this.tokenProvider = { getAccessToken: () => this.tokenValue };
  }

  get selection(): ServerSelection {
    return this.selectionValue;
  }

  get serverInfo(): ServerInfo | null {
    return this.serverInfoValue;
  }

  private get origin(): string {
    return this.selectionValue.baseUrl ?? OFFICIAL_SERVER_URL;
  }

  get apiBaseUrl(): string {
    return `${this.origin}/api/v1`;
  }

  get authBaseUrl(): string {
    return this.origin;
  }

  getToken(): string | null {
    return this.tokenValue;
  }

  async persistToken(token: string | null): Promise<void> {
    if (!token && this.selectionValue.kind === 'guest') {
      // Guest profiles never hold or read cloud credentials.
      this.tokenValue = null;
      return;
    }
    if (token && !this.selectionValue.baseUrl) {
      // An explicit successful cloud sign-in from guest mode becomes the new
      // server selection; only the token itself triggers this switch.
      const serverUrl = OFFICIAL_SERVER_URL;
      this.selectionValue = { kind: 'official', baseUrl: serverUrl };
      this.serverInfoValue = null;
      writeServerSelection(this.selectionValue);
      this.tokenStore = await this.resolveTokenStore(serverUrl);
    }
    if (token) {
      if (!this.selectionValue.baseUrl) throw new Error('Missing server');
      await this.tokenStore.save(token);
    } else await this.tokenStore.clear();
    this.tokenValue = token;
    await sessionSnapshotStore(this.origin, this.profile)
      .then((store) => store.clear())
      .catch(() => undefined);
  }

  private async resolveTokenStore(baseUrl: string): Promise<TokenStore> {
    try {
      return await createTokenStore(baseUrl, this.profile);
    } catch {
      // Boot can still show the login form, but navigation must never lose a session.
      return {
        ...createMemoryTokenStore(),
        async save() {
          throw new Error('Secure storage unavailable');
        },
      };
    }
  }

  async configureServer(selection: ServerSelection, info: ServerInfo | null): Promise<void> {
    this.tokenValue = null;
    this.selectionValue = selection;
    this.serverInfoValue = info;
    writeServerSelection(selection);
    if (!selection.baseUrl) {
      this.tokenValue = null;
      return;
    }
    this.tokenStore = await this.resolveTokenStore(selection.baseUrl);
    this.tokenValue = await this.tokenStore.load().catch(() => null);
  }

  /** Load the persisted token for the current selection (called at boot). */
  async hydrate(selection: ServerSelection): Promise<void> {
    this.selectionValue = selection;
    if (selection.kind === 'guest' || !selection.baseUrl) return;
    this.tokenStore = await this.resolveTokenStore(selection.baseUrl);
    this.tokenValue = await this.tokenStore.load().catch(() => null);
  }
}

let currentRuntime: WebRuntime = createWebRuntime();

export function getWebRuntime(): WebRuntime {
  return currentRuntime;
}

/** Whether the runtime is the device-local bundled guest lane. */
export function isGuestRuntime(runtime: WebRuntime = getWebRuntime()): boolean {
  return runtime.mode === 'bundled' && runtime.selection.kind === 'guest';
}

/**
 * Resolve the runtime for this boot. Safe to call repeatedly; in a browser tab
 * it always returns the same same-origin web runtime.
 */
export async function initWebRuntime(profile = 'default'): Promise<WebRuntime> {
  if (!isCapacitorNative()) {
    currentRuntime = createWebRuntime();
    return currentRuntime;
  }
  const stored = readServerSelection();
  // Preserve the real guest selection: never rewrite it into the official
  // cloud account lane on boot.
  const selection = stored.kind === 'guest' ? guestServerSelection() : stored;
  const runtime = new BundledRuntime(selection, null, profile);
  if (selection.kind === 'guest') {
    currentRuntime = runtime;
    return runtime;
  }
  await runtime.hydrate(selection);
  currentRuntime = runtime;
  return runtime;
}

/** Test seam: restore the browser-default runtime. */
export function resetWebRuntimeForTests(): void {
  currentRuntime = createWebRuntime();
}
