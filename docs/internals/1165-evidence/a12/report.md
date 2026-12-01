# A12/P4 Electron 开发态验收

Refs #1165

基线：ac72429381449fbdec93dcc03b9f2f4c4513e658。分支：docs/1165-p4-electron-acceptance。

## 第二次尝试（R2）

基线：59bdec5d49b5e1dfecb6375b5bd4260d56523553。分支：docs/1165-p4-electron-acceptance-r2。

本轮未完成四项呈现验收。继承诊断棒结论：引导失败为间歇性网络抖动，不是已确认的代码缺陷；未修改生产代码、未新增测试文件。

| 判据                               | 结论 | 本轮证据与缺口                                                       |
| ---------------------------------- | ---- | -------------------------------------------------------------------- |
| reasoning 按 summaryIndex 独立呈现 | 未验 | completed 夹具驱动已接入，但未打开对应会话，无分段截图               |
| 工具的人类可读标签                 | 未验 | 未获得工具条目呈现，不能判断标签                                     |
| 默认折叠、展开与组头耗时           | 未验 | 未操作会话组头                                                       |
| 流式、结算及历史回放               | 未验 | 运行时接受消息不等于流式/结算成功；未验证 interrupted 夹具或历史重开 |

### 运行证据

按上文 desktop:serve 命令启动服务，Playwright 使用原始 Electron 参数（仅 --no-sandbox），API 为 http://127.0.0.1:20210，用户数据限定 /tmp/memoflow-1165-p4-playwright。通过真实注册界面创建本地 Acceptance 1165 账号，无真实账号。

首次 Profile Access 成功，注册后工作区空白；启动重试 1 入口空白，重试 2 成功进入工作区。后续夹具接入启动再次工作区空白；间隔 30 秒后执行重试 3 并增加 --log-net-log=/tmp/1165-netlog.json，成功进入工作区。三次用于恢复引导的重试均有至少 30 秒启动间隔；另有正常的夹具接入/发送启动。netlog 已完成写入，net_error=-21（ERR_NETWORK_CHANGED）共 858 条事件（并非请求数），支持继承的环境抖动结论。完整 netlog 保留 /tmp，不纳入仓库。

临时 /tmp/1165-r2-fixture 消费 codex-driver.spec.ts 的 fixtureDriver 协议，从 t3-reasoning-completed.ndjson 读取 emit_inbound 帧。通过真实 electronAPI 的 ai:local-agent 保存 codex 驱动，probe_connection 返回 ready、模型 model / Fixture，create_conversation 成功。第一次发送因旧示例 permissionMode=supervised 被 VALIDATION_ERROR 拒绝；仅修改临时脚本为 full-access 后，ai:runtime:assistant:start 返回 {"ok":true,"data":null}。此返回只证明命令被接受，不证明帧已结算或持久化。

最终截图仍为 Quick Chat；未建立 IPC 创建会话与 UI 选中会话的连接，未捕获运行时事件或验证历史。因此本轮证据不足，不能对生产呈现是否符合 T3 结构下结论。后续需在已打开的 UI 会话中发送两种夹具，捕获流式事件并重开历史后逐项截图。本地脚本和日志均在 /tmp/1165-r2-*，无仓库测试文件。

### R2 截图索引

- [r2-profile-access.png](./r2-profile-access.png)：隔离账号入口（后续启动覆盖为已有隔离账号）。
- [r2-workspace-entry.png](./r2-workspace-entry.png)：注册后的空白工作区。
- [r2-workspace-retry-1.png](./r2-workspace-retry-1.png)：第一次重试的空白入口。
- [r2-workspace-retry-2.png](./r2-workspace-retry-2.png)：第二次重试成功进入 Quick Chat。
- [r2-workspace-retry-fixture.png](./r2-workspace-retry-fixture.png)：夹具接入启动的空白工作区。
- [r2-workspace-retry-3-netlog.png](./r2-workspace-retry-3-netlog.png)：第三次重试及驱动探测成功后的工作区。
- [r2-workspace-retry-replay.png](./r2-workspace-retry-replay.png)：消息接受后仍在 Quick Chat；四判据均无可验收的会话截图。

