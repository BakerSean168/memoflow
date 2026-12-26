/**
 * Native bridge for the independent Android T3 Code WebView container
 * (issue #1690 C-a-3c-2).
 *
 * Mirrors `MobileT3WebViewPlugin` (Android). Because T3 Server serves
 * `Content-Security-Policy: frame-ancestors 'none'` (verified in C-a-3c-0), the
 * full T3 UI cannot be embedded inside an iframe; the Capacitor shell hosts it
 * in an isolated top-level native WebView controlled through this bridge.
 *
 * Security and lifecycle boundaries enforced here:
 * - only the paired desktop T3 origin and its upstream native pairing routes
 *   are accepted when opening the container;
 * - profile ids are bounded ASCII tokens namespaced natively under
 *   `memoflow_t3_*` so clearing a profile can never affect MemoFlow's main
 *   WebView or another identity;
 * - `hide()` preserves the live WebView session; `close()` destroys only the
 *   container instance; `clearProfile()` wipes only the named isolated data
 *   partition;
 * - lifecycle event URLs and error descriptions drop queries, fragments and
 *   token-like values;
 * - never imports `@capacitor/core` into plain web builds.
 */
import { getCapacitorGlobal, type CapacitorGlobal } from '../capacitor';

export const MOBILE_T3_WEBVIEW_PLUGIN_NAME = 'MobileT3WebView';
export const MOBILE_T3_WEBVIEW_LOAD_STATE_EVENT = 'loadState';
export const MOBILE_T3_WEBVIEW_BACK_CAPABILITY_EVENT = 'backCapability';
export const MOBILE_T3_WEBVIEW_KEYBOARD_STATE_EVENT = 'keyboardState';
export const DEFAULT_T3_WEBVIEW_PROFILE_ID = 'default';
export const T3_WEBVIEW_PROFILE_NAME_PREFIX = 'memoflow_t3_';

const PROFILE_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/u;
const MAX_URL_LENGTH = 8192;
const MAX_BOUNDS_DP = 16_384;

export interface T3WebViewBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export type T3WebViewLoadState = 'start' | 'finish' | 'fail';

export interface T3WebViewLoadStateEvent {
  readonly type: typeof MOBILE_T3_WEBVIEW_LOAD_STATE_EVENT;
  readonly state: T3WebViewLoadState;
  readonly url: string;
  readonly canGoBack: boolean;
  readonly errorCode?: number;
  readonly description?: string;
}

export interface T3WebViewBackCapabilityEvent {
  readonly type: typeof MOBILE_T3_WEBVIEW_BACK_CAPABILITY_EVENT;
  readonly canGoBack: boolean;
}

export interface T3WebViewKeyboardStateEvent {
  readonly type: typeof MOBILE_T3_WEBVIEW_KEYBOARD_STATE_EVENT;
  readonly visible: boolean;
  readonly height: number;
  readonly heightPx: number;
}

export type T3WebViewEvent =
  | T3WebViewLoadStateEvent
  | T3WebViewBackCapabilityEvent
  | T3WebViewKeyboardStateEvent;

export interface T3WebViewOpenInput {
  readonly url: string;
  readonly origin?: string;
  readonly profileId?: string;
  readonly bounds?: T3WebViewBounds;
  readonly visible?: boolean;
}

export interface T3WebViewOpenResult {
  readonly origin: string;
  readonly profileName: string;
  readonly visible: boolean;
  readonly reused: boolean;
  readonly canGoBack: boolean;
}

export interface T3WebViewVisibilityResult {
  readonly visible: boolean;
}

export interface T3WebViewGoBackResult {
  readonly handled: boolean;
  readonly canGoBack: boolean;
}

export interface T3WebViewClearProfileInput {
  readonly profileId?: string;
}

export interface T3WebViewClearProfileResult {
  readonly cleared: boolean;
  readonly profileName: string;
  readonly isolated: boolean;
  readonly supported: boolean;
}

