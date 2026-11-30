---
tags:
  - architecture
  - ai
  - port-map
  - t3code
description: MemoFlow 通用 Agent Chat 与 T3 Code 的行为对齐基线、缺陷复现与 native/runtime/contract/persistence 映射
created: 2026-11-30T00:00:00+08:00
updated: 2026-11-30T00:00:00+08:00
---

# AI Chat × T3 Code 行为映射（基线冻结）

> 本页是 #1129 母单与 #1150 验收补缺单的**基线证据**，不是实施计划。它固定审查 SHA、记录四个用户可见问题的复现机制、给出全层映射状态，并说明旧历史与其他 provider 的降级口径。实施批次与验收清单仍由 GitHub Issue 持有。
>
> 状态口径只有五种：**已等价**（有代码/测试证据，行为一致）、**已确认缺陷**（源码可复现，不依赖运行）、**待实测**（静态不可判定，须真实事件或截图）、**业务差异**（有意保留的 MemoFlow 业务）、**已裁定排除**（用户明确不做）。本单不把未实测项预判为失败。

## 固定审查基准

| 对象             | 固定值                                                                                                                   | 说明                                                                                                |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| MemoFlow         | `2949a9a71`（main）                                                                                                      | 本页所有 `packages/…` 行号以此为准                                                                  |
| T3 Code 参照     | `0b42e2e2febf51627d6c150be686c02d26ef2739`（WSL `~/projects/t3code`）                                                    | 只读参照，未 pull、未切分支                                                                         |
| 原生事件形状来源 | `apps/server/src/orchestration-v2/testkit/fixtures/`（注意：**不是** issue 正文写的 `apps/server/src/testkit/fixtures`） | `multi_turn`、`web_search`、`turn_interrupt`、`provider_thread_resume` 的 `codex_transcript.ndjson` |
| 脱敏 fixture     | `packages/ai/src/server/local-agent/__fixtures__/codex-native-research-run.ndjson`                                       | 确定性构造，非真实调用录制                                                                          |

审查方式：WSL 静态源码审查 + `jq` 逐帧比对 T3 fixture + fixture 自校验（逐行 JSON 解析、delta 拼接与 completed 文本一致性）。本次**未运行**真实 Codex 调用，**未获取**用户截图中的原始 transcript，**未测量**运行中 computed style。凡依赖这三者的结论都标为待实测。

## 一、四问题复现（机制与代码证据）

### F1 — Worked for 耗时被推到最右

| 层         | 证据                                                               | 结论                                                                                                                         |
| ---------- | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| 折叠行结构 | `packages/ai-ui/src/components/AIActivityTimeline.vue:9-32`        | 标题 `Button` 只含 `foldLabel(row)`（L21）与 chevron；耗时是**兄弟节点** `span`（L25-31），带 `ms-auto`（L27）→ 被推到行尾   |
| 标签语义   | 同文件 `:403-419`                                                  | `foldLabel()` 只返回 `Worked for` / `你停止了本次回复`，不含时长；时长只在 `foldAriaLabel()`（L422-426）里拼接，仅对读屏可见 |
| T3 对照    | `apps/web/src/components/chat/MessagesTimeline.logic.ts:1245-1261` | T3 先把 elapsed 算成 `duration`，再生成**完整句子** `Worked for {duration}`；耗时与标题是同一段文本、同一个可点击单元        |
| T3 计时器  | `apps/web/src/components/chat/AgentElapsed.tsx:52-70`              | 仅用于 subagent 的独立 `tabular-nums` 计时；turn 折叠标题不走该组件                                                          |

复现结论：耗时数据存在且正确（`row.elapsedMs`），**错在折叠行的排版与标签生成**——`ms-auto` 把时长从标题语流中剥离。不是计时错误，也不是数据缺失。

### F2/F3/F4 — 过程文字混入正文、折叠只有工具调用

沿 `codex-driver → local-agent-runtime → useAssistantStream` 逐层定位身份丢失：

