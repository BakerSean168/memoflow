/**
 * #1688 mobile SQLite verification self-test page (static document).
 *
 * A single self-contained HTML document (no Vue/Tailwind build step) that the Capacitor WebView
 * loads at `/#/mobile-selftest` (or `/mobile-selftest`). Its inline module imports
 * `./bootstrap.js`, the esbuild bundle of `main.ts` + `powersync-self-test.ts`, which in turn
 * loads `./worker.js` and the WA-SQLite wasm files next to it for the web fallback path.
 */
export function renderSelfTestHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>MemoFlow 手机端 SQLite 自检（#1688）</title>
    <style>
      :root { color-scheme: light dark; }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        padding: 16px;
        font-family: system-ui, -apple-system, 'Segoe UI', Roboto, 'Noto Sans SC', sans-serif;
        background: #f6f7f9;
        color: #1c1f24;
        line-height: 1.5;
      }
      h1 { font-size: 20px; margin: 0 0 4px; }
      .sub { color: #5b6270; font-size: 13px; margin-bottom: 12px; }
      .card { background: #fff; border: 1px solid #e3e6eb; border-radius: 10px; padding: 12px 14px; margin-bottom: 10px; }
      .actions { margin-bottom: 12px; }
      .summary { font-weight: 600; }
      .summary.passed { color: #18794e; }
      .summary.failed { color: #c4320a; }
      .runtime { font-size: 13px; color: #3f4654; word-break: break-all; white-space: pre-wrap; }
      .phase { border-top: 1px solid #eef0f3; padding: 10px 0; }
      .phase:first-child { border-top: none; }
      .phase-head { display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap; }
      .badge { font-size: 12px; font-weight: 700; padding: 2px 8px; border-radius: 999px; }
      .badge.passed { background: #e6f4ea; color: #18794e; }
      .badge.failed { background: #fde8e4; color: #c4320a; }
      .phase-label { font-weight: 600; }
      .phase-ms { color: #6b7280; font-size: 12px; margin-left: auto; }
      .evidence { margin-top: 4px; font-size: 13px; word-break: break-all; white-space: pre-wrap; }
      pre { margin: 4px 0 0; padding: 8px; border-radius: 6px; background: #f3f4f6; font-size: 12px; overflow-x: auto; white-space: pre-wrap; word-break: break-all; }
      pre.error { background: #fde8e4; color: #7a1f0c; }
      button { font-size: 15px; padding: 10px 16px; border-radius: 8px; border: 1px solid #cbd2dc; background: #fff; }
      button:disabled { opacity: 0.5; }
      code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; }
    </style>
  </head>
  <body>
    <h1>MemoFlow 手机端 SQLite 自检（#1688）</h1>
    <div class="sub">真实调用已锁定版本：@powersync/capacitor 0.10.3 · @powersync/web 2.7.2 · @capacitor-community/sqlite 9.0.0</div>
    <div class="actions"><button id="run">重新自检</button></div>
    <div class="card">
      <div id="summary" class="summary">正在自检…</div>
      <div id="runtime" class="runtime"></div>
    </div>
    <div class="card" id="phases"></div>
    <div class="card"><details><summary>原始 JSON（供核对/截图）</summary><pre id="result-json"></pre></details></div>
    <script type="module">
      import './bootstrap.js';
    </script>
  </body>
</html>
`;
}
