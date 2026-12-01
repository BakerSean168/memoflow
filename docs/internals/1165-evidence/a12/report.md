# A12/P4 Electron 开发态验收

Refs #1165

基线：ac72429381449fbdec93dcc03b9f2f4c4513e658。分支：docs/1165-p4-electron-acceptance。

## 结论

本次为卡点交付，未完成会话回放，不代表验收通过。未修改生产代码或新增测试。

| 判据                     | 结论 | 证据                               |
| ------------------------ | ---- | ---------------------------------- |
| reasoning 分段独立条目   | 未验 | profile-access.png：工作区入口空白 |
| 工具的人类可读标签       | 未验 | 同上，未送入工具事件               |
| 默认折叠、展开与组头耗时 | 未验 | 同上，未进入会话                   |
| 流式、结算及历史回放     | 未验 | 同上，未启动回放                   |

## 复现与卡点

启动命令：

```sh
MEMOFLOW_DESKTOP_STORAGE_TEST_ROOT=/tmp/memoflow-1165-p4-profile DISPLAY=:0 NX_TUI=false NX_DEFAULT_OUTPUT_STYLE=stream flock -n "$XDG_RUNTIME_DIR/memoflow-heavy.lock" pnpm nx run desktop:serve
MEMOFLOW_API_URL=http://127.0.0.1:20210 node /tmp/1165-p4-driver.cjs
```

Vite 实际地址 http://localhost:20220/；Electron 主进程完成初始化。Playwright 使用另一个隔离目录 /tmp/memoflow-1165-p4-playwright，不使用真实账号。首次直接驱动缺少 API 地址导致退出，原文：`Desktop API base URL is not configured. Set MEMOFLOW_API_URL, API_BASE_URL, VITE_API_URL, PROXY_TARGET_URL, or API_DOMAIN.` 添加本地地址后可打开窗口，但 renderer 未完成引导。

开发服务日志连续报告 attempt 1/5 至 5/5：

```text
[DesktopRenderer] Bootstrap import attempt 5/5 failed TypeError: Failed to fetch dynamically imported module: http://localhost:20220/src/renderer/bootstrap/auth.ts
```

截图等待 30 秒后取得，URL 为 http://localhost:20220/#/profile-access，body 文本为空。定位入口 apps/desktop/src/renderer/bootstrap/auth.ts；尚未确定失败的传递依赖。事后单独读取入口可返回转换后的 JS，因此不能断言入口文件缺失。缺少可成功初始化的 Profile Access renderer，尚未走到夹具注入。该卡点未修复。

## 回放来源与下一步

候选现有夹具：packages/ai/src/server/local-agent/**fixtures**/t3-reasoning-completed.ndjson 和 t3-reasoning-interrupted.ndjson，包含 summaryIndex 分段事件。现有消费示例在 packages/ai/src/server/local-agent/codex-driver.spec.ts 的 fixtureDriver，使用模拟子进程协议。此次未把这些事件送入真实应用，亦未验证工具标签。后续应先采集 renderer 失败的传递请求并恢复引导，再配置隔离的夹具驱动，逐条执行四项验收。

## 截图索引

- [profile-access.png](./profile-access.png)：真实 Electron Profile Access 空白窗口，仅证明入口阻塞。

## 临时驱动全文

```js
const { _electron } = require(process.cwd() + '/node_modules/playwright');
(async () => {
  let app;
  try {
    app = await _electron.launch({
      args: [process.cwd() + '/apps/desktop/dist-electron/main.cjs', '--no-sandbox'],
      cwd: process.cwd() + '/apps/desktop',
      env: {
        ...process.env,
        DISPLAY: ':0',
        NODE_ENV: 'development',
        VITE_DEV_SERVER_URL: 'http://localhost:20220',
        MEMOFLOW_DESKTOP_STORAGE_TEST_ROOT: '/tmp/memoflow-1165-p4-playwright',
      },
    });
    await new Promise((r) => setTimeout(r, 30000));
    const page = app.windows().find((p) => !p.url().startsWith('devtools:'));
    console.log(app.windows().map((p) => p.url()));
    await page.screenshot({
      path: process.cwd() + '/docs/internals/1165-evidence/a12/profile-access.png',
    });
    console.log(await page.locator('body').innerText());
  } catch (e) {
    console.error(e);
    process.exitCode = 1;
  } finally {
    if (app) await app.close();
  }
})();
```

## 第三次尝试（R3）

基线 59bdec5d49b5e1dfecb6375b5bd4260d56523553；分支 docs/1165-p4-electron-acceptance-r3。未修改生产代码或新增测试。结论：会话选中已打通，完整视觉验收仍未完成，不代表验收通过。

### 打开会话的方法与实际结果

先读 packages/app-vue/src/layouts/shell/AppShell.vue 的 handleSelectConversation：侧栏查找 summary 后调用 aiRef.selectConversation。packages/ai-ui/src/views/AIChatView.vue 暴露该方法；useConversationProjection.ts 的 selectConversation 设置 runtimeChoice、chatConversationId 并调用 refreshRuntimeHistory/refreshRuntimeUsage。

临时 Playwright Electron 驱动沿用隔离测试目录 /tmp/memoflow-1165-p4-playwright 和真实 electronAPI。通过 DOM 的 __vueParentComponent 查找暴露 selectConversation 的组件，传入 IPC create_conversation 返回的完整 summary。首次遍历遇到 TypeError: object is not iterable；修正数组判断后出现 AIChatView exposed instance not found；补充 DOM 组件引用与 Suspense 分支遍历后成功。没有改应用代码或伪造 UI 数据。

completed 会话 be635e5d-5fdb-416a-a4c7-7da13e4f3e5a：OPEN 与 REOPEN 返回相同 ID，assistant:start 返回 ok:true。发送后重新调用 selectConversation 加载历史，显示 Replay fixture 和“工作了 1ms”。
interrupted 会话 756265ca-bee1-465d-9de4-6d5d9bca7b99：OPEN、SEND、REOPEN 均成功，历史显示“这段历史不完整，未完成的操作不会自动重放。”和“你停止了本次回复 · 1ms”。

### 四判据

| 判据                                   | 结论 | 实际证据与缺口                                           |
| -------------------------------------- | ---- | -------------------------------------------------------- |
| reasoning 按 summaryIndex 分段独立呈现 | 未验 | 仅见折叠组头，未展开检查分段                             |
| 工具人类可读标签                       | 未验 | 未展开工具明细                                           |
| 默认折叠、展开与组头耗时               | 未验 | 已见默认组头与 1ms；未验证展开                           |
| 流式、结算及历史回放                   | 未验 | 两种历史可重开，interrupted 提示正确；未捕获逐帧流式事件 |

尚缺流式事件捕获、展开后的分段与工具标签截图。IPC 直接启动后 UI 未实时呈现消息，重新选择会话可加载历史；本次不能据此认定产品实时流存在缺陷，因为启动没有通过 UI 发送路径建立订阅。诊断脚本与原始日志保留在 /tmp/1165-r3-*，未入库。

### 截图索引

- [r3-profile-access.png](./r3-profile-access.png)：隔离账号入口。
- [r3-before-open.png](./r3-before-open.png)：最后一轮打开新会话前的工作区。
- [r3-workspace-retry-3.png](./r3-workspace-retry-3.png)：首次成功选中后直接 IPC 发送的画面。
- [r3-workspace-retry-history.png](./r3-workspace-retry-history.png)：completed 历史重开。
- [r3-workspace-retry-interrupted.png](./r3-workspace-retry-interrupted.png)：interrupted 历史重开及不完整历史提示。