| 层           | 证据                                                                  | 丢失内容                                                                                                                                   |
| ------------ | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| 契约         | `packages/ai/src/server/local-agent/codex-driver.ts:50-60`            | `NativeAgentEvent` 只有 `{ type: 'delta'; content }`，**没有 itemId、turnItem 序号、phase、kind**                                          |
| Codex 适配   | `codex-driver.ts:434-437`                                             | `item/agentMessage/delta` 只取 `delta` 字符串后 emit；`itemId` 被丢弃                                                                      |
| Codex 适配   | `codex-driver.ts:438-462`                                             | `item/started`/`item/completed` 的 zod 只声明 `id/type/status/tool`（L441-448），`phase`、`text`、`summary`、`content` 不解析              |
| Codex 适配   | `codex-driver.ts:450`                                                 | `agentMessage`、`userMessage`、`reasoning` 直接 `return`——三种最需要身份的 item 生命周期被跳过                                             |
| Runtime 聚合 | `local-agent-runtime.ts:1339-1366`                                    | 每 run 只创建一个 `assistant` 消息（`content: ''`），run 内所有 item 都投影到同一条                                                        |
| Runtime 聚合 | `local-agent-runtime.ts:1494` + `:1531`                               | 所有 `delta` 一律 `assistant.content += event.content`；工具另存 `nativeActivities`（L1539-1566），文本与工具的原始交错顺序随即丢失        |
| 客户端缓冲   | `packages/ai-ui/src/composables/useAssistantStream.ts:740`            | 每次发送只生成一个 `assistant-draft-${Date.now()}`                                                                                         |
| 客户端缓冲   | `useAssistantStream.ts:348-357`、`:331-343`                           | 所有 `assistant.message.delta` 进入同一个 `pendingStreamDelta`，flush 时追加到同一个 `target.content`                                      |
| 客户端收尾   | `useAssistantStream.ts:593-601`                                       | `run.completed` 用 `event.data.content` 整体替换 `target.content`，没有按 item 对账或去重                                                  |
| 投影         | `packages/ai-ui/src/composables/agentActivity.ts:565`、`:575`、`:586` | reasoning、内置工具、native 工具全部以 `createdAt: item.createdAt` 入列——同一 item 内所有工具共享一个时间戳，无法恢复真实顺序              |
| 折叠输入     | `packages/ai-ui/src/composables/agentActivity.spec.ts:415-466`        | 折叠算法只消费**已被人为拆成多条 assistant 条目**的 commentary+reply；真实 native 管线不会产生这些条目，测试覆盖的是构造数据而非端到端输入 |

复现结论：**itemId 与 phase 在 codex-driver 的 `NativeAgentEvent` 契约处就已经丢失**（L50-60），runtime 只是把无身份的字符串拼进一条消息，客户端再把字符串塞进单一草稿。因此：

- 过程文字与最终正文必然是同一段 `content` → F2/F3 的"混入正文"。
- 折叠区只能看到 `nativeActivities`，因为那是唯一还带 id 的结构 → F4 "折叠只有工具调用"。
- item 顺序、reasoning summary、partial/final 多个答案在链路上没有任何字段可承载。

这也解释了为什么 `agentActivity.spec.ts` 能通过而用户仍看到问题：缺陷在上游采集层，不在折叠算法层。

### F5 — 公告链接失色

三层逐一核对，**不允许只凭 CSS 下结论**：

| 层              | 证据                                                                      | 判定                                                                                                                                                                                                                                                |
| --------------- | ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ① 原始 Markdown | 本次未取得用户截图对应的原始消息文本                                      | **待实测**：公告链接是否以 `[text](https://…)` 形式存在。若是纯文本或裸域名，问题在内容层而非渲染层                                                                                                                                                 |
| ② 渲染器        | `packages/ai-ui/src/markdown/chat-markdown.ts:71-84`、`:247-265`          | `https?` 在 `SAFE_SCHEMES`（L69）内，`isAllowedChatHref` 放行；`link_open` 只对**非白名单** href 改写为 `#` 并加 `unsafe-link`（L259-262），对合法外链只加 `target/rel`。因此合法 `https` Markdown 链接**必然生成真实 `<a href>`**，渲染层不吞 href |
| ③ Anchor 令牌   | `packages/ai-ui/src/components/AIMessageContent.vue:344-349`              | 链接颜色写死为 `hsl(var(--primary))`                                                                                                                                                                                                                |
| ③ 令牌值        | `packages/ui-core/src/styles/theme.css:147`（`:root`）、`:244`（`.dark`） | 默认 `--primary: 37 91% 40%`（浅色）/ `37 91% 55%`（深色）——**品牌金色**，不是链接蓝。`--info: 212 84% 46%` 存在，但 `--info-foreground: 0 0% 98%` 是"信息色底上的白字"（theme.css:156-157），**不能直接拿来当链接前景色**                          |
| T3 对照         | `apps/web/src/index.css:2109-2111`                                        | T3 对非文件链接使用 `color: var(--info-foreground)`，其主题中 `info-foreground` 就是蓝字令牌；hover/focus 另有圆点下划线（同文件 2113-2129）                                                                                                        |