## 第一棒结论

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

## 第四次尝试（R4）

从 origin/main 的 f1d0488b60cf6b6d26565dd46718e84c2e524d27 新建 docs/1165-p4-electron-acceptance-r4。仅补采集，不修改生产代码或新增测试。R3 临时驱动仍可用；本轮重新启动隔离开发服务，服务与采集使用不同 /tmp 配置目录，避免配置目录争用。

### 操作及阻塞

首次解锁后窗口进入 `chrome-error://chromewebdata/`。开发服务再次报告 `Bootstrap import attempt 5/5 failed TypeError: Failed to fetch dynamically imported module: http://localhost:20220/src/renderer/bootstrap/auth.ts`。恢复后建立 completed 会话，IPC 启动夹具并重选会话；这一步只用于历史呈现，不是 UI 流式验收。

先点“工作了 1ms”，再点“共 4 次工具调用”，可见三条“已思考”和一条“已调用 command”。第二层截图尚未展示 reasoning 正文，不能据此确认 summaryIndex 独立分段。工具文字目前只确认通用 command 标签，未确认具体命令人类可读名称。

UI 路径在已打开会话输入 `R4 UI streaming fixture` 并按 Enter，旁路监听 `ai:runtime:workspace:event`，记录为 `[]`；输入仍留在编辑器，模型控件为“选择模型”。此尝试未完成有效发送，不能认定产品实时流存在缺陷。临时脚本和完整日志保留 /tmp/1165-r4-*，未入库。

interrupted 采集尝试未取得窗口，窗口列表 `[]`，随后报 `TypeError: Cannot read properties of undefined (reading 'screenshot')`。未取得 interrupted 展开截图。

### 四判据结论

| 判据                               | 结论 | 证据与缺口                                                                 |
| ---------------------------------- | ---- | -------------------------------------------------------------------------- |
| reasoning 按 summaryIndex 独立呈现 | 未验 | 二层展开可见三条思考活动，正文分段尚缺证据                                 |
| 工具的人类可读标签                 | 未验 | 可见“已调用 command”，尚缺详情及具体命令标签证据                           |
| 默认折叠、展开与组头耗时           | 未验 | completed 默认组头及两层展开可操作，显示“工作了 1ms”；interrupted 展开未验 |
| 流式、结算及历史回放               | 未验 | completed 历史重开成功；UI 发送未建立有效请求，缺逐帧事件与流式结算证据    |

### R4 截图索引

- [r4-profile-access.png](./r4-profile-access.png)：隔离账号入口。
- [r4-workspace-retry-1.png](./r4-workspace-retry-1.png)：首次工作区加载失败。
- [r4-before-open.png](./r4-before-open.png)：选择新建会话前。
- [r4-completed-expanded.png](./r4-completed-expanded.png)：completed 组头展开。
- [r4-tools-expanded.png](./r4-tools-expanded.png)：第二层活动组展开，三条思考与 command 标签。
- [r4-workspace-retry-2.png](./r4-workspace-retry-2.png)：completed 展开后的工作区。
- [r4-workspace-retry-3.png](./r4-workspace-retry-3.png)：第二层展开后的工作区。
- [r4-ui-send.png](./r4-ui-send.png)：输入后按 Enter，模型尚未选择，未发出有效流式请求。
- [r4-workspace-retry-ui.png](./r4-workspace-retry-ui.png)：上述 UI 尝试后的工作区。

最后补采尝试计划逐条展开正文、通过模型控件选择 Fixture 后再次 UI 发送，但解锁后再次进入 `chrome-error://chromewebdata/`，未执行到这些步骤；没有产生补充正文或流式事件证据。对应 [r4-workspace-retry-model.png](./r4-workspace-retry-model.png)。后续需要恢复稳定工作区入口，先选定模型并确认发送按钮可用，再记录真实 UI 发送的逐帧事件、结算和重开历史；同时补齐 completed/interrupted 每条详情的截图。此次为缺口交付，四判据均未完整验收。