/** The bridge contract implemented by `MobileT3WebViewPlugin`. */
export interface NativeT3WebViewBridge {
  open(input: T3WebViewOpenInput): Promise<T3WebViewOpenResult>;
  updateBounds(bounds: T3WebViewBounds): Promise<void>;
  show(): Promise<T3WebViewVisibilityResult>;
  hide(): Promise<T3WebViewVisibilityResult>;
  goBack(): Promise<T3WebViewGoBackResult>;
  close(): Promise<void>;
  clearProfile(input?: T3WebViewClearProfileInput): Promise<T3WebViewClearProfileResult>;
  /**
   * Subscribe to container lifecycle events (`loadState`, `backCapability`,
   * `keyboardState`). Returns the unsubscribe function.
   */
  subscribe(listener: (event: T3WebViewEvent) => void): () => void;
}

type PluginEventName =
  | typeof MOBILE_T3_WEBVIEW_LOAD_STATE_EVENT
  | typeof MOBILE_T3_WEBVIEW_BACK_CAPABILITY_EVENT
  | typeof MOBILE_T3_WEBVIEW_KEYBOARD_STATE_EVENT;

export interface CapacitorT3WebViewListenerHandle {
  remove(): Promise<void> | void;
}

export interface CapacitorMobileT3WebViewPluginProxy {
  open(options: T3WebViewOpenInput): Promise<unknown>;
  updateBounds(options: T3WebViewBounds): Promise<unknown>;
  show(): Promise<unknown>;
  hide(): Promise<unknown>;
  goBack(): Promise<unknown>;
  close(): Promise<unknown>;
  clearProfile(options: T3WebViewClearProfileInput): Promise<unknown>;
  addListener(
    eventName: PluginEventName,
    listener: (payload: unknown) => void,
  ): Promise<CapacitorT3WebViewListenerHandle> | CapacitorT3WebViewListenerHandle;
  removeAllListeners?(): Promise<void> | void;
}

const EVENT_NAMES: readonly PluginEventName[] = [
  MOBILE_T3_WEBVIEW_LOAD_STATE_EVENT,
  MOBILE_T3_WEBVIEW_BACK_CAPABILITY_EVENT,
  MOBILE_T3_WEBVIEW_KEYBOARD_STATE_EVENT,
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasUnsafeControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

function parseSafeHttpUrl(raw: unknown): URL | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_URL_LENGTH) return null;
  if (hasUnsafeControlChars(raw)) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  if (parsed.hostname.length === 0) return null;
  const authorityMatch = raw.match(/^[A-Za-z]+:\/\/([^/?#]*)/u);
  if (!authorityMatch) return null;
  const authority = authorityMatch[1] ?? '';
  if (authority.includes('@') || authority.includes('\\') || authority.endsWith(':')) return null;
  if (parsed.port !== '') {
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  }
  return parsed;
}

/**
 * Normalize a plain `http(s)` origin (default ports omitted, no path beyond
 * `/`, no query, no fragment, no embedded credentials).
 */
export function normalizeT3WebViewOrigin(rawOrigin: unknown): string | null {
  const parsed = parseSafeHttpUrl(rawOrigin);
  if (!parsed) return null;
  if (parsed.pathname !== '' && parsed.pathname !== '/') return null;
  if (parsed.search !== '' || parsed.hash !== '') return null;
  return parsed.origin;
}

/**
 * Validate an optional profile id. Mirrors `MobileT3NavigationPolicy` so
 * callers can never address Chromium's `Default` profile or inject delimiters.
 */
export function isValidT3WebViewProfileId(value: unknown): value is string {
  if (typeof value !== 'string' || !PROFILE_ID_PATTERN.test(value)) return false;
  return value.toLowerCase() !== 'default' || value === DEFAULT_T3_WEBVIEW_PROFILE_ID;
}

function normalizeProfileId(profileId: string | undefined): string {
  if (profileId === undefined) return DEFAULT_T3_WEBVIEW_PROFILE_ID;
  if (typeof profileId !== 'string' || !PROFILE_ID_PATTERN.test(profileId)) {
    throw new TypeError('invalid T3 WebView profileId');
  }
  if (profileId.toLowerCase() === 'default' && profileId !== DEFAULT_T3_WEBVIEW_PROFILE_ID) {
    throw new TypeError('invalid T3 WebView profileId');
  }
  return profileId;
}

/**
 * Validate and round container bounds (dp / CSS px).
 */
export function normalizeT3WebViewBounds(bounds: T3WebViewBounds): T3WebViewBounds {
  if (!isRecord(bounds)) throw new TypeError('invalid T3 WebView bounds');
  const { x, y, width, height } = bounds;
  if (
    typeof x !== 'number' ||
    typeof y !== 'number' ||
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height)
  ) {
    throw new TypeError('invalid T3 WebView bounds');
  }
  if (x < 0 || y < 0 || width <= 0 || height <= 0) {
    throw new TypeError('invalid T3 WebView bounds');
  }
  if (x > MAX_BOUNDS_DP || y > MAX_BOUNDS_DP || width > MAX_BOUNDS_DP || height > MAX_BOUNDS_DP) {
    throw new TypeError('invalid T3 WebView bounds');
  }
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.max(1, Math.round(width)),
    height: Math.max(1, Math.round(height)),
  };
}