复现结论：**在"① 为合法 Markdown 外链"这一前提下，失色确定发生在第③层——anchor 色绑定品牌金 `--primary`，而非独立 link/info 前景令牌**。渲染器不负责上色，也不改写合法 href，所以修 CSS 变量或新增专用令牌即可，不必更换 Markdown 库。

另有两个并列分支，须实测排除，不写进结论：

1. 若公告链接在原文中是裸域名/纯文本，`markdown-it` 的 `linkify: true`（`chat-markdown.ts:189-194`）可能仍生成 anchor，但若链接被写成 `memoflow://` 等非白名单 scheme，则走 L259-262 → `href="#"` 且 `unsafe-link` 类**没有任何样式定义**（全仓仅 `chat-markdown.ts:261` 与 `app-vue/src/shared/utils/safe-markdown.ts:456` 两处赋值，无 CSS 消费）→ 表现就是"看似失色且点不动"。
2. `--primary` 会被用户所选 accent 覆盖（`theme.css:318-472`）；ocean-blue/linear-indigo 下链接偏蓝，默认金/rose/violet 下偏差明显。这就是"同一功能在不同主题下观感不一致"的来源。

### F6 — 用户气泡出现整段 Goal Planning 指令

| 步骤                         | 证据                                    | 说明                                                                                                                                 |
| ---------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| 指令常量                     | `local-agent-runtime.ts:208-213`        | `MEMOFLOW_NATIVE_TOOL_ROUTING_INSTRUCTIONS` = `GOAL_PLANNING_GUIDANCE` + `MEMOFLOW_WORKFLOW_INSTRUCTIONS` + 业务工具策略，单段长文本 |
| 拼接点                       | `local-agent-runtime.ts:1482`           | `const toolRouting = run.grant ? '\n\n' + MEMOFLOW_NATIVE_TOOL_ROUTING_INSTRUCTIONS : ''`——只要本轮拿到 MCP grant 就无条件附加       |
| 拼进 content                 | `local-agent-runtime.ts:1494`           | 最终 `content` 由「用户选中知识 JSON + `input.content` + `toolRouting` + 引用格式说明 + 选中实体 JSON」拼成**一个字符串**            |
| 当作 user text 传给 provider | `codex-driver.ts:370-374`               | `turn/start` 的 `input: [{ type: 'text', text: input.content }]`——拼接后的整段就是 user 文本                                         |
| 既有测试锁定                 | `local-agent-runtime.spec.ts:1593-1595` | `expect(providerContents[0]).toContain(MEMOFLOW_NATIVE_TOOL_ROUTING_INSTRUCTIONS)`，同时断言存储的 user 消息仍是 `'Hello'`           |

复现结论：拼接点在 runtime L1482/L1494，透传点在 codex-driver L370-374。**持久化的 user 消息是原文，但送进 provider 的 user 文本已被污染**，所以原生客户端（Codex app）会把业务指令显示在用户气泡里。修法在 P4：用户文本、应用指导、不可信引用三者分离传递；本单不改。

## 二、全层映射表

状态为 `已确认缺陷` 的行指出**共因**，不代表每个子行为都已逐条验证；状态为 `待实测` 的行给出验收所需证据类型。T3 路径除注明外均在 `apps/web/src/components/chat/`。