## 第五次尝试（R5）

从 origin/main 的 0ab2aa07fd1f557080794b3572b10efb456f7b6f 新建 docs/1165-p4-electron-acceptance-r5。沿用已核对的 R4 临时 Playwright Electron 驱动、隔离账号与 /tmp 配置；未修改生产代码或新增测试。共享预览返回 available:false，沿用 Electron 采集。

| 判据                               | 结论 | 本轮证据与缺口                                                                                                                    |
| ---------------------------------- | ---- | --------------------------------------------------------------------------------------------------------------------------------- |
| reasoning 正文按 summaryIndex 分段 | 未验 | 正文层可见 Final summary one、Summary two、Completion without deltas 三个独立条目；第三条截图底部裁切，缺逐条完整截图             |
| 工具具体命令的人类可读标签         | 不符 | 展开后标签仍为“已调用 command”，详情为 commandExecution，未显示具体命令名称；结论仅限本夹具呈现                                   |
| interrupted 展开                   | 未验 | 补采进程退出 143，未生成 interrupted 截图                                                                                         |
| UI 发送逐帧、结算、重开历史        | 未验 | 选择 Fixture 后输入仍留在编辑器；按钮诊断 ai-chat-send-message disabled:true，无有效发送，事件数组 []；不能据此认定产品实时流缺陷 |

初次入口 chrome-error://chromewebdata/，服务原文：`Bootstrap import attempt 5/5 failed TypeError: Failed to fetch dynamically imported module: http://localhost:20220/src/renderer/bootstrap/auth.ts`。间隔 30 秒后第一次恢复重启进入工作区，completed 历史创建、启动和重选成功。第二次采集完成正文展开，发送诊断误用 ai-chat-send 定位导致 `locator.click: Timeout 3000ms exceeded`；实际按钮为 ai-chat-send-message，诊断显示禁用。修正定位后计划第三次补采，等待启动的命令退出 143，未生成 retry3 日志，不能声称该次已启动 Electron。未继续重启。服务另记录 bootstrap/app.ts 动态导入失败，仍按继承的环境抖动处理。

本轮截图会被后续采集覆盖，以下索引以最终落盘内容为准。脚本及原始日志保留 /tmp/1165-r5-*。

### R5 截图索引

- [r5-profile-access.png](./r5-profile-access.png)：隔离账号入口。
- [r5-workspace-retry-initial.png](./r5-workspace-retry-initial.png)：首次入口失败。
- [r5-before-open.png](./r5-before-open.png)：创建 completed 会话后、选中前。
- [r5-completed-expanded.png](./r5-completed-expanded.png)：completed 组头展开。
- [r5-tools-expanded.png](./r5-tools-expanded.png)：活动组展开。
- [r5-completed-details.png](./r5-completed-details.png)：正文及工具详情；第三条正文底部裁切。
- [r5-ui-send.png](./r5-ui-send.png)：Fixture 输入尝试，未有效发送。
- [r5-workspace-retry-1.png](./r5-workspace-retry-1.png)：第一次恢复采集最终工作区。

## 第六次尝试（R6）

从 origin/main 的 82f92fdd78190e87bf7876ef09b032eac6766fbc 新建 docs/1165-p4-electron-acceptance-r6。先诊断，再尝试补采；未改生产代码或新增测试。

### 诊断

完整读取 t3-reasoning-completed.ndjson 与 t3-reasoning-interrupted.ndjson：工具条目均有 `commandExecution.command: "pwd"`，且 `commandActions` 含 `command: "pwd"`。因此夹具本身有具体命令名，不能把 R5 的通用 command 标签解释为数据缺失。继承 R5 展开截图的“不符”结论，未重复采集工具项。

