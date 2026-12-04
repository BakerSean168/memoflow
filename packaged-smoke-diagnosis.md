# Packaged smoke diagnosis

基线：diag/packaged-smoke，9393e3fa15a16b45c4f8c29cb5e044287ab3aa3a。

## 结论与精确步骤

新建 Profile 激活时，apps/desktop/src/main/main.ts:733–736 经 runtime/compose-ai.ts:105 调用 MarkdownContextService，将索引放在尚不存在的 storage/context/context-index.db。packages/ai/src/server/context/infrastructure/markdown-context-service.ts:39 同步 createClient 先打开 SQLite，而创建 context 目录发生在 :43，构造函数已先抛错。Profile 激活在 registerBusinessModules/composeAI 中止，尚未执行 bootstrapper.init（profile/desktop-profile-runtime-manager.ts:490–491），因此不能创建 app-shell 工作区窗口。这是可确定复现的启动阻断；尚未取得本机完整打包冒烟的同栈证据，不声称已完成四平台复现。

## 致因提交

直接将缺陷接入每个桌面 Profile 的提交：a10aab8ad79dbe70fe378e85e823328960bb294f，feat(plugins): join plugin and context tools to the single MCP bridge（坏范围内）。该提交同时添加 main.ts 的 contextRoot 与 compose-ai.ts 的嵌套索引 URL。服务的先打开后 mkdir 顺序来自 2985c6bd3（Markdown context 初始实现）；原服务测试使用已存在的临时目录存 index.db，未覆盖桌面布局。后续 46999ad24 只补模块销毁时关闭上下文句柄。无需恢复 Mastra 行为。

## 日志锚点之后的顺序审查

app-lifecycle.ts:95 后依次是 setDesktopFeaturesRuntime（字段赋值）、setStartupHidden（字段赋值）、focusActiveWindow（Electron show/focus）、registerSystemIpcHandlers（同步注册），随后 Desktop Update E2E harness 仅在专用环境变量开启时运行。坏范围未修改这段生命周期或 window-manager，未发现等待退场 Mastra 初始化、外部 CLI 或端口的新增 await。Profile 打开之后另有 MCP bridge.start 的异步监听，但本缺陷在 composeAI 构造上下文时更早触发。

任务给出的 CI stdout 最后是：

```text
[Lifecycle] Desktop Profile access initialized
[Desktop Features] Initializing via CapabilityRegistry...
[Desktop Features] Capability registry initialized
[Lifecycle] Notification capability initialized
electronApplication.waitForEvent: Timeout 60000ms exceeded while waiting for event "window"
```

超时定位在 e2e/support/profile-access.ts:7：注册 UI 提交之后等待可见 app-shell 的新窗口。因此须沿 Profile 激活检查；上述 stdout 不足以证明后续某个同步生命周期调用挂起。

## 本地证据与验证边界

在隔离 mkdtemp 目录下，用项目实际 @libsql/client 对不存在的 context/context-index.db 执行 createClient（与桌面 pathToFileURL 相同）：

```text
Error: ConnectionFailed("Unable to open connection to local database /tmp/memoflow-context-diag-9gD0ys/context/context-index.db: 14")
```

开发态尝试：DISPLAY=:0，MEMOFLOW_DESKTOP_STORAGE_TEST_ROOT=/tmp/memoflow-diag-dev，desktop:serve；main 构建在旧 packages/ai/dist/index.js 缺少 MarkdownContextService 导出处失败，未启动 Electron，未达到 CI 故障步骤。未执行完整本地打包冒烟。pnpm nx 入口意外触发隐式依赖同步（未显式调用 pnpm install），已终止并改用本地 Nx JS；无受版本控制文件变更。

## 精确修复方案

在 MarkdownContextService 构造函数中先递归创建 root，再打开索引 client；保留 initialize 的路径校验及 ready 门禁，不改变同步构造与 close 的契约。修改既有上下文服务测试，使 index.db 位于首次创建的嵌套 context 根中，验证真实 libsql 建库、写入、搜索及重开恢复。先提交此诊断，再提交实现和测试；回填实际测试结果。

## 实施与回归结果

诊断先行提交：f83042938（已推送 diag/packaged-smoke）。后续修复提交主题为 `fix(ai): create Profile context root before opening SQLite index`，仅调整构造顺序及既有回归测试。

实际实现：构造函数在 createClient 前执行 mkdirSync(root, { recursive: true })，删除 initialize 中过晚的 mkdir。保持原来的同步 client 创建、路径校验与关闭契约。

将既有 `persists both layers across restart and counts every block beyond the search bound` 用例的索引改为 pathToFileURL(join(files, 'context-index.db'))，完全复用其真实数据库写入、搜索、重开恢复与统计断言。

修复前输出：

```text
markdown-context-service.spec.ts (5 tests | 1 failed)
Error: ConnectionFailed("Unable to open connection to local database /tmp/context-layers-0ivgdX/files/context-index.db: 14")
new MarkdownContextService .../markdown-context-service.ts:39:15
```

修复后输出：

```text
Test Files  1 passed (1)
Tests  5 passed (5)
```

命令：`node node_modules/vitest/vitest.mjs run --config packages/ai/vitest.config.ts packages/ai/src/server/context/infrastructure/markdown-context-service.spec.ts --maxWorkers=1`，通过共享非阻塞 heavy lock 串行执行。没有新增或删除测试文件；逐项查询 architecture-review-registry.json，所改 spec 无登记项，因此没有需要更新的 sourceSha256，不修改无关登记行。未运行 pnpm check:changed；完整打包和四平台复测交由 PR CI，尚不能断言 Nightly 已恢复。