| 对齐域                      | 状态       | T3 参照                                                                                                                                                                                                                                                | MemoFlow 目标                                                                                                                                                                                                               | 行为 / 差异                                                                                                                                                                                                              | 验收证据                                                                                                                  |
| --------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| Native lifecycle            | 已确认缺陷 | `server/orchestration-v2/Adapters/CodexAdapterV2.ts:5268-5307`（turnId/itemId coalesce、独立 reasoning summary）、`:5858-5871`、`:6282-6329`（phase 与完成对账去重）、`:4143-4205`（稳定 item ID/ordinal）；`ClaudeAdapterV2.ts`；`testkit/fixtures/*` | `packages/ai/src/server/local-agent/{codex,claude,pi,acp}-driver.ts`、`local-agent-runtime.ts`                                                                                                                              | 四家 driver 都只 emit 无身份 `delta`；Codex 显式丢弃 `agentMessage/reasoning` 生命周期（codex-driver.ts:450），`phase`/`summary` 不解析；Claude 的 `thinking` 块、Pi 的 reasoning、ACP 的 `agent_thought_chunk` 均被忽略 | `codex-driver.spec.ts` 增加真实帧顺序失败用例；fixture 经 adapter→runtime 断言 item 序号/phase；live provider 抽样        |
| 投影 / 协议                 | 已确认缺陷 | `MessagesTimeline.logic.ts`、`TimelineV2EventRow.tsx`                                                                                                                                                                                                  | `packages/ai-contracts/src/api/assistant-runtime.dto.ts:484`、`assistant-events.dto.ts`、`packages/ai-client/src/runtime-assistant.ts`、`useAssistantStream.ts`、`useConversationProjection.ts:303-350`、`agentActivity.ts` | `AssistantRuntimeMessageView` 只有 `content: string` + `nativeActivities`，无 item/ordinal/phase；客户端单草稿缓冲（useAssistantStream.ts:740/348/593）；历史投影逐字段 safeParse，但不存在可承载多答案的字段            | 同一 fixture 走 HTTP/IPC → store → projection 的垂直断言；刷新后行序不变                                                  |
| Working / WorkLog           | 已确认缺陷 | `MessagesTimeline.logic.ts:1245-1261`、`AgentElapsed.tsx`、`TimelineWorkGroupRows.tsx/.logic.ts`、`WorkLog.tsx`、`TimelineWorkEntryRow.tsx/.logic.ts`                                                                                                  | `AIActivityTimeline.vue:9-32`、`AITickText.vue`、`AIWorkEntryRow.vue`、`agentActivity.ts:565-600`                                                                                                                           | 折叠标题与耗时分离且 `ms-auto`（F1）；工具全部共享 `item.createdAt`，无真实先后；工具按名称正则分类，而 native item 只暴露 `id/type/status/tool`（codex-driver.ts:441-457）；搜索分组依赖 label 猜测                     | 截图 + computed style + 折叠/展开 DOM 顺序；多工具 fixture 的时间序断言                                                   |
| 消息与元数据                | 待实测     | `MessagesTimeline.tsx`、`TimelineAssistantRows.tsx`、`TimelineUserMessageRow.tsx/.logic.ts`、`MessageCopyButton.tsx`、`TimelineRowParts.tsx`                                                                                                           | `AIMessagePanel.vue`、`AIUserMessageContent.vue`、`AIUserMessageActions.vue`、`useUserMessageFold.ts`、`promptLink.ts`                                                                                                      | 长消息折叠、hover/focus 时间戳、copy 与 copy-prompt-link 的入口形状未逐项比对；复制最终消息是否只含 final 取决于 F3 修复                                                                                                 | 手工交互记录 + 复制出的文本内容；中断态保留已产内容的截图                                                                 |
| Markdown 基础               | 待实测     | `../ChatMarkdown.tsx`、`markdownRenderer.ts`、`markdownHast.logic.ts`、`markdownStreamBlocks.ts`、`../../index.css`                                                                                                                                    | `AIMessageContent.vue`、`packages/ai-ui/src/markdown/chat-markdown.ts:189-198`、`chat-markdown-blocks.ts`                                                                                                                   | `markdown-it` 启用 `html:false, linkify, typographer, breaks`；表格/删除线为内建，**task-list、footnote、math 无插件**；CJK 断行、窄屏、流式分块未测量                                                                   | fixture 中英文表格 + 链接样本的渲染截图；逐元素 computed style；task-list/footnote/math 样本确认后再定缺口                |
| Markdown 原语               | 已确认缺陷 | `MarkdownExternalLink.tsx`、`MarkdownTable.tsx`、`MarkdownCodeBlock.tsx/.logic.ts`、`MarkdownDetails.tsx`、`MarkdownMermaidCodeBlock.tsx`、`ChatMarkdownMedia.tsx`                                                                                     | `AIMessageContent.vue:344-349`、`chat-markdown-clipboard.ts`、`chat-mermaid.ts`、`ChatImageGallery.vue`                                                                                                                     | 表格滚动/复制、代码复制/高亮、details、mermaid 已有对应实现（**已等价**）；缺口集中在链接：无外链专属语义、无 favicon、无色令牌（F5）；`unsafe-link` 无样式                                                              | 浅/深主题链接色值对比；长链接断行与点击目标；表格横向滚动截图                                                             |
| Composer                    | 待实测     | `ChatComposer.tsx`、`ComposerSurface.tsx`、`ComposerFooterControls.tsx`、`ComposerPrimaryActions.tsx`、`ComposerAttachmentStrip.tsx`、`ComposerCommandMenu.tsx`、`../ComposerPromptEditorTiptap.tsx`                                                   | `AIFooterComposer*.vue`、`AIComposerControls.vue`、`composer-editor.ts`、`components/composer/*`、`useAIComposerContext.ts`                                                                                                 | 输入/粘贴/撤销、IME、Enter/Shift+Enter、附件增删、发送/停止未逐项对照；`@` 引用是 MemoFlow 业务扩展（Goal/Task/Knowledge 选中实体），**业务差异**，需保留但验证不污染用户原文                                            | 键盘与 IME 手工记录；@ 菜单键盘导航；附件移除后的 provider 输入快照                                                       |
| Model selector              | 待实测     | `ProviderModelPicker.tsx/.logic.ts`、`ModelPickerContent.tsx`、`ModelPickerSidebar.tsx`、`TraitsPicker.tsx`、`ComposerModelEffort.tsx`                                                                                                                 | `AIComposerControls.vue`、`AIModelTraitsPanel.vue`、`useAIModelCatalog.ts`、`useAIModelSelection.ts`、`useComposerModelSelection.ts`                                                                                        | #1131 已实现部分不重做；provider/model/effort 的真实选择、focus、不可用态未实测                                                                                                                                          | 原生目录与 UI 选项一致性；切换后 `turn/start` 参数快照                                                                    |
| Ask User / 审批             | 业务差异   | `ComposerPendingUserInputPanel.tsx`、`ComposerPendingApprovalActions.tsx`、`TimelinePendingApprovalRow.tsx`                                                                                                                                            | `AIComposerPendingUserInput.vue`、`AINativeUserInput.vue`、`AILocalRequestCard.vue`、`AIActivityTimeline.vue:167-215`、`useAssistantStream.ts`                                                                              | MemoFlow 坚持业务 permission 独立卡（ADR-123），不与原生 tool approval 混排；多问、自由文本、取消/过期、刷新恢复未实测                                                                                                   | 刷新恢复截图；过期/取消路径事件断言；业务卡不被折叠吞掉                                                                   |
| Scroll / find / interaction | 待实测     | `ThreadTimeline.tsx`、`ThreadFindBar.tsx`、`ThreadFindProvider.tsx`、`TimelineOverlays.tsx`、`ChatCanvas.tsx`                                                                                                                                          | `AIMessagePanel.vue`、`useTimelineScrollAnchoring.ts`、`threadFind.ts`、`AIChatView.vue`                                                                                                                                    | 新消息跟随、向上阅读不跳、回底、查找定位折叠项、composer inset 未实测；虚拟化**已裁定排除**                                                                                                                              | 滚动行为录屏；查找命中折叠项截图                                                                                          |
| Sidebar                     | 待实测     | `apps/web/src/components/Sidebar.tsx`、`components/sidebar/*`（实施时逐文件定位）                                                                                                                                                                      | `AIConversationSidebar.vue`、`AIConversationSidebarRow.vue`、`sidebarListMotion.ts`、`useConversationAttention.ts`                                                                                                          | 新建/切换/归档、未读与运行态、hover、动画、键盘、多会话隔离未实测                                                                                                                                                        | 多会话并发流不串台断言；未读点截图                                                                                        |
| Context / Skills            | 已确认缺陷 | `server/provider/CodexDeveloperInstructions.ts`、`CodexAdapterV2.ts:969-1027`                                                                                                                                                                          | `local-agent-runtime.ts:208-213`、`:1482`、`:1494`、`codex-driver.ts:370-374`、`packages/agent-gateway/src/workflow-guides.ts`、`server/register-workflow-guides.ts`、`local-tool-bridge.ts`                                | 用户文本与业务指令拼成同一字符串当 user 输入（F6）；`goal_panel_*` 全量指令无条件注入；无 additionalContext/application/untrusted 分层                                                                                   | provider 输入 = 用户原文（纯文本）的断言；普通新闻请求不加载 goal skill；目标创建仍能 discover/read/submit 并返回 receipt |
| 持久化                      | 已确认缺陷 | `server/persistence/testkit`、adapter 的 item 持久化与 turn summary 对账                                                                                                                                                                               | `packages/ai/src/server/infrastructure/adapters/powersync/local-agent.repository.ts:332-350`（`saveMessage`）、`AssistantRuntimeMessageView`（assistant-runtime.dto.ts:484）、`useConversationProjection.ts:303-350`        | 单行存 `record_json`，只含 `content` + `nativeActivities`；`historyOrderVersion` 只保证 created_at 单调（L302-330），没有 item ordinal/phase；因此**重放即回到"一段正文 + 一列工具"**                                    | 库文件重开后行序/内容一致；中断态恢复；同一 fixture 持久化前后投影 diff                                                   |

