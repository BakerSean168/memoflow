/**
 * Bundled-login evidence self-test (mobile Android emulator CI).
 *
 * Runs the REAL `/auth` composition root — `AuthApp` → `WebAuthView` +
 * `MobileServerPicker`, the same components the bundled Capacitor app shows on
 * first launch — inside the emulator WebView, against a throwaway CI backend,
 * and asserts the login-page surfaces required by the mobile self-test task:
 *
 *   ① the footer server entry `正在访问：… ▾` is visible (screenshot artifact)
 *   ② the server picker opens and switching the server updates the footer target
 *   ③ the GitHub login entry is present and the device-authorization endpoint
 *      answers (no real GitHub account, no credentials)
 *   ④ email register → sign-in against the temporary CI backend succeeds
 *      (email verification disabled; never production)
 *
 * Results are logged as `[login-evidence] …` (Capacitor forwards console to
 * logcat) and exposed on `window.__loginEvidenceResult`, so the emulator script
 * fails the job on any failing assertion and keeps a screenshot/logcat artifact.
 * The page is only used by the self-test build (`build-login-evidence-page.mjs`);
 * the production web app never imports it.
 */
import {
  createApp,
  effect,
  getCurrentInstance,
  h,
  nextTick,
  onMounted,
  reactive,
  ref,
  version,
} from 'vue';
import { createPinia } from 'pinia';
import { createCloudAuthHttpClient } from '@memoflow/cloud-auth';
import AuthApp from '../../AuthApp.vue';
import { installAuthServices } from '../../platform/di-auth';
import { createAuthI18n } from '../../auth/i18n';
import { readPresentationPreferenceState } from '../../auth/presentation';
import { getWebRuntime, initWebRuntime } from '../../platform/mobile/runtime';
import { isCapacitorNative } from '../../platform/mobile/capacitor';
import { writeServerSelection } from '../../platform/mobile/server-selection';
import { loadWebAuthCapabilities } from '../../auth/capabilities';
import '../../styles/index.css';

interface PhaseOutcome {
  key: string;
  label: string;
  passed: boolean;
  evidence: string;
  error?: string;
  ms: number;
}

interface LoginEvidenceResult {
  passed: boolean;
  phases: PhaseOutcome[];
  totalMs: number;
  server: string;
  runtime: { mode: string; isNativePlatform: boolean };
}

declare global {
  interface Window {
    __loginEvidenceResult?: LoginEvidenceResult;
    __loginEvidenceError?: string;
    __LOGIN_EVIDENCE_SERVER__?: string;
    __promiseTracker?: Array<{ thenCalls: number; thenFired: number }>;
  }
}

function log(message: string): void {
  console.log(message);
}

function normalize(value: string | null | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').trim();
}

function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const { name, message } = error;
  return name ? `${name}: ${message}` : message;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

function describeDom(): string {
  const known = [
    'web-auth-page',
    'auth-language-selector',
    'auth-server-selection',
    'login-form',
    'login-github-button',
    'auth-legal-footer',
  ];
  const present = known.filter((id) => document.querySelector(`[data-testid="${id}"]`) !== null);
  const bodyText = document.body.textContent ?? '';
  return `present=[${present.join(',')}] hasFooterText=${bodyText.includes('正在访问')} mode=${getWebRuntime().mode} native=${isCapacitorNative()}`;
}

async function waitFor(selector: string, timeoutMs: number): Promise<HTMLElement> {
  const start = Date.now();
  for (;;) {
    const element = document.querySelector(selector);
    if (element instanceof HTMLElement) return element;
    if (Date.now() - start >= timeoutMs) {
      throw new Error(`timeout waiting for ${selector} after ${timeoutMs}ms; ${describeDom()}`);
    }
    await sleep(100);
  }
}

async function poll(predicate: () => boolean, timeoutMs: number, message: string): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (predicate()) return;
    if (Date.now() - start >= timeoutMs) throw new Error(`timeout: ${message}`);
    await sleep(100);
  }
}

function check(condition: unknown, message: string): void {
  if (!condition) throw new Error(message);
}