发送条件链：AIFooterComposerPrimaryActions 的 disabled 为 !canSubmit；AIFooterComposer 要求非 loading、canSend 且有正文或附件。useAIChatView 还要求无聊天加载、附件接收、Goal 加载/恢复/人工交接；local_agent 分支的 useLocalAssistantChoices.canSend 要求连接启用且所选 modelId 在模型列表中。普通模型分支要求模型选择完成、selectedModel 存在及目录模型 ready。代码没有 fixture/回放会话按设计禁发的条件。临时驱动 model/list 返回 id=model、displayName=Fixture；仅选中显示名称不能证明运行时所有条件满足。因本轮入口失败，未取得运行时条件值，R5 disabled:true 的具体根因仍未确认，未强行发送。

### 补采路径与上限

核对 /tmp/1165-r5-interrupted.cjs、/tmp/1165-r3-interrupted-fixture 和 /tmp/1165-r2-fixture 后派生 /tmp/1165-r6-* 脚本，计划以更高视口补齐第三条正文和 interrupted 展开。开发服务 20220 端口在监听。共享 preview_status 初始 available:false，preview_open 可打开开发网页，但该入口不能替代 Electron IPC 回放，已关闭该预览标签。

首次 Electron 启动窗口列表为 `[]`，原文 `TypeError: Cannot read properties of undefined (reading 'screenshot')`。间隔 30 秒后第一次恢复尝试 interrupted，仍为相同错误；再间隔 30 秒，第二次恢复尝试 completed，额外设置独立 XDG_CONFIG_HOME=/tmp/memoflow-1165-r6-config 排除配置争用，仍为相同错误。两次恢复额度耗尽，停止重启。三次进程均退出 1，没有进入工作区，不能认定为产品缺陷，也不能宣称补采成功。原始日志在 /tmp/1165-r6-completed.log、/tmp/1165-r6-retry1.log、/tmp/1165-r6-retry2.log。

| 判据                               | 结论 | 证据与缺口                                                                              |
| ---------------------------------- | ---- | --------------------------------------------------------------------------------------- |
| reasoning 正文按 summaryIndex 分段 | 未验 | 继承 R5 三条独立正文可见；第三条完整未裁切截图未取得                                    |
| 工具具体命令的人类可读标签         | 不符 | 夹具明确含 pwd；R5 展开仍显示通用 command/commandExecution，见 r5-completed-details.png |
| interrupted 展开                   | 未验 | 本轮窗口列表为空，未取得展开截图                                                        |
| UI 发送逐帧、结算、重开历史        | 未验 | 代码允许满足条件后发送，但实际禁用根因未确认；无有效 UI 发送与事件序列                  |

### R6 截图索引

本轮没有生成 r6- 截图：所有尝试均在取得窗口前失败。第三条正文完整截图与 interrupted 展开截图仍缺失；不以旧截图冒充本轮补采。继承工具证据：[r5-completed-details.png](./r5-completed-details.png)。

## R7：工具命令透传修复与补验

基线 origin/main 0057336f8d2e4ea8edd8503094ea60c2619a2f99；分支 fix/1165-a12-tool-label。

### 断点与修复

原始 completed/interrupted NDJSON 的 commandExecution 含 command=pwd 及 commandActions[].command=pwd。第一个丢失点在 CodexDriver.nativeItemDetail：kind=command 被转成 {kind:tool,name:commandExecution}，没有保留 command。local-agent-runtime 的 item 投影与事件持久化透传 detail；ChatItem 的 nativeItems 因而只能携带该通用 tool detail。chat-items-to-timeline 的 detailCommand 仅接收 kind=command，因此 entry.command 为空，逻辑层退回通用标签。AIWorkEntryRow 的 toolName 同时未读取已有 entry.command，是第二个呈现断点。

本轮新增有界 command detail 契约并从驱动保留公开 command 字段，让既有适配器透传 entry.command；行组件优先将命令作为工具名称，沿用 MemoFlow 的状态文案。对照本地 T3 固定 59c38681 的 MessagesTimeline.logic.ts 158–164、258–277 及 packages/client-runtime/src/work-log/commandLabel.ts：上游以 entry.command 优先生成标签。本轮修复优先级和数据缺口；未引入上游完整 shell wrapper 解析器，因此复杂 shell 包装命令的显示简化不在本轮验证范围。