补充裁定（沿用 #1129，不重复讨论）：

- 已裁定排除：revert/edit、队列/暂存/输入历史/语音/多模型同发、minimap、线程详情、虚拟化、DraftHero 替换、历史附件图片改造、project/worktree/主机名、代码工具专属面板。
- 业务差异保留：Goal/Task/Knowledge 路由与表单、业务 permission 卡、accent 主题体系、`@` 引用、桌面本地 Agent 的 Profile 隔离与 localOnly 会话。
- 引入 T3 算法时按 MIT 归属登记到 `packages/ai/src/server/local-agent/THIRD_PARTY_NOTICES.md` 与仓库 `THIRD_PARTY_NOTICES.md`，固定参照 SHA 与文件。

## 三、旧历史与其他 provider 的降级口径

### 旧历史（无 phase / 无 item 身份）

存量数据只有 `AssistantRuntimeMessageView.content`（单字符串）与 `nativeActivities`（id/label/state），没有 item 序号、phase、reasoning 结构。P1 引入新契约时：

- 旧行**完整展示为一条正文**，工具照旧折叠——不按段落、关键词、标点或"最后一段"猜测 commentary/partial/final。
- 不做历史重写、不重建会话、不清空消息；新字段一律可选，缺失即降级。
- 刷新与重开数据库只做幂等投影；`historyOrderVersion` 的既有一次升级保持不变（local-agent.repository.ts:302-330）。
- 迁移失败时宁可展示为纯正文，也不能丢正文或把工具塞进正文。