function resolveServerUrl(): string {
  const query = new URLSearchParams(window.location.search);
  const raw = window.__LOGIN_EVIDENCE_SERVER__ ?? query.get('server') ?? 'http://127.0.0.1:3000';
  const trimmed = String(raw).trim().replace(/\/+$/, '');
  check(/^https?:\/\//.test(trimmed), `invalid login-evidence server URL: ${raw}`);
  return trimmed;
}

/**
 * Serve a valid `/api/v1/server-info` and capabilities response for the fake
 * alternate host used only by the server-switch assertion. This keeps the real
 * `discoverServer()` + `MobileServerPicker` code path in play without standing
 * up a second TLS backend just to prove the footer target changes.
 */
function installServerInfoStub(altUrl: string): void {
  const originalFetch = window.fetch.bind(window);
  const stubFetch = (input: unknown, init?: unknown): Promise<Response> => {
    let url = '';
    if (typeof input === 'string') url = input;
    else if (input instanceof URL) url = input.href;
    else if (input && typeof input === 'object' && 'url' in input) {
      url = String((input as { url: unknown }).url);
    }
    if (url === `${altUrl}/api/v1/server-info`) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            ok: true,
            data: {
              apiBase: altUrl,
              authBase: `${altUrl}/api/auth`,
              powersync: { configured: false, url: null },
              github: { enabled: true },
              minClientVersion: '0.1.0',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    }
    if (url === `${altUrl}/api/auth/capabilities`) {
      return Promise.resolve(
        new Response(JSON.stringify({ providers: { github: true } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    }
    return originalFetch(input as never, init as never);
  };
  window.fetch = stubFetch as typeof window.fetch;
}

function promoseTrackerText(): string {
  const tracker = window.__promiseTracker ?? [];
  return Array.prototype.map.call(tracker, (r) => r.thenCalls + ':' + r.thenFired).join(',');
}

function mountRuntimeProbe(): void {
  // (a) raw reactivity/effect probe (no component)
  try {
    const state = reactive({ n: 0 });
    let runs = 0;
    const runner = effect(() => {
      void state.n;
      runs += 1;
    });
    state.n = 1;
    log('[login-evidence] effect-probe runs-after-set=' + String(runs));
    runner();
  } catch (error) {
    log('[login-evidence] effect-probe threw: ' + errorText(error));
  }

  // (b) component mount/update/onMounted probe
  const clicks = ref(0);
  let hooks = 0;
  let probeInstance: {
    m?: unknown[];
    u?: unknown[];
    bu?: unknown[];
    isMounted?: unknown;
    suspense?: { pendingBranch?: unknown };
  } | null = null;
  const hookDescriptions = (): string => {
    if (!probeInstance) return 'instance=null';
    const i = probeInstance;
    return (
      'm=' +
      String(i.m?.length ?? 0) +
      ' u=' +
      String(i.u?.length ?? 0) +
      ' bu=' +
      String(i.bu?.length ?? 0) +
      ' isMounted=' +
      String(i.isMounted) +
      ' suspense=' +
      String(!!i.suspense) +
      ' pending=' +
      String(!!i.suspense?.pendingBranch)
    );
  };
  const Probe = {
    setup() {
      probeInstance = getCurrentInstance() as unknown as typeof probeInstance;
      onMounted(() => {
        hooks += 1;
        log('[login-evidence] probe onMounted fired');
      });
      log(
        '[login-evidence] probe setup currentInstance=' +
          String(probeInstance !== null) +
          ' vue=' +
          version,
      );
      return () =>
        h(
          'button',
          {
            id: 'login-evidence-probe-button',
            onClick: () => {
              clicks.value += 1;
              log(
                '[login-evidence] probe on-click count=' +
                  String(clicks.value) +
                  ' ' +
                  hookDescriptions(),
              );
            },
          },
          'probe-' + String(clicks.value),
        );
    },
  };
  const host = document.createElement('div');
  host.id = 'login-evidence-probe';
  host.setAttribute('style', 'display:none');
  document.body.append(host);
  const probeApp = createApp(Probe);
  probeApp.config.errorHandler = (error) => {
    log('[login-evidence] probe errorHandler: ' + errorText(error));
  };
  probeApp.mount('#login-evidence-probe');
  const mounted = document.getElementById('login-evidence-probe-button');
  log(
    '[login-evidence] probe after-mount hooks=' +
      String(hooks) +
      ' text=' +
      String(mounted?.textContent ?? 'none') +
      ' ' +
      hookDescriptions() +
      ' tracker=[' +
      promoseTrackerText() +
      ']',
  );
}

async function bootstrapAuthPage(serverUrl: string): Promise<void> {
  // Persist the throwaway CI backend as the selected server BEFORE the runtime
  // resolves, so the bundled login page shows it (never the production default).
  writeServerSelection({ kind: 'self-hosted', baseUrl: serverUrl });
  await initWebRuntime();
  const bridgeWindow = window as unknown as {
    CapacitorWebFetch?: unknown;
    Capacitor?: { getServerUrl?: () => string };
  };
  const rawFetch = bridgeWindow.CapacitorWebFetch;
  const patchedFetch =
    typeof rawFetch === 'function' && String(window.fetch).includes('CapacitorWebFetch');
  log(
    `[login-evidence] bridge rawFetch=${typeof rawFetch} patchedFetch=${patchedFetch} serverBase=${String(
      bridgeWindow.Capacitor?.getServerUrl?.() ?? 'none',
    )} authBase=${getWebRuntime().authBaseUrl}`,
  );
  if (patchedFetch && typeof rawFetch === 'function') {
    log('[login-evidence] restoring raw WebView fetch (bridge fetch patch detected)');
    window.fetch = rawFetch as typeof fetch;
  }
  log(`[login-evidence] runtime mode=${getWebRuntime().mode} native=${isCapacitorNative()}`);
  // Warm the async server-picker chunk and surface a real (non-`[object Object]`)
  // reason in logcat if the old WebView cannot execute it.
  try {
    await import('../../auth/MobileServerPicker.vue');
  } catch (error) {
    log(`[login-evidence] preload MobileServerPicker failed: ${errorText(error)}`);
  }
  const presentation = readPresentationPreferenceState();
  const app = createApp(AuthApp);
  app.config.errorHandler = (error, _instance, info) => {
    log(`[login-evidence] vue-error info=${info} ${errorText(error)}`);
  };
  app.use(createPinia());
  app.use(createAuthI18n(presentation.locale));
  app.use(installAuthServices);
  app.mount('#app');
  log(`[login-evidence] mounted url=${window.location.href} ${describeDom()}`);
  try {
    mountRuntimeProbe();
  } catch (error) {
    log(`[login-evidence] prope mount failed: ${errorText(error)}`);
  }
}

async function phaseServerEntry(serverUrl: string): Promise<string> {
  const footer = await waitFor('[data-testid="auth-server-selection"]', 45000);
  const text = normalize(footer.textContent);
  check(text.includes('正在访问'), `footer missing "正在访问": "${text}"`);
  check(footer.querySelector('svg') !== null, `footer missing chevron (▾) icon: "${text}"`);
  check(
    text.includes(serverUrl) || text.includes('MemoFlow 官方'),
    `footer target does not show "${serverUrl}": "${text}"`,
  );
  log(`[login-evidence] phase1 ready server=${serverUrl}`);
  return `footer="${text}" target="${serverUrl}"`;
}

async function phaseGithubEntry(serverUrl: string): Promise<string> {
  log(
    `[login-evidence] github phase runtime=${getWebRuntime().mode}/${getWebRuntime().authBaseUrl}`,
  );
  try {
    const caps = await loadWebAuthCapabilities();
    log(`[login-evidence] capabilities loader probe github=${String(caps.github)}`);
  } catch (error) {
    log(`[login-evidence] capabilities loader probe failed: ${errorText(error)}`);
  }
  try {
    const direct = await fetch(`${serverUrl}/api/auth/capabilities`, { credentials: 'omit' });
    const body = await direct.text();
    log(`[login-evidence] capabilities plain probe -> HTTP ${direct.status} ${body.slice(0, 80)}`);
  } catch (error) {
    log(`[login-evidence] capabilities plain probe failed: ${errorText(error)}`);
  }
  const button = await waitFor('[data-testid="login-github-button"]', 30000);
  const label = normalize(button.textContent);
  check(label.length > 0, `GitHub entry has no visible label: "${label}"`);
  return `login-github-button visible label="${label}"`;
}

async function phaseDeviceAuthorization(serverUrl: string): Promise<string> {
  // Diagnostic: prove whether the device can read a simple same-origin-allowed GET
  // from the throwaway backend (distinguishes network/cleartext from CORS preflight).
  try {
    const probe = await fetch(`${serverUrl}/healthz`, { credentials: 'omit' });
    log(`[login-evidence] healthz probe -> HTTP ${probe.status}`);
  } catch (error) {
    log(`[login-evidence] healthz probe failed: ${errorText(error)}`);
  }
  const postCode = (requestFetch: typeof fetch) =>
    requestFetch(`${serverUrl}/api/auth/device/code`, {
      method: 'POST',
      credentials: 'omit',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: 'memoflow-mobile' }),
    });
  let response: Response;
  try {
    response = await postCode(fetch);
  } catch (error) {
    log(`[login-evidence] device/code fetch failed: ${errorText(error)}`);
    const rawFetch = (window as unknown as { CapacitorWebFetch?: typeof fetch }).CapacitorWebFetch;
    if (typeof rawFetch !== 'function') throw error;
    log('[login-evidence] device/code retrying with raw WebView fetch');
    response = await postCode(rawFetch);
  }
  const body = await response.text();
  check(
    response.ok,
    `POST /api/auth/device/code -> HTTP ${response.status}: ${body.slice(0, 200)}`,
  );
  let payload: { user_code?: unknown; verification_uri_complete?: unknown };
  try {
    payload = JSON.parse(body) as typeof payload;
  } catch {
    throw new Error(`device/code returned non-JSON: ${body.slice(0, 200)}`);
  }
  check(
    typeof payload.user_code === 'string' && payload.user_code.length > 0,
    `device/code missing user_code: ${body.slice(0, 200)}`,
  );
  check(
    typeof payload.verification_uri_complete === 'string' &&
      payload.verification_uri_complete.includes('/auth/device'),
    `device/code verification_uri_complete invalid: ${body.slice(0, 200)}`,
  );
  return `user_code=${payload.user_code} verification_uri_complete=${payload.verification_uri_complete}`;
}

async function phaseEmailRegisterSignIn(serverUrl: string): Promise<string> {
  const runtime = getWebRuntime();
  const client = createCloudAuthHttpClient({
    baseUrl: serverUrl,
    baseUrlProvider: () => getWebRuntime().authBaseUrl,
    tokenProvider: runtime.tokenProvider,
    onTokenReceived: (token) => getWebRuntime().persistToken(token),
    credentials: 'omit',
  });
  const email = `ci-login-evidence-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.test`;
  const password = 'Ci-Evidence-Passw0rd!';
  const signUp = await client.signUp({ email, password, name: 'CI Login Evidence' });
  check(signUp.ok, `sign-up failed: ${JSON.stringify(signUp).slice(0, 300)}`);
  const upSession = signUp.ok ? signUp.data.session : null;
  check(upSession, `sign-up returned no session: ${JSON.stringify(signUp).slice(0, 200)}`);
  const signIn = await client.signIn({ email, password });
  check(signIn.ok, `sign-in failed: ${JSON.stringify(signIn).slice(0, 300)}`);
  const inSession = signIn.ok ? signIn.data.session : null;
  check(inSession, 'sign-in returned no session');
  return `email=${email} signUpSession=${String(upSession?.id).slice(0, 8)} signInSession=${String(inSession?.id).slice(0, 8)}`;
}

async function phaseServerSwitch(): Promise<string> {
  const getFooter = () =>
    document.querySelector<HTMLElement>('[data-testid="auth-server-selection"]');
  const getTrigger = (): HTMLElement | null => {
    const footer = getFooter();
    if (!footer) return null;
    return (
      footer.querySelector<HTMLElement>('[aria-haspopup]') ??
      footer.querySelector<HTMLElement>('button')
    );
  };
  const findOfficial = () =>
    document.querySelector<HTMLElement>('[data-testid="auth-server-official"]');
  await waitFor('[data-testid="auth-server-selection"]', 10000);
  const probeButton = document.getElementById('login-evidence-probe-button');
  log('[login-evidence] probe button present=' + String(probeButton !== null));
  if (probeButton instanceof HTMLElement) {
    const before = probeButton.textContent;
    probeButton.click();
    await sleep(250);
    await nextTick();
    log(
      '[login-evidence] probe rerender before=' +
        String(before) +
        ' after=' +
        String(probeButton.textContent),
    );
  }
  const forgotLink = document.querySelector<HTMLElement>('[data-testid="login-forgot-link"]');
  if (forgotLink) {
    forgotLink.click();
    await sleep(300);
    let switched = document.querySelector('[data-testid="forgot-form"]') !== null;
    if (!switched) {
      forgotLink.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0, detail: 1 }));
      await sleep(300);
      switched = document.querySelector('[data-testid="forgot-form"]') !== null;
    }
    log(`[login-evidence] forgot-link click worked=${switched}`);
  } else {
    log('[login-evidence] forgot-link absent');
  }
  let trigger = getTrigger();
  if (!trigger) throw new Error('server footer has no trigger');
  let captured = 0;
  trigger.addEventListener('click', () => {
    captured += 1;
  });
  log(
    `[login-evidence] picker trigger tag=${String(trigger.tagName)} disabled=${String(trigger.getAttribute('disabled'))} haspopup=${String(trigger.getAttribute('aria-haspopup'))} inner=${trigger.querySelector('button') !== null}`,
  );
  const expandedNow = () => String(getTrigger()?.getAttribute('aria-expanded')) === 'true';
  let official = findOfficial();
  for (let attempt = 0; attempt < 10 && !official; attempt += 1) {
    trigger = getTrigger();
    if (!trigger) throw new Error('server footer has no trigger');
    if (!expandedNow()) {
      trigger.click();
      await sleep(600);
    }
    for (let i = 0; i < 8 && !official; i += 1) {
      await sleep(250);
      official = findOfficial();
    }
    if (!official && !expandedNow()) {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0, detail: 1 }));
      await sleep(600);
      for (let i = 0; i < 8 && !official; i += 1) {
        await sleep(250);
        official = findOfficial();
      }
    }
    log(
      `[login-evidence] picker attempt=${attempt} expanded=${String(getTrigger()?.getAttribute('aria-expanded'))} official=${official !== null} captured=${captured}`,
    );
  }
  if (!official) {
    throw new Error(
      `server picker menu did not open (aria-expanded=${String(getTrigger()?.getAttribute('aria-expanded'))}, captured=${captured}); ${describeDom()}`,
    );
  }
  const altUrl = 'https://alt-selftest.memoflow.test';
  installServerInfoStub(altUrl);
  const selfHosted = document.querySelector<HTMLElement>('[data-testid="auth-server-self-hosted"]');
  if (!selfHosted) throw new Error('server picker has no self-hosted option');
  selfHosted.click();
  await sleep(300);
  if (document.querySelector('[data-testid="auth-server-input"]') === null) {
    selfHosted.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0, detail: 1 }));
  }
  const input = await waitFor('[data-testid="auth-server-input"]', 10000);
  const editable = input as HTMLInputElement;
  editable.value = altUrl;
  editable.dispatchEvent(new Event('input', { bubbles: true }));
  editable.dispatchEvent(new Event('change', { bubbles: true }));
  // The shadcn Input wraps `useVModel(passive)` which flushes its emit on the next
  // tick; give it a beat so the picker reads the typed address, not the old value.
  await sleep(400);
  const discover = document.querySelector<HTMLElement>('[data-testid="auth-server-discover"]');
  if (!discover) throw new Error('server picker has no discover/connect button');
  discover.click();
  const form = document.querySelector<HTMLElement>('form');
  if (form) {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  }
  await poll(
    () => {
      const footer = getFooter();
      return footer ? normalize(footer.textContent).includes(altUrl) : false;
    },
    20000,
    `footer did not switch to ${altUrl}; ${describeDom()}`,
  );
  return `footer switched to "${altUrl}"`;
}