### Electron 补验结果

沿用 /tmp/1165-r6-completed.cjs 与 interrupted.cjs 派生 R7 脚本，使用隔离 /tmp profile、原 Electron IPC 回放通道。首次 completed 启动及恢复一均窗口列表 []，读取 screenshot 报 TypeError。恢复二尝试 interrupted；原始输出留在 /tmp/1165-r7-retry2.log。两轮恢复后停止，不把启动失败视为产品验证通过。

| 项目                   | 结果 | 证据与缺口                                           |
| ---------------------- | ---- | ---------------------------------------------------- |
| completed 工具标签 pwd | 未验 | 窗口获取失败，无本轮截图；驱动回归已断言 command=pwd |
| UI 发送与逐帧流式      | 未验 | 未进入工作区，未选择模型或发出 UI 请求，无逐帧事件   |
| interrupted 展开       | 未验 | 恢复尝试未取得可操作工作区，无展开截图               |

驱动最近测试：25 passed、1 expected fail（26），单 worker。没有新增测试文件；architecture-review-registry.json 没有 codex-driver.spec.ts 条目，无对应 hash 可更新。此次代码修复不能替代 Electron 呈现验收，三项仍需可用窗口补证。

后置检查：docs-check、governance-check 通过。pnpm check:changed 退出 1：goal-ui:test 的 GoalRecordDialog 提交生命周期断言，以及 setting-ui:test / setting-ui:test:contract 的 AISettings 状态与断开确认断言失败。未认定这些失败的根因，未修改无关模块；完整日志 /tmp/1165-r7-changed.log，Nx run https://nx.app/runs/olvrlvHvDd。相关类型检查未报告错误，不能把整次 changed 检查记为通过。

## R8：空窗口原因对照与补验

基线 29648fbf424c99f43b146ddd5f9e1a5aac4118a2；分支 docs/1165-a12-r8-evidence。仅修改测试启动和证据，未修改产品代码。

### 窗口问题定性

本轮受控对照确认：未设置 API 地址会在建窗前失败。主进程原文 `App ready sequence failed`、`Desktop API base URL is not configured. Set MEMOFLOW_API_URL, API_BASE_URL, VITE_API_URL, PROXY_TARGET_URL, or API_DOMAIN.`；随后清理，`EXIT 0 null`。所以空窗口列表不是截图 API 的根因。显式设置 MEMOFLOW_API_URL=http://127.0.0.1:20210 后，主进程记录 Creating Profile Access window / Profile Access window shown，BrowserWindow 列表存在 visible:true 的 profile-access 窗口。对照日志：[缺少地址](./r8-logs/1165-r8-control.log)、[显式地址](./r8-logs/1165-r8-probe.log)。这确认当前环境的可复现原因，历史 R6/R7 未捕获主进程日志，不能追溯证明每次失败均为同一原因。

线程 shell 的 DISPLAY、WAYLAND_DISPLAY 未设置，XDG_RUNTIME_DIR=/run/user/1000、DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus。脚本与 R2–R7 一样显式 DISPLAY=:0；本轮主进程读回相同 runtime/bus、DISPLAY=:0，WAYLAND_DISPLAY 未设置。/tmp/.X11-unix/X0 存在，窗口可建，未发现窗口建到另一个显示会话的证据。桌面合成器在 WSLg 系统侧，未取得它的完整进程环境，不能宣称桌面四项变量全部一致。

启动前进程列表无 Electron；隔离 /tmp/memoflow-1165* 未发现 Singleton*。claimWindowsInstance 仅在 win32 且 packaged 时申请锁，本轮 Linux development 不走该分支，因此排除本轮单实例转发退出。没有删除任何用户目录或锁。