### 其他 provider 能力差异

| Provider                | 现状（代码）                                                                                                                       | 可公开的能力                          | 降级口径                                                                                            |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Codex                   | `codex-driver.ts:434-462`：丢弃 item 身份与 phase，但 app-server 帧里 **有** `phase`、`reasoning.summary`、`webSearch` 结构化 item | item/phase/reasoning summary/工具类型 | P1 全量映射；未知 item 类型保留为通用 activity                                                      |
| Claude                  | `claude-driver.ts:394-412`：`text_delta` → 匿名 delta；`tool_use` → activity；`thinking` 块未处理                                  | 文本、工具、可能的 thinking 摘要      | 有摘要才展示；不把 thinking 原文当正文；无 phase 则整轮视为单答案                                   |
| Pi                      | `pi-driver.ts:205-219`：`text_delta` → 匿名 delta；`message_end` 只取 stop/error                                                   | 文本、工具                            | 同上，按单答案降级                                                                                  |
| ACP / Antigravity / DSH | `acp-driver.ts:528-536`：只处理 `agent_message_chunk` 与 `tool_call*`；`agent_thought_chunk` 被忽略                                | 文本、工具、title/kind                | 不伪造 reasoning；title 仅当匹配工具标识正则时展示（agentActivity.ts:576-587），避免泄漏命令行/参数 |
| Mastra 内置             | 既有 canonical `assistant.*` 事件与 `reasoning.delta`                                                                              | 文本、工具、reasoning delta           | 保持现有消费者兼容；新 native item 字段做可选扩展，不改 Mastra 路径语义                             |

