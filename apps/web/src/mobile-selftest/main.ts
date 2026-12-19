/**
 * #1688 mobile SQLite verification self-test page (entry).
 *
 * Bootstraps a single self-contained HTML document that the Capacitor WebView loads at
 * `/#/mobile-selftest` (or `/mobile-selftest`). It renders the phase results returned by
 * `runMobileSelfTest()` and exposes them on `window.__mobileSelfTestResult` (and as JSON in
 * `<pre id="result-json">`) so a headless browser or `chrome://inspect` can capture evidence.
 *
 * Only used by the standalone self-test build (`apps/mobile-capacitor/scripts/build-selftest-page.mjs`);
 * the regular MemoFlow web app never imports this file.
 */
import { runMobileSelfTest, type SelfTestResult } from './powersync-self-test';

declare global {
  interface Window {
    __mobileSelfTestResult?: SelfTestResult;
    __mobileSelfTestError?: string;
    /** Set by the verification harness right before navigating to the page. */
    __MOBILE_SELFTEST_OPTIONS__?: {
      dbFilename?: string;
      isolationDbFilename?: string;
      watchTimeoutMs?: number;
    };
  }
}

function errorText(error: Error): string {
  const { name, message } = error;
  return name ? `${name}: ${message}` : message;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderResult(result: SelfTestResult): void {
  const summary = document.getElementById('summary');
  const runtime = document.getElementById('runtime');
  const phases = document.getElementById('phases');
  if (summary) {
    summary.className = `summary ${result.passed ? 'passed' : 'failed'}`;
    summary.textContent = result.passed
      ? `全部通过（${result.phases.length}/${result.phases.length} 项，总计 ${result.totalMs} ms）`
      : `存在失败项（通过 ${result.phases.filter((phase) => phase.status === 'passed').length}/${result.phases.length}，总计 ${result.totalMs} ms）`;
  }
  if (runtime) {
    runtime.textContent = [
      `platform=${result.runtime.platform}`,
      `isNativePlatform=${result.runtime.isNativePlatform}`,
      `sdkName=${result.runtime.sdkName || '（建库后填充）'}`,
      `dbFilename=${result.runtime.dbFilename}`,
      `isolationDbFilename=${result.runtime.isolationDbFilename}`,
    ].join('\n');
  }
  if (phases) {
    phases.innerHTML = result.phases
      .map((phase, index) => {
        const badge =
          phase.status === 'passed'
            ? '<span class="badge passed">通过</span>'
            : '<span class="badge failed">失败</span>';
        const body =
          phase.status === 'passed'
            ? `<div class="evidence">${escapeHtml(phase.evidence)}</div>`
            : `<pre class="error">${escapeHtml(phase.error ?? '（无错误信息）')}</pre>`;
        return `<div class="phase" data-index="${index}" data-key="${phase.key}" data-status="${phase.status}">
          <div class="phase-head">${badge}<span class="phase-label">${index + 1}. ${escapeHtml(phase.label)}</span><span class="phase-ms">${phase.ms} ms</span></div>
          ${body}
        </div>`;
      })
      .join('');
  }
  const json = document.getElementById('result-json');
  if (json) json.textContent = JSON.stringify(result, null, 2);
}

async function main(): Promise<void> {
  const runButton = document.getElementById('run') as HTMLButtonElement | null;
  const run = async () => {
    if (runButton) runButton.disabled = true;
    try {
      const result = await runMobileSelfTest(window.__MOBILE_SELFTEST_OPTIONS__ ?? {});
      window.__mobileSelfTestResult = result;
      renderResult(result);
      const openEvidence = result.phases.find((phase) => phase.key === 'open')?.evidence ?? '';
      const persistedMarker =
        /persistedMarkerBeforeWrite=(true|false)/.exec(openEvidence)?.[1] ?? 'unknown';
      const passedPhases = result.phases.filter((phase) => phase.status === 'passed').length;
      console.log(
        `[mobile-selftest] done passed=${result.passed} phases=${passedPhases}/${result.phases.length} totalMs=${result.totalMs} persistedMarkerBeforeWrite=${persistedMarker}`,
      );
    } catch (error) {
      const message =
        error instanceof Error ? `${errorText(error)}\n${error.stack ?? ''}` : String(error);
      window.__mobileSelfTestError = message;
      const summary = document.getElementById('summary');
      if (summary) {
        summary.className = 'summary failed';
        summary.textContent = '自检启动失败';
      }
      const phases = document.getElementById('phases');
      if (phases) phases.innerHTML = `<pre class="error">${escapeHtml(message)}</pre>`;
      console.error('[mobile-selftest] failed to start', error);
    } finally {
      if (runButton) runButton.disabled = false;
    }
  };
  runButton?.addEventListener('click', () => void run());
  await run();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => void main());
} else {
  void main();
}