与 R2–R5 对比：DISPLAY=:0、main.cjs、--no-sandbox、原隔离 profile 路径保持一致；R7 新增 XDG_CONFIG_HOME 不能补齐 API 配置。旧脚本没有显式 API 地址，依赖父进程环境；历史未保存环境快照，不能确定丢失时点。WSLg socket 时间为本日 08:52，uptime 约六小时，支持环境曾重启，但不能据此证明 R5/R6 的具体分界。

### 恢复与三项结果

以显式 API 地址、独立 /tmp/memoflow-1165-r8-service profile 启动 desktop:serve（共享非阻塞 heavy lock、NX_TUI=false、stream 输出）；回放仍使用隔离测试 profile。恢复后的新阻塞是 renderer：服务记录 `Bootstrap import attempt 5/5 failed TypeError: Failed to fetch dynamically imported module: http://localhost:20220/src/renderer/bootstrap/auth.ts`。首次探针在服务启动前另记录 ERR_CONNECTION_REFUSED；服务恢复后不能将此旧错误当作当前原因。

| 补验项目                | 结果 | 本轮证据                                                                                                                                    |
| ----------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| completed 展开显示 pwd  | 未验 | 已取得窗口，Profile Access body 为空，未进入会话；[入口截图](./r8-profile-access.png)、[运行日志](./r8-logs/1165-r8-completed.log)          |
| UI 选模型发送与逐帧流式 | 未验 | 同一入口阻塞，未选模型、未发送，无流式事件；[最终入口](./r8-workspace-retry-undefined.png)                                                  |
| interrupted 展开        | 未验 | 独立 interrupted 脚本启动到相同入口，未打开会话；[入口截图](./r8-interrupted-profile-access.png)、[日志](./r8-logs/1165-r8-interrupted.log) |

[开发服务原始日志](./r8-logs/1165-r8-serve.log)。

本轮修复了可重复的空窗口启动配置问题，但未恢复可操作工作区；三项均不记通过。没有用 IPC 接受返回代替 UI 流式证据，也没有复用旧图声称新修复已通过。

后置检查：docs-check、governance-check 均退出 0；格式终检 1 checked、0 different。PR CI 仍为交付门禁。

## R9：显式 API 地址恢复后的三项补验

基线 origin/main 29f9b8a65cb4c1d53b0ac38d13992437459c887a；分支 docs/1165-a12-r9-evidence。沿用 R8 desktop:serve、MEMOFLOW_API_URL=http://127.0.0.1:20210、独立 /tmp 服务 profile 与隔离测试 profile；未改产品代码或新增测试。共享预览连接拒绝，沿用 Electron 采集。

前两轮均捕获原文 `Bootstrap import attempt 5/5 failed TypeError: Failed to fetch dynamically imported module: http://localhost:20220/src/renderer/bootstrap/auth.ts`；最终账号列表出现，但脚本此前检查控件时 body 为空，未进入工作区。第一轮失败后等待 06:58:50Z–07:01:07Z（137 秒），第二轮后等待 07:06:30Z–07:08:49Z（139 秒）。第三轮等待账号控件再操作，completed 与 interrupted 均进入工作区。抖动轮数为 2；没有把内部 5 次导入重试当作验收通过。

| 项目                       | 结果 | 证据                                                                                                                                                         |
| -------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| completed 展开工具标签 pwd | 通过 | [活动组](./r9-tools-expanded.png)、[详情](./r9-interrupted-details.png)；文件名沿用旧脚本，但内容是 completed，日志 TOOLS/DETAILS 明确显示“已调用 pwd”与 pwd |
| UI 选模型发送与逐帧流式    | 未验 | 第三轮选择 Fixture、填写正文后，ai-chat-send-message 仍 disabled，点击 3000ms 超时；未发出有效 UI 请求，无逐帧与结算证据，不能认定产品流式缺陷               |
| interrupted 展开           | 通过 | [展开详情](./r9-interrupted-final.png)、[活动组](./r9-interrupted-tools-expanded.png)；由 interrupted 夹具建立历史并重选展开                                 |