/**
 * Strip queries, fragments (e.g. `/pair#token=...`), and embedded credentials
 * before exposing a URL from a native event.
 */
export function sanitizeT3WebViewEventUrl(rawUrl: unknown): string {
  const parsed = parseSafeHttpUrl(rawUrl);
  if (!parsed) return '';
  return `${parsed.origin}${parsed.pathname || '/'}`;
}

function sanitizeEventDescription(description: unknown): string | undefined {
  if (typeof description !== 'string' || description.length === 0) return undefined;
  let redacted = description.replace(/\b(?:https?|wss?):\/\/[^\s,;]+/giu, (match) => {
    const sanitized = sanitizeT3WebViewEventUrl(match);
    return sanitized || '[redacted-url]';
  });
  redacted = redacted.replace(
    /([?&#](?:token|ticket|access_token|subject_token|code|credential)=)[^\s&#]*/giu,
    '$1[redacted]',
  );
  redacted = redacted.replace(
    /\b(authorization\s*[:=]?\s+)(?:bearer\s+)?[^\s,;]+/giu,
    '$1[redacted]',
  );
  redacted = redacted.replace(/\b(bearer\s+)[^\s,;]+/giu, '$1[redacted]');
  redacted = redacted.replace(
    /(\b(?:token|ticket|credential)\s*[:=]\s*)[^\s,;]+/giu,
    '$1[redacted]',
  );
  return redacted;
}

function normalizeOpenInput(input: T3WebViewOpenInput): T3WebViewOpenInput {
  if (!isRecord(input)) throw new TypeError('invalid T3 WebView open input');
  const parsedUrl = parseSafeHttpUrl(input.url);
  if (!parsedUrl) throw new TypeError('invalid T3 WebView url');
  const resolvedOrigin =
    input.origin !== undefined ? normalizeT3WebViewOrigin(input.origin) : parsedUrl.origin;
  if (!resolvedOrigin || resolvedOrigin !== parsedUrl.origin) {
    throw new TypeError('T3 WebView url does not match paired origin');
  }
  const normalized: {
    url: string;
    origin: string;
    profileId?: string;
    bounds?: T3WebViewBounds;
    visible?: boolean;
  } = {
    url: input.url,
    origin: resolvedOrigin,
  };
  if (input.profileId !== undefined) {
    normalized.profileId = normalizeProfileId(input.profileId);
  }
  if (input.bounds !== undefined) {
    normalized.bounds = normalizeT3WebViewBounds(input.bounds);
  }
  if (input.visible !== undefined) {
    normalized.visible = input.visible === true;
  }
  return normalized;
}

function parseLoadStateEvent(raw: unknown): T3WebViewLoadStateEvent | null {
  if (!isRecord(raw)) return null;
  const state = raw.state;
  if (state !== 'start' && state !== 'finish' && state !== 'fail') return null;
  const event: {
    type: typeof MOBILE_T3_WEBVIEW_LOAD_STATE_EVENT;
    state: T3WebViewLoadState;
    url: string;
    canGoBack: boolean;
    errorCode?: number;
    description?: string;
  } = {
    type: MOBILE_T3_WEBVIEW_LOAD_STATE_EVENT,
    state,
    url: sanitizeT3WebViewEventUrl(raw.url),
    canGoBack: raw.canGoBack === true,
  };
  if (typeof raw.errorCode === 'number' && Number.isFinite(raw.errorCode)) {
    event.errorCode = raw.errorCode;
  }
  const description = sanitizeEventDescription(raw.description);
  if (description !== undefined) {
    event.description = description;
  }
  return event;
}

function parseBackCapabilityEvent(raw: unknown): T3WebViewBackCapabilityEvent | null {
  if (!isRecord(raw)) return null;
  return {
    type: MOBILE_T3_WEBVIEW_BACK_CAPABILITY_EVENT,
    canGoBack: raw.canGoBack === true,
  };
}

function parseKeyboardStateEvent(raw: unknown): T3WebViewKeyboardStateEvent | null {
  if (!isRecord(raw)) return null;
  const visible = raw.visible === true;
  const rawHeight =
    typeof raw.height === 'number' && Number.isFinite(raw.height) && raw.height >= 0
      ? Math.round(raw.height)
      : 0;
  const rawHeightPx =
    typeof raw.heightPx === 'number' && Number.isFinite(raw.heightPx) && raw.heightPx >= 0
      ? Math.round(raw.heightPx)
      : 0;
  return {
    type: MOBILE_T3_WEBVIEW_KEYBOARD_STATE_EVENT,
    visible: visible && (rawHeight > 0 || rawHeightPx > 0),
    height: visible ? rawHeight : 0,
    heightPx: visible ? rawHeightPx : 0,
  };
}

function parseNativeEvent(eventName: PluginEventName, raw: unknown): T3WebViewEvent | null {
  switch (eventName) {
    case MOBILE_T3_WEBVIEW_LOAD_STATE_EVENT:
      return parseLoadStateEvent(raw);
    case MOBILE_T3_WEBVIEW_BACK_CAPABILITY_EVENT:
      return parseBackCapabilityEvent(raw);
    case MOBILE_T3_WEBVIEW_KEYBOARD_STATE_EVENT:
      return parseKeyboardStateEvent(raw);
  }
}

function normalizeOpenResult(raw: unknown, fallbackOrigin: string): T3WebViewOpenResult {
  const record = isRecord(raw) ? raw : {};
  return {
    origin: typeof record.origin === 'string' ? record.origin : fallbackOrigin,
    profileName:
      typeof record.profileName === 'string'
        ? record.profileName
        : `${T3_WEBVIEW_PROFILE_NAME_PREFIX}${DEFAULT_T3_WEBVIEW_PROFILE_ID}`,
    visible: record.visible === true,
    reused: record.reused === true,
    canGoBack: record.canGoBack === true,
  };
}

function normalizeVisibilityResult(raw: unknown, fallback: boolean): T3WebViewVisibilityResult {
  const record = isRecord(raw) ? raw : {};
  return { visible: typeof record.visible === 'boolean' ? record.visible : fallback };
}

function normalizeGoBackResult(raw: unknown): T3WebViewGoBackResult {
  const record = isRecord(raw) ? raw : {};
  return {
    handled: record.handled === true,
    canGoBack: record.canGoBack === true,
  };
}

function normalizeClearProfileResult(
  raw: unknown,
  fallbackProfileId: string,
): T3WebViewClearProfileResult {
  const record = isRecord(raw) ? raw : {};
  return {
    cleared: record.cleared === true,
    profileName:
      typeof record.profileName === 'string'
        ? record.profileName
        : `${T3_WEBVIEW_PROFILE_NAME_PREFIX}${fallbackProfileId}`,
    isolated: record.isolated === true,
    supported: record.supported === true,
  };
}

class CapacitorT3WebViewBridge implements NativeT3WebViewBridge {
  private readonly listeners = new Set<(event: T3WebViewEvent) => void>();
  private handles: CapacitorT3WebViewListenerHandle[] = [];
  private attaching: Promise<void> | undefined;

  constructor(private readonly plugin: CapacitorMobileT3WebViewPluginProxy) {}

  async open(input: T3WebViewOpenInput): Promise<T3WebViewOpenResult> {
    const normalized = normalizeOpenInput(input);
    const result = await this.plugin.open(normalized);
    return normalizeOpenResult(result, normalized.origin!);
  }

  async updateBounds(bounds: T3WebViewBounds): Promise<void> {
    await this.plugin.updateBounds(normalizeT3WebViewBounds(bounds));
  }

  async show(): Promise<T3WebViewVisibilityResult> {
    return normalizeVisibilityResult(await this.plugin.show(), true);
  }

  async hide(): Promise<T3WebViewVisibilityResult> {
    return normalizeVisibilityResult(await this.plugin.hide(), false);
  }

  async goBack(): Promise<T3WebViewGoBackResult> {
    return normalizeGoBackResult(await this.plugin.goBack());
  }

  async close(): Promise<void> {
    await this.plugin.close();
  }

  async clearProfile(input: T3WebViewClearProfileInput = {}): Promise<T3WebViewClearProfileResult> {
    const profileId = normalizeProfileId(input.profileId);
    const result = await this.plugin.clearProfile({ profileId });
    return normalizeClearProfileResult(result, profileId);
  }

  subscribe(listener: (event: T3WebViewEvent) => void): () => void {
    this.listeners.add(listener);
    void this.attach().catch(() => undefined);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.listeners.delete(listener);
      if (this.listeners.size === 0) void this.detach();
    };
  }

  private attach(): Promise<void> {
    if (this.attaching) return this.attaching;
    this.attaching = Promise.all(
      EVENT_NAMES.map((eventName) =>
        Promise.resolve().then(() =>
          this.plugin.addListener(eventName, (payload) => {
            const event = parseNativeEvent(eventName, payload);
            if (!event) return;
            for (const listener of [...this.listeners]) {
              try {
                listener(event);
              } catch {
                // Listener failures stay local to that listener.
              }
            }
          }),
        ),
      ),
    )
      .then((handles) => {
        this.handles = handles;
      })
      .catch((error: unknown) => {
        this.attaching = undefined;
        throw error;
      });
    return this.attaching;
  }

  private async detach(): Promise<void> {
    const handles = this.handles;
    this.handles = [];
    this.attaching = undefined;
    for (const handle of handles) {
      try {
        await handle.remove();
      } catch {
        // Removing a listener after WebView teardown is best effort.
      }
    }
    try {
      await this.plugin.removeAllListeners?.();
    } catch {
      // Best effort.
    }
  }
}

/**
 * Wrap the Capacitor plugin proxy. Returns `undefined` when the plugin is
 * absent or incomplete so non-Android/plain-web builds can handle gracefully.
 */
export function createCapacitorT3WebViewBridge(
  plugin: CapacitorMobileT3WebViewPluginProxy | undefined,
): NativeT3WebViewBridge | undefined {
  if (!plugin) return undefined;
  if (
    typeof plugin.open !== 'function' ||
    typeof plugin.updateBounds !== 'function' ||
    typeof plugin.show !== 'function' ||
    typeof plugin.hide !== 'function' ||
    typeof plugin.goBack !== 'function' ||
    typeof plugin.close !== 'function' ||
    typeof plugin.clearProfile !== 'function' ||
    typeof plugin.addListener !== 'function'
  ) {
    return undefined;
  }
  return new CapacitorT3WebViewBridge(plugin);
}

export function resolveNativeT3WebViewBridgeFromCapacitor(
  capacitor: CapacitorGlobal | undefined,
): NativeT3WebViewBridge | undefined {
  const plugin = capacitor?.Plugins?.[MOBILE_T3_WEBVIEW_PLUGIN_NAME] as
    | CapacitorMobileT3WebViewPluginProxy
    | undefined;
  return createCapacitorT3WebViewBridge(plugin);
}

export function resolveNativeT3WebViewBridge(): NativeT3WebViewBridge | undefined {
  return resolveNativeT3WebViewBridgeFromCapacitor(getCapacitorGlobal());
}