统一原则：**能拿到才算，拿不到就降级**。公共 item contract 的 `phase` 允许 `unknown`；不允许用 provider 专有字段倒推阶段，也不允许把私有推理原文塞进公开内容。

## 四、脱敏事件 fixture

文件：`packages/ai/src/server/local-agent/__fixtures__/codex-native-research-run.ndjson`（49 行）。

- 场景：单 thread、单 turn，`多条 commentary → reasoning → 3 个 webSearch → partial_answer → final_answer → turn/completed`，`durationMs: 8420`。
- 形状取自 T3 `codex_transcript.ndjson` 系列：`transcript_start` / `expect_outbound` / `emit_inbound` 三类行 + JSON-RPC `frame`，item 字段与 `emittedAtMs` 命名保持一致。
- final answer 内含两条 `https://example.com` 外链与一张三列中文表格，用于 F5 与 Markdown 表格验收；partial answer 用于验证"多个答案不机械合并"。
- 来源标注写在首行 `metadata.source = "deterministic-construction"`、`sourceNote` 与 `phaseNote`：**源自 T3 testkit 形状的确定性构造，不是真实 provider 调用录制**。`partial_answer` 是契约允许、但 T3 Codex fixture 未观察到的 phase，须在 P1 用 live provider 复核。
- 自校验：逐行 JSON 解析通过；每个 `agentMessage` 的 delta 拼接与其 `item/completed.text` 完全一致。未新增测试文件，本单只落数据。

## 五、本单不改动、留给后续批次的事项

| 事项                                                                                                     | 归属           |
| -------------------------------------------------------------------------------------------------------- | -------------- |
| 扩展 `NativeAgentEvent` 带 itemId/kind/phase/ordinal，Codex 解析 `phase`/`reasoning.summary`/`webSearch` | P1（F2/F4/F7） |
| `AssistantRuntimeMessageView` 增加有序 item 投影，客户端按 item id 归并、run 统一结算                    | P1（F3）       |
| 折叠标题改为含耗时的单句、工具按结构化类型渲染                                                           | P2（F1/F8）    |
| 新增 link/info 前景令牌，外链专属呈现与 favicon 回退；保留 URL allowlist                                 | P3（F5）       |
| 用户原文 / 应用指导 / 不可信引用分离传递                                                                 | P4（F6）       |
| 旧历史降级与多 provider 公共契约回归                                                                     | P1/P5          |

## 相关

- [AI 运行路径地图](./ai-runtime-path-map.md)
- [AI 模块产品契约](./product/modules/ai.md)
- [ADR-096 Assistant 会话壳与 Mastra 运行时状态边界](./decisions/ADR-096-assistant-conversation-shell-and-mastra-runtime-state-boundary.md)
- [ADR-120 可选 Assistant Runtime](./decisions/ADR-120-selectable-assistant-runtimes-and-builtin-mastra.md)
- [ADR-121 Desktop 本地 Agent 宿主与工具桥](./decisions/ADR-121-desktop-local-agent-host-and-tool-bridge.md)
- [ADR-123 统一 Agent 业务权限检查点](./decisions/ADR-123-unified-agent-business-permission-checkpoint.md)