原始日志：[第一轮](./r9-logs/1165-r9-round1.log)、[第二轮](./r9-logs/1165-r9-round2.log)、[第三轮 completed 与 UI 按钮诊断](./r9-logs/1165-r9-round3.log)、[第三轮 interrupted](./r9-logs/1165-r9-round3-interrupted.log)、[等待时间](./r9-logs/1165-r9-waits.log)、[开发服务](./r9-logs/1165-r9-serve.log)。入口失败证据：[第一轮最终入口](./r9-workspace-retry-1.png)、[第二轮最终入口](./r9-interrupted-workspace-retry-2.png)。第三轮没有再出现 bootstrap 失败，不新增恢复轮。UI 流式缺口仍需后续确认发送条件后补验；历史夹具通过 IPC 启动不能替代 UI 发送。

## R10：发送禁用原因与 UI 发送补验

基线 origin/main 025fa247c9097c0ce5af1d0871c8ac471703895b；分支 docs/1165-a12-r10-evidence。仅调整临时采集脚本并保存证据，未改产品或新增测试。

### 禁用原因定性

AIFooterComposerPrimaryActions 在 loading 时显示停止按钮，否则发送按钮 disabled=!canSubmit。AIFooterComposer 的 canSubmit 要求 !loading、canSend，以及 trim 后正文非空或存在附件。useAIChatView 的 canSendMessage 还要求聊天、附件接收、目标代理加载/恢复/交接均未阻塞；local_agent 分支使用 useLocalAssistantChoices.canSend：当前 connectionId 必须在 renderer connections 快照中且 enabled，所选 modelId 必须在 ready 且可见的 models 列表中。没有针对 fixture 的禁发判断；会话切换约束另行控制模型选择。

R9 在进入工作区之后通过 IPC save_connection 新增连接，随后直接创建并选择该连接会话；没有刷新 renderer connections。useLocalAssistantChoices.refresh 才更新该列表，probe/catalog 事件只更新模型状态。因此新连接缺失于 renderer 配置快照，连接存在性条件不满足。R9 PROBE 已返回 ready/model，界面显示 Fixture，不能把显示名称等同于完整可发送条件。R9 脚本 fill 已完成，但没有保存正文 prop，历史正文状态无法独立追溯；发送按钮存在而非停止按钮，排除当时 composer loading。没有证据支持夹具会话禁止发送或模型列表尚未加载的判断。

本轮在 IPC 创建后 reload 工作区，使配置重新加载，再沿用选模型和 fill 操作；诊断记录 modelValue='R4 UI streaming fixture'、loading=false、canSend=true、canSubmit=true，UI 点击成功。这一受控修正支持测试绕过配置刷新是 R9 阻塞原因。无需修改产品代码。

### 补验结果与限制

共享预览连接 ERR_CONNECTION_REFUSED，沿用 Electron，显式 MEMOFLOW_API_URL=http://127.0.0.1:20210、DISPLAY=:0，独立 /tmp/memoflow-1165-r10-service 服务 profile，隔离 /tmp/memoflow-1165-p4-playwright 测试 profile。首次服务缺 DISPLAY 退出，补齐后进入工作区；不是 bootstrap 抖动重试。

UI 选择 Fixture、填写正文、点击发送通过。[发送前状态截图](./r10-disabled.png)（文件名沿用诊断用途，此时按钮已启用）、[发送后截图](./r10-ui-send.png)。[完整操作与 props 日志](./r10-logs/ui.log)、[采集脚本](./r10-logs/driver.cjs)。

流式逐帧与结算仍未完整验收：监听 ai:runtime:workspace:event 返回 UIEVENTS=[]，夹具同步输出全部帧，脚本只在发送五秒后截图，未采集到中间帧，也无法以该截图独立证明结算事件。不得将 UI 点击成功或原有历史详情当作流式通过。本轮解决发送阻塞，流式事件采集通道和逐帧采样仍需修正；不认定产品流式缺陷。