function renderPanel(result: LoginEvidenceResult): void {
  const panel = document.getElementById('login-evidence-panel');
  if (!panel) return;
  const passedCount = result.phases.filter((phase) => phase.passed).length;
  const rows = result.phases
    .map((phase) => {
      const detail = phase.passed ? phase.evidence : (phase.error ?? 'failed');
      const cls = phase.passed ? 'phase-passed' : 'phase-failed';
      return `<div class="${cls}">${phase.passed ? '✓' : '✗'} ${phase.key} (${phase.ms}ms) — ${detail}</div>`;
    })
    .join('');
  panel.innerHTML =
    `<div class="summary ${result.passed ? 'passed' : 'failed'}">` +
    `登录页证据自检：${result.passed ? '全部通过' : '存在失败'} ${passedCount}/${result.phases.length}` +
    ` · server=${result.server} · mode=${result.runtime.mode}</div>${rows}`;
}

async function runEvidence(): Promise<void> {
  const startedAt = Date.now();
  let serverUrl = 'http://localhost:3000';
  const phases: PhaseOutcome[] = [];

  const record = async (key: string, label: string, fn: () => Promise<string>): Promise<void> => {
    const start = Date.now();
    try {
      const evidence = await fn();
      phases.push({ key, label, passed: true, evidence, ms: Date.now() - start });
      log(`[login-evidence] phase ${key} passed: ${evidence}`);
    } catch (error) {
      const message = errorText(error);
      phases.push({
        key,
        label,
        passed: false,
        evidence: '',
        error: message,
        ms: Date.now() - start,
      });
      log(`[login-evidence] phase ${key} FAILED: ${message}`);
    }
  };

  try {
    serverUrl = resolveServerUrl();
    await bootstrapAuthPage(serverUrl);
    // The real login page mounts asynchronously; wait for its root first.
    await waitFor('[data-testid="web-auth-page"]', 30000);
    await record('server-entry', '① 首启登录页服务器入口可见', () => phaseServerEntry(serverUrl));
    await record('github-entry', '③ GitHub 登录入口可见', () => phaseGithubEntry(serverUrl));
    await record('device-auth', '③ 设备授权端点可用（无真实账号/凭据）', () =>
      phaseDeviceAuthorization(serverUrl),
    );
    await record('email-flow', '④ 邮箱注册/登录对临时测试后端跑通', () =>
      phaseEmailRegisterSignIn(serverUrl),
    );
    await record('server-switch', '② 打开服务器选择并切换后入口目标变化', () =>
      phaseServerSwitch(),
    );
  } catch (error) {
    window.__loginEvidenceError = errorText(error);
    log(`[login-evidence] bootstrap/error: ${window.__loginEvidenceError}`);
  }

  const passed = phases.length > 0 && phases.every((phase) => phase.passed);
  const result: LoginEvidenceResult = {
    passed,
    phases,
    totalMs: Date.now() - startedAt,
    server: serverUrl,
    runtime: {
      mode: getWebRuntime().mode,
      isNativePlatform: isCapacitorNative(),
    },
  };
  window.__loginEvidenceResult = result;
  renderPanel(result);
  log(
    `[login-evidence] done passed=${passed} phases=${phases.filter((p) => p.passed).length}/${phases.length} totalMs=${result.totalMs} server=${serverUrl}`,
  );
  log(`[login-evidence] result-json ${JSON.stringify(result)}`);
}

void runEvidence();

window.addEventListener('error', (event) => {
  log(`[login-evidence] window-error ${event.message} @ ${event.filename}:${event.lineno}`);
});
window.addEventListener('unhandledrejection', (event) => {
  log(`[login-evidence] unhandled-rejection ${errorText(event.reason)}`);
});

Promise.resolve().then(() => {
  log('[login-evidence] microtask-probe fired');
});
window.setTimeout(() => {
  log('[login-evidence] timeout-probe fired');
}, 0);