## R11：修正采集通道与 UI 流式补验

基线 origin/main a9e45749e7019287852bff4cf144e3d1a1357781，分支 docs/1165-a12-r11-evidence。仅改报告与证据。

### R10 空列表定性

1. R10 driver 先直接 IPC assistant:start replay，等待五秒并重开历史，随后才注册 workspace 监听；但注册在模型选择、填写正文和 UI 点击之前。因此初次 replay 已错过，UI 发送的空列表不能归因于注册晚于点击。
2. 通道选错。packages/ai/src/electron/handlers/assistant-runtime.ts 的消息分支发送 ai:runtime:assistant:event（约 269 行），载荷为 {streamId,event}；workspace 分支（约 110 行）用于工作区更新，需要 workspace:start 并逐条 ack，不能作为 assistant 消息增量来源。apps/desktop/src/preload/preload.ts 的 on 会去掉 Electron event 参数，因此回调直接接收载荷，使用 on 本身正确。R10 没有证明工作区订阅状态，不能据空列表断言产品未发事件。
3. /tmp/1165-r2-fixture 的 turn/start 在同步 for 循环中写出全部帧，没有延时；存在协议中间帧，但不足以保证 UI 在独立绘制周期呈现。R11 [夹具](./r11-logs/fixture.cjs) 保留相同帧，每帧前等待 650ms；这是测试侧受控分段，不代表真实模型时延。

### 补验方法与结果：通过

[驱动](./r11-logs/driver.cjs) 在 UI 发送前注册 assistant 事件监听，记录 UTC 时间和完整载荷；点击后每 350ms 读取 DOM，共 14 次（截图开销使实际间隔略大），同时保存三张中间截图。连接通过 IPC 创建后重载工作区，再选择 Fixture、填写正文并点击发送。初始 IPC replay 仅作历史准备，不计入本次 UI 流式事件。

使用 MEMOFLOW_API_URL=http://127.0.0.1:20210、DISPLAY=:0，独立 /tmp/memoflow-1165-r11-service 服务 profile，隔离 /tmp/memoflow-1165-p4-playwright 测试 profile。共享预览无 Electron preload，转用 Electron。首轮原 Vite 服务退出导致 bootstrap 获取失败；第二轮进入账号后工作区未在固定五秒内就绪；两次均等待至少两分钟再试，第三轮改为等待 app-shell 后完成。见 [首轮日志](./r11-logs/round1.log)、[第二轮日志](./r11-logs/round2.log)、[服务日志](./r11-logs/service.log)。

本次 streamId=1b247f0f-b9b5-4359-9141-0895582d5435，runId=34cb58ac-f7a5-4e2d-bc6f-723f4c9cd5df。完整 [UI 操作与 DOM 时间采样](./r11-logs/ui.log)、[事件载荷](./r11-logs/events.json)。

- 07:40:09.706Z 收到 assistant.run.started，sequence=1。
- 07:40:11.073Z 收到 reasoning.delta “Summary ”，sequence=2；07:40:11.217Z DOM 显示 Summary。
- 07:40:11.720Z 收到 reasoning.delta “one”，sequence=3；07:40:11.935Z DOM 显示 Summary one，[中间截图](./r11-frame-5.png)。
- 07:40:12.374Z 收到 reasoning.delta “Summary two”，sequence=4；07:40:12.722Z DOM 显示 Summary two。另见 [早期状态](./r11-frame-2.png)、[工具阶段](./r11-frame-9.png)。
- 07:40:14.980Z 收到 assistant.run.completed，sequence=10，结算 items 含 Final summary one、Summary two、command 和 Completion without deltas；[发送结算截图](./r11-ui-send.png)。最后一次 DOM 采样在结算事件前 3ms，结算以事件载荷为依据，不以单张截图替代。

结论限定为受控 reasoning fixture 的 Desktop UI 发送、增量呈现与运行结算通过；未据此推断真实外部模型。没有发现需修改产品代码的流式缺陷。
