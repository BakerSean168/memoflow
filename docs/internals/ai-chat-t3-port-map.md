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

| 指令常量 | `local-agent-runtime.ts`（P0 基线） | `MEMOFLOW_NATIVE_TOOL_ROUTING_INSTRUCTIONS` = `GOAL_PLANNING_GUIDANCE` + `MEMOFLOW_WORKFLOW_INSTRUCTIONS` + 业务工具策略，单段长文本 |
| 拼接点 | `local-agent-runtime.ts`（P0 基线） | `const toolRouting = run.grant ? '\n\n' + MEMOFLOW_NATIVE_TOOL_ROUTING_INSTRUCTIONS : ''`——只要本轮拿到 MCP grant 就无条件附加 |
| 拼进 content | `local-agent-runtime.ts`（P0 基线） | 最终 `content` 由「用户选中知识 JSON + `input.content` + `toolRouting` + 引用格式说明 + 选中实体 JSON」拼成**一个字符串** |
| 当作 user text 传给 provider | `codex-driver.ts`（P0 基线） | `turn/start` 的 `input: [{ type: 'text', text: input.content }]`——拼接后的整段就是 user 文本 |
| P0 基线断言 | `local-agent-runtime.spec.ts`（P0 基线） | `expect(providerContents[0]).toContain(MEMOFLOW_NATIVE_TOOL_ROUTING_INSTRUCTIONS)`，同时断言存储的 user 消息仍是 `'Hello'` |

复现结论：拼接点在 runtime 的 content 组装处，透传点在 codex-driver 的 `turn/start`。**持久化的 user 消息是原文，但送进 provider 的 user 文本已被污染**，所以原生客户端（Codex app）会把业务指令显示在用户气泡里。

P4 已修：`content` 只保留用户原文；host 策略、workflow 指针与引用格式走 `additionalContext.kind=application`，选中知识与实体走 `kind=untrusted`，完整 goal-planning Skill 仍由 MCP `skill://goal-planning/SKILL.md` / `workflow_guide_get` 按需读取。动态上下文超预算时先裁 `untrusted`，用户原文与 application 指导不受影响。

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
| Context / Skills            | P4 已修    | `server/provider/CodexDeveloperInstructions.ts`、`CodexAdapterV2.ts:969-1027`                                                                                                                                                                          | `local-agent-runtime.ts:208-213`、`:1482`、`:1494`、`codex-driver.ts:370-374`、`packages/agent-gateway/src/workflow-guides.ts`、`server/register-workflow-guides.ts`、`local-tool-bridge.ts`                                | 用户文本与业务指令拼成同一字符串当 user 输入（F6）；`goal_panel_*` 全量指令无条件注入；无 additionalContext/application/untrusted 分层                                                                                   | provider 输入 = 用户原文（纯文本）的断言；普通新闻请求不加载 goal skill；目标创建仍能 discover/read/submit 并返回 receipt |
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

| 事项                                                                                                     | 归属             |
| -------------------------------------------------------------------------------------------------------- | ---------------- |
| 扩展 `NativeAgentEvent` 带 itemId/kind/phase/ordinal，Codex 解析 `phase`/`reasoning.summary`/`webSearch` | P1（F2/F4/F7）   |
| `AssistantRuntimeMessageView` 增加有序 item 投影，客户端按 item id 归并、run 统一结算                    | P1（F3）         |
| 折叠标题改为含耗时的单句、工具按结构化类型渲染                                                           | P2（F1/F8）      |
| 新增 link/info 前景令牌，外链专属呈现与 favicon 回退；保留 URL allowlist                                 | P3（F5）         |
| 用户原文 / 应用指导 / 不可信引用分离传递                                                                 | P4（F6，已完成） |
| 旧历史降级与多 provider 公共契约回归                                                                     | P1/P5            |

## 相关

- [AI 运行路径地图](./ai-runtime-path-map.md)
- [AI 模块产品契约](./product/modules/ai.md)
- [ADR-096 Assistant 会话壳与 Mastra 运行时状态边界](./decisions/ADR-096-assistant-conversation-shell-and-mastra-runtime-state-boundary.md)
- [ADR-120 可选 Assistant Runtime](./decisions/ADR-120-selectable-assistant-runtimes-and-builtin-mastra.md)
- [ADR-121 Desktop 本地 Agent 宿主与工具桥](./decisions/ADR-121-desktop-local-agent-host-and-tool-bridge.md)
- [ADR-123 统一 Agent 业务权限检查点](./decisions/ADR-123-unified-agent-business-permission-checkpoint.md)

## 六、#1165 P0 固定基准与差异账本

本节对应 [#1165](https://github.com/BakerSean168/memoflow/issues/1165) 的 P0，追加并限定前文 #1150 旧基准的结论；不代表 P1–P4 已交付。代码证据均以以下固定 SHA 为准，行号用于定位函数。**真实场景未验收**：未获取用户研究会话的脱敏 native trace、persisted record、provider 身份、live/history 状态、DOM 或截图；未读取用户 profile。以下安装身份由任务提供，Git 可达性与源码已独立核查，未检查安装包二进制 provenance。

### 6.1 基准与安装版身份

- MemoFlow：fetch 后从 `origin/main` 创建 `docs/1165-p0-baseline`，HEAD 为 `af6a084fac54320dce2c3644d8cfc21f51b77e7f`，与 issue 审查基准一致。
- T3：在 WSL `~/projects/t3code` 执行 `git fetch origin` 成功，再 `git checkout 59c38681cac474c9e627559c501ee8d7d59e6ed5`，最终 detached HEAD 即该 SHA；未 pull、未 checkout 浮动 main。fetch 看到的远端 main 为 `53bc5b5d`，不用作 oracle。
- 用户提供安装身份：Nightly `v0.23.0-nightly.20261130.194`，gitSha `9547906ba5341a69678de1011a8599ae9c384a9d`（#1151 merge）。发布分支、下载产物来源、实际 provider、会话新旧尚待实录证据。
- **任务中“.194 含 #1150 P0–P4”的前提与 Git 历史不符**。以下逐个检查均得到 installed exit 1、main exit 0（0=祖先，1=非祖先）；不能将 main 的 native item 修复视为已在用户手里。安装 SHA 自身是 main 祖先（exit 0）。

| 阶段       | 实际集成提交 | .194 含该提交 | 固定 main 含该提交 |
| ---------- | ------------ | ------------- | ------------------ |
| P0 / #1152 | `a45733e31`  | 否            | 是                 |
| P1 / #1154 | `9b022b17b`  | 否            | 是                 |
| P2 / #1156 | `8efc4d275`  | 否            | 是                 |
| P3 / #1153 | `f47e25a3a`  | 否            | 是                 |
| P4 / #1155 | `653b042b2`  | 否            | 是                 |
| P5 / #1157 | `79b515fa5`  | 否            | 是                 |
| P6 / #1158 | `617d796f4`  | 否            | 是                 |
| P7 / #1159 | `4dfc8d0e9`  | 否            | 是                 |

复核命令（在 MemoFlow 克隆执行；每次记录退出码）：

```sh
for commit in a45733e31 9b022b17b 8efc4d275 f47e25a3a 653b042b2 79b515fa5 617d796f4 4dfc8d0e9; do
  git merge-base --is-ancestor "$commit" 9547906ba
  printf '%s installed=%s\n' "$commit" "$?"
  git merge-base --is-ancestor "$commit" af6a084fac54320dce2c3644d8cfc21f51b77e7f
  printf '%s main=%s\n' "$commit" "$?"
done
```

七个指定链路文件的完整文件级差异清单如下。增删数来自 `git diff --numstat 9547906ba af6a084fa -- <path>`，非测试通过数。

| 文件（仓库相对路径）                                          | .194 已有                                                           | 仅固定 main 有                                                                         | + / -    |
| ------------------------------------------------------------- | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | -------- |
| `packages/ai/src/server/local-agent/codex-driver.ts`          | 文本匿名 delta、工具 activity；忽略 agentMessage/reasoning 生命周期 | item identity/kind/phase/ordinal、公开 summary delta、结构化 detail；仍无 summaryIndex | 268 / 25 |
| `packages/ai/src/server/local-agent/local-agent-runtime.ts`   | content/nativeActivities、run 结算                                  | nativeItemView、upsertRuntimeItem、appendRuntimeItemDelta、item 持久化与事件           | 203 / 11 |
| `packages/ai-ui/src/composables/useAssistantStream.ts`        | 单 content 草稿与 activity                                          | 按 item id 更新、ordinal 排序、item.completed/terminal items 对账                      | 169 / 18 |
| `packages/ai-ui/src/composables/useConversationProjection.ts` | 历史正文、activity 投影                                             | items safeParse 与 ordinal 排序                                                        | 11 / 2   |
| `packages/ai-ui/src/composables/agentActivity.ts`             | legacy work group / latest activity                                 | nativeWorkRow、nativeTextPartItem、native items 分支                                   | 189 / 6  |
| `packages/ai-ui/src/components/AIActivityTimeline.vue`        | 耗时独立 span + ms-auto、工具次数汇总                               | foldLabel 含耗时、统一按钮 aria-label                                                  | 17 / 14  |
| `packages/ai-ui/src/components/AIWorkEntryRow.vue`            | legacy label/正则动词、通用图标                                     | itemKind 标签、公开 reasoning detail Markdown；仍为通用 Thinking/Thought 标题          | 34 / 9   |

配套边界：`assistant-runtime.dto.ts` 的 items schema 仅 main 有（+99）；`native-item-stream.ts` 仅 main 有（+79）；PowerSync repository 与 ai-client runtime-assistant 在两 SHA 间无文件差异，前者经共享 schema 保存完整 record_json，后者经共享 schema 校验 IPC/HTTP。因此“transport 文件没改”不等于运行时契约没变。

T3 前轮 `0b42e2e2` → 本轮 `59c38681`：本链路 9 个文件有变化（`git diff --stat`：2455 insertions / 445 deletions），包括 CodexAdapterV2.ts/.test.ts、MessagesTimeline.logic.ts/.test.ts/.tsx/.browser.test.tsx、TimelineWorkEntryRow.logic.ts/.tsx、TimelineWorkGroupRows.tsx；active-tools 与 WorkGroupRows.logic.ts 无差异。新增/调整 reasoning、流式更新及 browser 覆盖，不可混用旧 oracle。P0 不复制源码或 fixture；P1 引入时需按 MIT 保留来源、许可与 notices，先审查第三方搜索内容与隐私。

### 6.2 研究型对话的逐层追踪

场景定义：多次 webSearch/commandExecution，交错 commentary、公开 summary 与 final。上游 `web_search` 是一次搜索实录，`multi_turn` 提供跨 turn/provider 输入；两者不能冒充用户的完整研究实录。以下“通过”仅指静态代码保留已有字段，未执行完整垂直链路。

| 层                  | .194 结论                                                                                                                                                                                                                                                                                                                   | 固定 main 结论与函数证据                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Adapter             | **丢失，首层**：`CodexDriver.notification` 在 agentMessage/delta 只 emit `{type:'delta',content}`，不带 itemId/phase；item lifecycle 对 agentMessage/userMessage/reasoning 直接 return；summaryTextDelta 无处理。工具 label 为 `safeToolIdentifier(item.tool) ?? item.type`，因此 webSearch/commandExecution 原样成为 label | **丢失，首层**：`codex-driver.ts:580–587` 的 notification schema 不接 summaryIndex，emitItemDelta（658）按 itemId 累积、按 channel:itemId 去重、ordinalFor 按 itemId 分配。不同 summary part 合成一个身份；summaryPartAdded 明确忽略（638）。describeItem（689）完成时把 summary 数组 join 双换行，仍不能恢复 part identity。相同合法相邻 delta 亦可能被当重复丢弃（665），待 P1 单独确认影响                                                                                                                                                   |
| Runtime             | 无 identity 只能累积一段正文与 activity，不可能恢复 commentary/reasoning 边界                                                                                                                                                                                                                                               | **通过已有字段 / 无法恢复上游丢失**：`local-agent-runtime.ts` nativeItemView（约 95）、upsertRuntimeItem（121）、appendRuntimeItemDelta（145）、run 事件分支（1672–1723）按 run:itemId 建 item、排序、区分 text/reasoning、item.completed 权威覆盖。summaryIndex 此时已不存在；公开 summary 只输出有界 reasoning.delta                                                                                                                                                                                                                          |
| Persistence         | content/nativeActivities 的 legacy 历史被完整保留                                                                                                                                                                                                                                                                           | **通过已有字段（静态）**：`local-agent.repository.ts` saveMessage（约 332–387）用 StoredMessageSchema.parse 后 JSON.stringify 存 record_json；listMessages（389–407）decode 完整 schema。不是字段白名单剥离；非法数据在此报错，非静默。尚未真实 persist/reopen                                                                                                                                                                                                                                                                                  |
| IPC / HTTP DTO      | 没有 items 字段的旧契约                                                                                                                                                                                                                                                                                                     | **通过已有字段（静态）**：`assistant-runtime.dto.ts` AssistantRuntimeItemViewSchema（502）与 MessageViewSchema（576）定义可选 items；单 item strict、数组 max256，只有 item 级 ordinal/phase，未定义 summary part。`runtime-assistant.ts` HTTP listMessages（约 170）/SSE（244）及 IPC listMessages（374）/stream（455）schema 失败均抛 protocol error，不能一概说所有入口都静默丢项                                                                                                                                                            |
| Live client         | 无身份 delta 继续拼正文                                                                                                                                                                                                                                                                                                     | **通过已有字段（静态）**：`useAssistantStream.ts` sortItems/findItem（338）、flush pending（372）、reasoning delta（554）、item.completed（586）、run completed（734）按 item id 合并。不能再拆被 adapter 合并的 summary                                                                                                                                                                                                                                                                                                                        |
| History projection  | 无 items，必走 legacy                                                                                                                                                                                                                                                                                                       | **丢失风险 / 走 legacy（条件已确认，真实触发未确认）**：`useConversationProjection.ts` toChatItem（约 265–379）在 320 取 `shape.items.safeParse(item.items).data`，一个非法成员使整个数组 data=undefined，无诊断；342 仅有非空 items 才附回对象，正文/activity 仍保留。transport 正常校验会先拒绝坏 DTO，因此是否到达此分支还取决于历史来源，不能宣称用户已触发                                                                                                                                                                                 |
| Timeline projection | **走 legacy**（若用户报告 SHA 正确，其源码无 items 契约，与 provider 无关；会话内容本身未抓取）                                                                                                                                                                                                                             | `agentActivity.ts` projectRawItemRecords（614–677）有 nativeWork 时以其权威覆盖同类 legacy；只有 summary 时补 legacy tools，只有 tools 时补 legacy reasoning。deriveTimelineRowsFromTurn（1012）逐 ChatItem 检查非空 items，workflowInterruption 强制 legacy；buildAssistantTurn（1189）却以整 turn 的 any-items 抑制 legacy live row，混合 records 可能缺 live 展示。**丢失/错误分组风险**：lastReplyItemId（877）取末个非空 content，native text 则每 ChatItem 取末个非空 assistant_text（1071），未按特殊 phase/steer 进行 T3 segment 保留   |
| 生产组件            | 旧 fold 耗时 span 在按钮外且 ms-auto；legacy 名称可直接显示                                                                                                                                                                                                                                                                 | `AIActivityTimeline.vue` workToggleSummary（446）直接输出“共 N 次工具调用”；N 来自 settledWorkRowsForItem（agentActivity.ts:896）的 records.length，经 reasoning 优先拆出后聚合工具，非 provider 自报。`AIWorkEntryRow.vue` label computed：native itemKind 用翻译，legacy 非 builtin label 原样套动词；`AIActivityTimeline.vue` foldLabel 把 duration 放入按钮文本。**部分通过 / 仍不同**：nativeWorkRow（997）每 item 一个 work 行，旧路径则按 ChatItem group 合并、reasoning 提到 tools 前；两者均非完整 T3 按 steer/run/resource 的分段算法 |

结论范围：对 `.194` 源码，第一处丢失在 Codex adapter 的匿名 delta/忽略 reasoning；对当前 main 的公开多 summary 输入，第一处丢失仍是 adapter 的 summaryIndex。用户具体 provider/数据未知，**未确认用户症状的唯一根因**。旧版缺少新功能足以解释与 main 截图不同的可能性，但源码差异不能代替安装版 DOM 验收。任何 P2/P3 修复须待 P1 独立 oracle/失败测试，不在本 PR 改逻辑。

### 6.3 基线失败、来源 hash 与复现边界

固定两端为 6.1 的完整 SHA。以下均在 T3 固定 checkout 计算 `sha256sum`，未改字节：

| 上游文件（相对 T3 根）                                                                                  | SHA-256                                                            |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `apps/server/src/orchestration-v2/testkit/fixtures/web_search/codex_transcript.ndjson`                  | `7f16f8dc922c703fa19d9bf310927ea3c3df372b924c2f234fe4ed2c5214dc87` |
| `apps/server/src/orchestration-v2/testkit/fixtures/multi_turn/codex_transcript.ndjson`                  | `6e01fa5ac97464f29fec0111252df2e05fae6a74e634fa276b3fbbd715aca259` |
| `apps/server/src/orchestration-v2/testkit/fixtures/multi_turn/claude_transcript.ndjson`                 | `19c7756bd7c76f96ef62c2d2b1fdfb63bb8f28e9be6ca51c709f8220188e31d0` |
| `apps/server/src/orchestration-v2/testkit/fixtures/multi_turn/pi_transcript.ndjson`                     | `637694a0851ce7cb06f247e535a9d7cc279f19cb9ffe95c3bb630ff4430a5684` |
| `apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.test.ts`（本次失败样本的内联 replay fixture） | `224da405ffc20704f8e292d3a95a4e0101db68d52323f3c428b9ebe76dbff313` |

**有基线失败样本（adapter 局部探针，非端到端 oracle）**：上游 `retains Codex reasoning parts when the turn is %s`（7362；completed/interrupted）内联 fixture 的前三个公开 summary 帧为 `(0,"Summary "), (0,"one"), (1,"Summary two")`。原用例断言 interrupted 时保留两个 summary 身份、独立 ordinal 和终态；上游 `reasoningPartKey`/`appendReasoning`（4367–4407）把 turnId/itemId/stream/index 纳入身份。本次仅提取这三个公开帧，既不提取也不展示 raw trace。

实际执行下列只读探针（临时脚本在 /tmp，不增加测试或改生产源码），退出 **1**：三个输出全为 itemId=thought、ordinal=0、channel=reasoning，无 summaryIndex；distinctItems=1，拼接文本 `Summary oneSummary two`。这是 adapter 丢失的直接执行证据；两 summary 身份的预期来自固定上游源测试断言，**不是已运行上游 oracle**。

在 MemoFlow 根、已安装当前 pnpm 依赖及上述 T3 checkout 下执行：

```sh
node <<'NODE'
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require(process.cwd() + '/node_modules/typescript');
const upstream = '/home/baker/projects/t3code/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.test.ts';
const input = fs.readFileSync(upstream, 'utf8').split('"retains Codex reasoning parts when the turn is %s"')[1];
const frames = [...input.matchAll(/params: \{ itemId: "thought", summaryIndex: (\d), delta: "([^"]*)" \}/g)].map(m => ({threadId:'t', turnId:'u', itemId:'thought', summaryIndex:Number(m[1]), delta:m[2]}));
if (frames.length !== 3) throw Error('source extraction changed');
const source = fs.readFileSync('packages/ai/src/server/local-agent/codex-driver.ts', 'utf8');
const mod = {exports:{}};
vm.runInNewContext(ts.transpileModule(source, {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText, {
 exports:mod.exports, require: name => name === 'zod' ? require(process.cwd()+'/node_modules/zod') : name.startsWith('node:') ? require(name) : name.includes('local-agent-error') ? {LocalAgentError:Error} : {},
});
const driver = new mod.exports.CodexDriver({}, '/tmp');
driver.threadId='t'; driver.turnId='u';
const events=[];
for (const frame of frames) driver.notification('item/reasoning/summaryTextDelta', frame, e=>events.push(e));
console.log(JSON.stringify({input:frames.map(f=>[f.summaryIndex,f.delta]), output:events, distinctItems:new Set(events.map(e=>e.itemId)).size, publicText:events.map(e=>e.delta).join('')},null,2));
if (new Set(events.map(e=>e.itemId)).size !== 2) {console.error('BASELINE FAIL: two public summary parts collapsed to one item'); process.exitCode=1;}
NODE
```

探针用 TypeScript 仅转译生产 CodexDriver 并调用其 notification；未使用的 transport/身份/契约 import 为空 stub，LocalAgentError 为 Error，zod 使用实际包。没有启动 provider、没有持久化、没有渲染，故证据只覆盖该函数边界，不能声称垂直测试通过。运行环境缺 T3 node_modules（`node_modules/typescript/package.json` 不存在）；未安装/运行其 Effect/vite-plus/browser harness，也未导出 golden。完整 web_search/multi_turn replay → runtime → store → transport → projection → DOM 的 differential run **blocked**：尚无对接后的双端离线 harness、实际执行 oracle、用户脱敏实录及隔离 Windows 安装环境。上述四个 NDJSON 在本轮只核验来源/hash、静态对照，不声称已回放通过。P1 应复用原字节、只适配出站握手；P4 另做真实安装版验收。

### 6.4 上游测试逐项映射草案

以下扫描固定 SHA 的五个测试文件，以 AST 提取所有 it/test（含 effect/each）调用，保留参数化原名；每行路径行号可直接回到原始参数表，`%s/$name/%j` 不替换为自造用例。共 277 个声明：logic 70、active-tools 2、browser 69、CodexAdapterV2 135、scenario 1。参数表的全部分支随声明纳入范围（包含 completed/interrupted、markdown/math/Unicode、surrogate pair），不是只移植一例。目标测试名默认保持原名，参数表和行为断言一并迁移；不以同名弱断言取代。

本轮状态全部为 **未移植 / 未执行**；adopted=可直接复用纯 TS 输入/语义断言；adapted=保留行为断言、替换 Vue/transport/runtime harness；excluded=已有范围裁定或 T3 独有业务；blocked=需要先确认对应能力或独立 oracle，不能当成豁免。未认定任何 already equivalent：现有 spec/Storybook 的通过不构成同源差分证据。reasoning 用例仅迁移公开 summary 子段身份/ordinal/终态，raw content trace 断言明确 excluded。所有浏览器移植均需真实生产组件，不能用 Storybook 理想 items 冒充。目标位置是草案，不在 P0 新建文件。

目标别名（以下每行的“原名”也即拟目标测试名）：

| 别名 | 拟目标路径                                                                                                                                    |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| L    | `packages/ai-ui/src/composables/agentActivity.spec.ts`                                                                                        |
| B    | `packages/ai-ui/src/components/AIActivityTimeline.spec.ts`（DOM/交互）及 `apps/desktop/e2e/` 现有 harness（真实几何/滚动；P1 再确定最小文件） |
| D    | `packages/ai/src/server/local-agent/codex-driver.spec.ts`；跨 runtime 生命周期同时落 `local-agent-runtime.spec.ts`                            |
| E    | `apps/desktop/e2e/` 现有 Playwright harness 的流式/结算场景                                                                                   |

#### `apps/web/src/components/chat/MessagesTimeline.logic.test.ts`

| 行   | 原名 / 拟目标测试名                                                                        | 目标 | 分类     | 理由                                                                        |
| ---- | ------------------------------------------------------------------------------------------ | ---- | -------- | --------------------------------------------------------------------------- |
| 45   | `keeps the minimap inside a $gutter px gutter`                                             | L    | excluded | 既有排除范围或 T3 专属运行/项目能力；不将其作为 timeline 等价证明           |
| 59   | `copies the rendered representation of Codex directives`                                   | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 78   | `suppresses the empty fallback for %s in %s: %s`                                           | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 146  | `keeps an unfinished task update static %s`                                                | L    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免 |
| 215  | `stops stranded thinking after a steer and follows the next thought or tool`               | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 295  | `recovers the failed Sky call stored as a generic js integration`                          | L    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免 |
| 325  | `groups approval and user-input requests with commands without expanding them when %s`     | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 436  | `keeps system notices visible as non-failing warnings through %s work`                     | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 536  | `renders %s notices with compatible severity`                                              | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 579  | `gives live compaction the activity slot and restores Thinking (runless: %s)`              | L    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免 |
| 658  | `shows each compaction trigger as one live status, then a reasoned token divider`          | L    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免 |
| 783  | `keeps a completed compaction divider visible while other settled work folds for %s`       | L    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免 |
| 834  | `keeps only the latest compaction divider visible when a turn that compacted twice folds`  | L    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免 |
| 891  | `folds an answered compact-on-return question into its compaction row`                     | L    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免 |
| 983  | `shows a skipped compaction as stopped, without a separate interrupted divider`            | L    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免 |
| 1039 | `only enables assistant copy for the terminal assistant message in a turn`                 | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 1102 | `rewinds the first visible run to thread start after a rewind`                             | L    | excluded | 既有排除范围或 T3 专属运行/项目能力；不将其作为 timeline 等价证明           |
| 1159 | `folds the first assistant message and settled work before the terminal response`          | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 1259 | `folds %i completed activities after the terminal response`                                | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 1359 | `derives a sane duration for a steer-superseded turn with one instant commentary message`  | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 1463 | `uses latest-turn timings and the stopped label for an interrupted latest turn`            | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 1501 | `keeps the duration header at the initiating prompt when %s arrives before output`         | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 1578 | `splits a settled turn's work at each steer and keeps the total time on top`               | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 1659 | `stacks back-to-back steers as one burst with a single steer label`                        | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 1729 | `keeps the previous turn folded while a newly sent message awaits its turn`                | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 1797 | `does not show Thinking once the provider turn has ended or its reply is streaming`        | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 1858 | `keeps a promptless restart in one active visual response`                                 | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 1963 | `carries the latest thought on the live row while a later tool runs`                       | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 2017 | `keeps an actually running tool in the shared activity row`                                | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 2091 | `folds each run of a provider-native subagent thread like a normal turn`                   | L    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免 |
| 2247 | `keeps answered questions in their own row outside tool groups and turn folds`             | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 2364 | `shows images the agent viewed outside their collapsed tool group`                         | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 2473 | `keeps imported V1 turns folded once the thread's first V2 run starts`                     | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 2568 | `does not treat runless entries as live work on a thread with runs`                        | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 2603 | `keeps separated in-progress tool runs visible`                                            | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 2670 | `does not revive stale in-progress tools before a fresh send has a turn id`                | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 2713 | `respects the %s lifecycle of trailing task progress`                                      | L    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免 |
| 2760 | `reuses one activity row for initial thinking and the latest tool`                         | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 2836 | `does not fold the session's running turn when latestRun regresses`                        | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 2897 | `uses the final tool call for mixed work groups when %s`                                   | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 2956 | `folds settled-turn commentary and work behind a Worked-for row`                           | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 3092 | `hides tool calls or everything but the final answer`                                      | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 3215 | `collapses only output from a superseded V2 attempt within the active logical run`         | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 3544 | `retains phase %s ending at %s only when it is a final reply: %s`                          | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 3573 | `hides the interruption request while keeping intervening work and the result`             | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 3684 | `shows a lone read relative to the workspace`                                              | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 3714 | `keeps deferred fold anchors current from %j to %j`                                        | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 3786 | `keeps row parity and history identity from %j to %j`                                      | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 3841 | `keeps history references with %s previews through the v2 materializer`                    | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 3918 | `rebuilds for completion, late failure, metadata, expansion, and older history`            | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 4033 | `keeps every row not holding streaming %s text when it changes`                            | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 4092 | `matches a full derivation when streaming %s text turns blank or completes`                | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 4153 | `matches a full derivation when streaming thinking sits in a %s`                           | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 4258 | `groups adjacent subagents without merging across a resource or run boundary`              | L    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免 |
| 4281 | `matches $status $role delegation calls by child identity with $envelope output`           | L    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免 |
| 4384 | `keeps created-chat summaries after the final answer and folds only their timeline rows`   | L    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免 |
| 4441 | `shows a created chat after a steer only when that steer's segment is open`                | L    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免 |
| 4485 | `keeps completed responses folded across notification wakes, working=%s`                   | L    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免 |
| 4551 | `keeps the working header in place across worktree setup handoff`                          | L    | excluded | 既有排除范围或 T3 专属运行/项目能力；不将其作为 timeline 等价证明           |
| 4699 | `keeps $position $failureClass failures visible with preceding work grouped appropriately` | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 4984 | `keeps a running %s child visible while the rest of the settled turn folds`                | L    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免 |
| 4997 | `keeps a launch batch visible while any member is still running`                           | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 5005 | `keeps a running child visible when a steer supersedes its attempt`                        | L    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免 |
| 5136 | `names the running children while the open run has done nothing since launching them`      | L    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免 |
| 5142 | `names the running children when the parent's finished status message follows them`        | L    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免 |
| 5155 | `keeps Thinking when a hidden newer parent command follows the children`                   | L    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免 |
| 5242 | `keeps each turn's fold between its own prompt and answer`                                 | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 5276 | `keeps a turn lit while only its reply is on screen`                                       | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 5287 | `joins relative paths to the workspace root but keeps home paths as written`               | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |
| 5297 | `updates cached rows whose spacing or setup handoff changed without new content`           | L    | adopted  | 保留纯投影输入与输出顺序/生命周期断言                                       |

#### `apps/web/src/components/chat/MessagesTimeline.active-tools.test.ts`

| 行  | 原名 / 拟目标测试名                                                  | 目标 | 分类    | 理由                                  |
| --- | -------------------------------------------------------------------- | ---- | ------- | ------------------------------------- |
| 10  | `preserves chronological order and the latest activity, expanded=%s` | L    | adopted | 保留纯投影输入与输出顺序/生命周期断言 |
| 58  | `labels a $status entry titled $toolTitle as $expected`              | L    | adopted | 保留纯投影输入与输出顺序/生命周期断言 |

#### `apps/web/src/components/chat/MessagesTimeline.browser.test.tsx`

| 行   | 原名 / 拟目标测试名                                                                                                    | 目标 | 分类     | 理由                                                                        |
| ---- | ---------------------------------------------------------------------------------------------------------------------- | ---- | -------- | --------------------------------------------------------------------------- |
| 300  | `links a thread read using its recorded title and environment`                                                         | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 370  | `opens a background command notice and shows the recovered command (%j)`                                               | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 401  | `only scrolls groups well above the height cap (%i tools)`                                                             | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 423  | `wraps a clipped notice in place and collapses it again`                                                               | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 447  | `keeps a tall HTML preview in place when its last accordion opens at the bottom`                                       | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 517  | `keeps the worked-for heading in place when expanded at the bottom`                                                    | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 562  | `keeps following a streaming turn after a heading is expanded at the bottom`                                           | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 597  | `uses the reported task for %s completion notifications`                                                               | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 674  | `resolves a remote subagent tooltip against its child environment and drops the remote driver label when disconnected` | B    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免 |
| 893  | `keeps expanded tool output outside the row's toggle button`                                                           | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 914  | `opens a web search result in the thread's Browser when links open in T3 Code`                                         | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 950  | `offers no empty details for a file search whose label already shows its pattern`                                      | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 1001 | `settles when equally long messages have very different rendered heights`                                              | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 1046 | `folds a user message only when the fold hides at least as much as it shows`                                           | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 1065 | `keeps the first and last message headings reachable from either end`                                                  | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 1114 | `scrolls from the keyboard once F6 moves into the conversation`                                                        | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 1146 | `keeps the visible sentence in a long message when the chat width changes`                                             | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 1188 | `disables the minimap's next turn button at the bottom of the thread`                                                  | B    | excluded | 既有排除范围或 T3 专属运行/项目能力；不将其作为 timeline 等价证明           |
| 1254 | `keeps minimap marks apart in a thread with many user messages`                                                        | B    | excluded | 既有排除范围或 T3 专属运行/项目能力；不将其作为 timeline 等价证明           |
| 1271 | `keeps the minimap off the copy button when the chat lane is shifted left`                                             | B    | excluded | 既有排除范围或 T3 专属运行/项目能力；不将其作为 timeline 等价证明           |
| 1310 | `moves the minimap off the chat lane when the lane shifts left without resizing`                                       | B    | excluded | 既有排除范围或 T3 专属运行/项目能力；不将其作为 timeline 等价证明           |
| 1348 | `enables the minimap's next turn button on a thread restored above its bottom`                                         | B    | excluded | 既有排除范围或 T3 专属运行/项目能力；不将其作为 timeline 等价证明           |
| 1389 | `keeps rows in item order after a reload or thread switch, before any timer runs`                                      | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 1430 | `opens a working parent thread at its end without landing short`                                                       | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 1475 | `puts rows back in item order soon after a continuous scroll stops`                                                    | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 1525 | `steps the minimap's next turn past two adjacent user messages`                                                        | B    | excluded | 既有排除范围或 T3 专属运行/项目能力；不将其作为 timeline 等价证明           |
| 1569 | `preserves XML-like tags and comparisons in user messages as text`                                                     | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 1581 | `renders unsafe user HTML as inert source text`                                                                        | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 1590 | `shows the spaces typed at the start of user lines, where find also matches them`                                      | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 1614 | `keeps single tildes in user paths literal without changing double tildes or assistant text`                           | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 1633 | `renders sanitized raw HTML in assistant messages`                                                                     | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 1658 | `keeps the scroll position when toggling %s output`                                                                    | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 1913 | `labels the retry time with the viewer's timezone`                                                                     | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 1920 | `keeps the retry time in the named zone after the viewer's timezone changes`                                           | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 1958 | `offers Cite for text an agent sent with send_to_user`                                                                 | B    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免 |
| 1979 | `lands a citation present at mount under StrictMode`                                                                   | B    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免 |
| 2003 | `moves focus to the cited response so screen readers follow it`                                                        | B    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免 |
| 2018 | `keeps the citation highlight through an IME Escape`                                                                   | B    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免 |
| 2049 | `opens the superseded attempt that folds the cited response`                                                           | B    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免 |
| 2085 | `waits for cited history to load before giving up on a response outside the window`                                    | B    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免 |
| 2112 | `folds an automation prompt into a bubble titled by its task`                                                          | B    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免 |
| 2131 | `falls back to the prompt's first line without a task title`                                                           | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 2139 | `leaves ordinary user messages as full bubbles`                                                                        | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 2146 | `reveals a find match beyond the folded automation prompt's initial viewport`                                          | B    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免 |
| 2167 | `shows edit-from-here once an automation prompt is expanded`                                                           | B    | excluded | 既有排除范围或 T3 专属运行/项目能力；不将其作为 timeline 等价证明           |
| 2205 | `folds a message from another agent into a one-line preview`                                                           | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 2246 | `leaves messages sent by T3 Code as full bubbles`                                                                      | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 2255 | `reveals a find match inside a folded agent message`                                                                   | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 2279 | `copies only matching context records for a wordless %s attachment`                                                    | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 2348 | `plays audio with unknown duration after %s and updates the total later`                                               | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 2405 | `unpins audio after %s`                                                                                                | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 2494 | `opens a viewed image as a gallery of the images beside it`                                                            | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 2535 | `keeps an unavailable viewed image inside the 10rem work-log strip`                                                    | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 2579 | `holds a loading frame for an image a running Read is opening, then shows the image`                                   | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 2636 | `opens an image from an expanded tool row as a gallery of the turn's viewed images`                                    | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 2699 | `reveals the previous match in a table without scrolling a sibling table`                                              | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 2747 | `reveals a match in a nested table clipped by the outer table`                                                         | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 2792 | `releases follow once when it starts showing a thread whose find is open`                                              | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 2806 | `releases follow once when it mounts on a thread whose find is open`                                                   | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 2814 | `still restores the position of a thread it switches to whose find is open`                                            | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 2847 | `reveals find's match, not the remembered row, on a thread it switches to`                                             | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 2891 | `keeps formulas while flattening compact reasoning previews: %j`                                                       | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 2982 | `does not split a surrogate pair at the reasoning preview source limit`                                                | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 3005 | `renders automatic compaction as one live divider that finishes with its reason and token delta`                       | B    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免 |
| 3079 | `shows an approval's characters that a screen would not draw, and the beginning and end of one too long to show`       | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 3147 | `shows a character a screen would not draw at the very end of an approval`                                             | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 3189 | `shows T3 Code's push hooks approval as its own question and another server's as before`                               | B    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免 |
| 3274 | `keeps concurrent approvals actionable outside collapsed work and restores settled rows`                               | B    | adapted  | React 改 Vue；保留 DOM/交互/几何断言                                        |
| 3441 | `opens adjacent subagent previews without repeating the hover delay`                                                   | B    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免 |

#### `apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.test.ts`

| 行    | 原名 / 拟目标测试名                                                                                         | 目标 | 分类     | 理由                                                                                              |
| ----- | ----------------------------------------------------------------------------------------------------------- | ---- | -------- | ------------------------------------------------------------------------------------------------- |
| 95    | `uses the current context rather than cumulative processed tokens`                                          | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 130   | `flushes buffered text synchronously before item and turn completion`                                       | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 160   | `routes subscription-sharing subagents through T3 delegation`                                               | D    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免                       |
| 182   | `selects native collaboration modes without prompt overrides with hasT3Mcp=%s`                              | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 218   | `derives concrete Codex turn policies from every T3 runtime mode`                                           | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 265   | `grants a multi-folder thread's other folders only to a writable sandbox`                                   | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 296   | `sends the chosen cyber access program, else the model's default`                                           | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 324   | `sends MCP app model context as untrusted Codex context`                                                    | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 357   | `logs decoded app-server frames once with credentials redacted`                                             | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 474   | `derives native rollback count from durable provider turns`                                                 | D    | excluded | 既有排除范围或 T3 专属运行/项目能力；不将其作为 timeline 等价证明                                 |
| 586   | `resolves the selected provider turn to an inclusive native fork boundary`                                  | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 606   | `keeps the rollback-count fallback when the boundary turn lacks a native id`                                | D    | excluded | 既有排除范围或 T3 专属运行/项目能力；不将其作为 timeline 等价证明                                 |
| 988   | `retires the shared session after $exit (active turn: $active)`                                             | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 1143  | `counts the app-server as a running agent until its session closes`                                         | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 1276  | `sends one initialize when two threads start on a fresh session at once`                                    | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 1343  | `retries initialize after a failed handshake`                                                               | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 1379  | `refuses to open a session on a Codex version marked broken`                                                | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 1432  | `fails the open when initialize never answers during open`                                                  | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 1466  | `retires the shared session when initialize never answers`                                                  | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 1515  | `completes the handshake after a caller is interrupted mid-initialize`                                      | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 1594  | `fails and retires a shared app-server that never answers thread/start`                                     | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 1656  | `fails a turn whose $method the shared app-server never answers`                                            | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 1914  | `shows an approval from $serverName (asked by T3 Code: $asked) as T3 Code's own: $expected.own`             | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 2039  | `shows what T3 Code's own tool asks to the person in a Full access turn (%s mode)`                          | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 2147  | `handles MCP access approvals in $runtimeMode with a $turnIdKind turn id`                                   | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 2276  | `full access asks about a $name: $asks`                                                                     | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 2366  | `resumes Codex without a prompt only for an existing conversation (%s)`                                     | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 2441  | `a steer that changes the service tier still steers when Codex $codex the settings update`                  | D    | excluded | 既有排除范围或 T3 专属运行/项目能力；不将其作为 timeline 等价证明                                 |
| 2537  | `steers carry MCP app notes Codex has not been sent`                                                        | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 2627  | `a speed change with no message updates Codex's next-turn settings`                                         | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 2700  | `keeps native image views available to the clients`                                                         | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 2768  | `stops a partial proposed plan when its turn is interrupted`                                                | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 2866  | `rejects a previous run's native turn when it completes %s the new start response`                          | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 2970  | `delivers native history with %s app-server protocol`                                                       | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 3085  | `adds the session MCP server and gives stdio servers the thread id`                                         | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 3180  | `keeps a loaded thread usable after a stdio MCP server is removed`                                          | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 3354  | `sets the thread source for user threads and delegate_task children`                                        | D    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免                       |
| 3415  | `adds the user's MCP servers and skill switches as their own config keys`                                   | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 3500  | `replays historical and dotted MCP config while enforcing other thread config`                              | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 3566  | `waits for native start before interrupting an acknowledged queued turn`                                    | D    | excluded | 既有排除范围或 T3 专属运行/项目能力；不将其作为 timeline 等价证明                                 |
| 3670  | `never samples a suggestion for a %s thread`                                                                | D    | excluded | 既有排除范围或 T3 专属运行/项目能力；不将其作为 timeline 等价证明                                 |
| 3779  | `does not suggest a sample that imitates a delegated task wake`                                             | D    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免                       |
| 3890  | `samples a next-prompt suggestion after a completed root turn`                                              | D    | excluded | 既有排除范围或 T3 专属运行/项目能力；不将其作为 timeline 等价证明                                 |
| 3994  | `keeps an asynchronous Codex question actionable after the turn completes`                                  | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 4135  | `keeps an asynchronous Codex alert distinguishable from the final answer`                                   | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 4228  | `returns a Codex question's answer under its native question id`                                            | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 4315  | `records the model Codex reports on the root provider turn`                                                 | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 4381  | `names the native thread after the T3 title and retries a failed rename`                                    | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 4490  | `signs a Codex MCP server in only while it isn't connected in the thread`                                   | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 4586  | `surfaces a user MCP server that fails to start %s the turn, with a sign-in when it needs one`              | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 4699  | `shows a repeated MCP startup failure once per thread until the server recovers`                            | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 4799  | `reports MCP servers starting only until the thread's turn opens`                                           | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 4914  | `stops asking for commands the user allowed for the session`                                                | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 5124  | `preserves T3 context on the wire and restores it after compaction`                                         | D    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免                       |
| 5280  | `does not restore T3 context that Codex kept through compaction`                                            | D    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免                       |
| 5384  | `compacts Codex with the native RPC and completes the compaction turn`                                      | D    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免                       |
| 5467  | `settles unfinished $itemType on $outcome without changing completed items`                                 | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 5637  | `correlates $hook hook output with a $status turn only`                                                     | D    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免                       |
| 5753  | `runs an unselected effort at the catalog default on thread/start and turn/start`                           | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 5849  | `resumes a provider thread without requesting or decoding its history`                                      | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 5978  | `$name`                                                                                                     | D    | blocked  | 参数表含不同协议分支，按本路径行号逐例确认对应能力后拆分；不可只迁移模板名                        |
| 6110  | `$name`                                                                                                     | D    | blocked  | 参数表含不同协议分支，按本路径行号逐例确认对应能力后拆分；不可只迁移模板名                        |
| 6210  | `handles terminal Codex capacity failures when retries %s`                                                  | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 6705  | `reports a thread another Codex client is writing to as in use`                                             | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 6775  | `resolves retryable app-server errors on resumed provider activity`                                         | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 6954  | `orders a later provider %s after progress from the same turn`                                              | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 7080  | `marks a command Auto-review denied as declined with the reviewer's reason`                                 | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 7174  | `marks a file change Auto-review denied as declined`                                                        | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 7260  | `fails a stalled 429 provider retry as a usage limit and stops the Codex turn`                              | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 7361  | `retains Codex reasoning parts when the turn is %s`                                                         | D    | adapted  | 保留 summaryIndex、ordinal、completed/interrupted；raw trace 子断言 excluded；替换 Effect harness |
| 7630  | `preserves a final answer that repeats a preceding partial answer (streamed: %s)`                           | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 7736  | `marks a reply cut off by Stop interrupted (image: %s)`                                                     | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 7830  | `projects generated images: $name`                                                                          | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 7954  | `retains generating images after settlement until %s`                                                       | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 8109  | `suppresses a trailing empty final answer after a non-empty final answer`                                   | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 8252  | `marks a root command it wakes the agent for once the command finishes`                                     | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 8298  | `wakes for every command but the one the user stopped ($stop)`                                              | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 8381  | `settles a command Codex never completed once its terminal is gone`                                         | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 8462  | `routes a late command result when $name`                                                                   | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 8569  | `wakes with well-formed text when the cuts split an emoji`                                                  | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 8619  | `keeps commands interrupted after native thread closure (persistent tool: %s)`                              | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 8753  | `$name`                                                                                                     | D    | blocked  | 参数表含不同协议分支，按本路径行号逐例确认对应能力后拆分；不可只迁移模板名                        |
| 8936  | `stops a command after root completion when termination returns %s`                                         | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 9005  | `stops a completed run's background command without a client-supplied run`                                  | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 9133  | `ends a background command when its Codex process is gone`                                                  | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 9233  | `records a command's late result after its run stopped listening`                                           | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 9532  | `contains commands that start before and after the interrupt response`                                      | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 9829  | `contains descendant commands and keeps Stop authoritative`                                                 | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 9945  | `interrupts descendants that start after the initial Stop snapshot`                                         | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 10076 | `keeps reading notifications while interrupting a child turn that starts after Stop`                        | D    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免                       |
| 10145 | `classifies Codex terminal failures from $name evidence`                                                    | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 10728 | `honors $code completion HTTP status from $notificationStatus to $completionStatus (retry: $willRetry)`     | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 10881 | `fails the turn when Codex reports an error info the schema does not list`                                  | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 11027 | `terminalizes running command items before turn.terminal on failed turns`                                   | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 11166 | `resumes an unloaded native thread and retries an MCP resource read`                                        | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 11295 | `captures an MCP app's resource and holds the turn open until it lands`                                     | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 11395 | `captures the app of a tool call that defers to its form`                                                   | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 11574 | `terminalizes leftover nonpersistent dynamic tools when a completed turn never closes them`                 | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 11844 | `wakes the parent when a native child finishes after the parent's turn`                                     | D    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免                       |
| 11912 | `handles a late native child after the capacity retry %s`                                                   | D    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免                       |
| 12057 | `stops native children when capacity retry startup fails`                                                   | D    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免                       |
| 12177 | `names a late child spawned without a prompt in its wake`                                                   | D    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免                       |
| 12252 | `wakes the root only when its direct child finishes, not a grandchild`                                      | D    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免                       |
| 12369 | `leaves a late child's result to the root's next turn when one is running`                                  | D    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免                       |
| 12450 | `keeps %s child metadata when an older lookup finishes later`                                               | D    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免                       |
| 12540 | `creates a child from %s without the parent's effort`                                                       | D    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免                       |
| 12638 | `preserves a subagent result across a trailing empty final and resume`                                      | D    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免                       |
| 12704 | `normalizes subagent %s without losing its lifecycle`                                                       | D    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免                       |
| 12930 | `fails honestly when rolling back a legacy Codex thread`                                                    | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 13023 | `unarchives an unloaded Codex thread before rolling it back`                                                | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 13141 | `rewinding Codex twice $name`                                                                               | D    | excluded | 既有排除范围或 T3 专属运行/项目能力；不将其作为 timeline 等价证明                                 |
| 13307 | `does not revert the kept Codex turn when a rollback is retried`                                            | D    | excluded | 既有排除范围或 T3 专属运行/项目能力；不将其作为 timeline 等价证明                                 |
| 13397 | `falls back to fork-local thread/revert on paginated history when the source turn lacks a native reference` | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 13553 | `unarchives an archived Codex source thread before forking it`                                              | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 13632 | `keeps a turn open after an unconfirmed Stop until %s`                                                      | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 13877 | `keeps a /goal run open across the turns Codex continues on its own`                                        | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 13976 | `rejects an oversized /goal objective before any goal request`                                              | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 14015 | `sends a /goal objective at the 4000 character limit unchanged`                                             | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 14077 | `settles a run held for the next goal turn when Stop arrives in between`                                    | D    | excluded | 既有排除范围或 T3 专属运行/项目能力；不将其作为 timeline 等价证明                                 |
| 14174 | `moves a Stop that names an earlier goal turn to the turn Codex continued with`                             | D    | excluded | 既有排除范围或 T3 专属运行/项目能力；不将其作为 timeline 等价证明                                 |
| 14260 | `pauses a goal Codex does not continue before its run settles`                                              | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 14328 | `pauses a goal at once while a delegated task will wake the thread`                                         | D    | blocked  | 需确认 MemoFlow 对应能力及契约；保留此声明，P1 决定适配范围，不视为业务豁免                       |
| 14467 | `stops a turn Codex starts while the expiry pause is in flight`                                             | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 14571 | `settles the run when Codex never answers the expiry pause`                                                 | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 14641 | `Stop prevents a capacity retry while pausing its goal`                                                     | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 14736 | `pauses an active goal before Stop interrupts its turn`                                                     | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 14808 | `pauses a goal turn Codex starts on a resumed thread whose response is %s`                                  | D    | excluded | 既有排除范围或 T3 专属运行/项目能力；不将其作为 timeline 等价证明                                 |
| 15039 | `answers without waiting for late paths or borrowing another item's paths`                                  | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 15083 | `matches file paths to items approved out of order`                                                         | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 15125 | `keeps every path of a completed multi-file patch`                                                          | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 15181 | `gives empty added and deleted files no hunk in a multi-file patch`                                         | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 15228 | `shows what an approval grants apart from the reason the model gave`                                        | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 15342 | `classifies permission requests that only list sandbox entries`                                             | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 15411 | `translates inputImage data URLs into image blocks the work log can serve`                                  | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |
| 15438 | `stops an app-server that ignores SIGTERM within its kill deadline`                                         | D    | adapted  | 替换 Effect/replay harness，保留原始入站帧、事件/生命周期断言                                     |

#### `scripts/scenarios/replay-turn-streams.e2e.ts`

| 行  | 原名 / 拟目标测试名                                                   | 目标 | 分类    | 理由                                                  |
| --- | --------------------------------------------------------------------- | ---- | ------- | ----------------------------------------------------- |
| 5   | `A replayed turn streams a reply, shows its tool calls, and finishes` | E    | adapted | 接入真实生产组件；保留流式/终态并补工具及公开摘要断言 |

#### fixture 与现有测试的边界

- `testkit/fixtures/web_search/codex_transcript.ndjson` → `packages/ai/src/server/local-agent/__fixtures__/`：adapted（保留原始入站字节与顺序，仅调整握手）；multi_turn 的 codex/claude/pi 同类目标，跨 provider 各自验证能力，不伪造缺失 summary。
- `CodexAdapterV2.test.ts:7362` 的公开 reasoning 内联 replay → D：adapted；本轮只执行上节的边界探针，不导入 fixture、不执行原测试。
- fixture 目录其余资产：blocked（按对应 provider/场景筛选，尚未逐资产运行；不可把整个目录标成 adopted）。P1 须保存所有实际采用资产的 hash、MIT/provenance 与第三方内容审核结果。
- 已有 `codex-driver.spec.ts`、`local-agent-runtime.spec.ts`、`useAssistantStream.spec.ts`、`agentActivity.spec.ts`、`AIActivityTimeline.spec.ts` 是目标宿主；P0 未重跑其生产测试，也未声称等价。仅文档变更，格式与 docs/governance 检查结果记录于 PR；完整 oracle 和安装版验收保持 blocked。

## P1 b5 execution evidence — incomplete import

MemoFlow base: `61bbbc0196a02cacdf1cd8d2ae4be8e43df584b1`, branch `test/1165-p1-parity-b5`. Upstream fetch succeeded; detached HEAD is `59c38681cac474c9e627559c501ee8d7d59e6ed5`. No production code changed. P0's per-case classifications above remain proposed mappings unless execution is explicitly recorded below; they must not be read as completed P1 adoption.

| Original path / case                                                                                                                              | Target                                                                    | Classification / execution                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.test.ts`: `retains Codex reasoning parts when the turn is %s` (completed / interrupted) | `packages/ai/src/server/local-agent/codex-driver.spec.ts`, same case name | adapted public replay subset; **2 failed** on MemoFlow; original upstream **2 passed**. Part identity and full ordinal parity remain incomplete. Raw content assertions explicitly excluded by privacy boundary. |
| `apps/web/src/components/chat/MessagesTimeline.logic.test.ts`: `folds settled-turn commentary and work behind a Worked-for row`                   | parity `expected/` capture, original name in JSON                         | upstream passed; MemoFlow translation incomplete, not adopted                                                                                                                                                    |
| Same path: `folds the first assistant message and settled work before the terminal response`                                                      | parity `expected/` capture                                                | upstream passed; MemoFlow translation incomplete, not adopted                                                                                                                                                    |
| Same path: `carries the latest thought on the live row while a later tool runs`                                                                   | parity `expected/` capture                                                | upstream passed; MemoFlow translation incomplete, not adopted                                                                                                                                                    |
| Same path: `splits a settled turn's work at each steer and keeps the total time on top`                                                           | parity `expected/` capture                                                | upstream passed; MemoFlow translation incomplete, not adopted                                                                                                                                                    |

Independent upstream execution: original logic + active-tools files **137 passed** (single worker). Instrumented original adapter reasoning selection **2 passed / 246 unselected**; instrumented original four projection cases **4 passed / 127 unselected**. These overlap the original runs and must not be summed as unique tests. Original browser execution initially failed before test collection because Playwright headless shell revision 1248 was missing; installation was then attempted. Browser translation and Electron replay are not delivered by this slice.

First actual MemoFlow difference: completed `thought` produces one `Final summary one\n\nSummary two` item instead of two public summary parts. Interrupted replay produces `Summary oneSummary two` with `inProgress` instead of two `interrupted` parts. These are semantic assertion failures after real child-process transport, not import/setup failures. No production fix or weakened expected value is included.

Commands, provenance rules, export privacy boundary and current comparator limits are in `packages/ai-ui/tests/t3-parity/UPSTREAM.md`. `pnpm exec vitest run --config packages/ai-ui/vitest.config.ts packages/ai-ui/tests/t3-parity/adapters/compare.test.mjs --maxWorkers=1` passed **4/4**: deliberately corrupted fold label, ordinal, summary part identity and tool label were each rejected. This verifies the comparator only; production mutation coverage remains incomplete.

P1 remains **incomplete**: the rest of the P0 case inventory has not been translated/executed against MemoFlow; complete adopted/adapted/equivalent/excluded/blocked statistics cannot yet be claimed. Original recorded fixture NDJSON, full cross-end semantic normalization, Vue behavior/geometry/Unicode preview coverage, runtime persistence replay and desktop harness integration are outstanding. No missing implementation is declared a business difference, and these omissions are not external blockers. Do not advance P2–P4 or merge this as complete P1 acceptance evidence.

Post-push checks for this slice: formatter and style guard passed. `pnpm check:changed --parallel=2` still started three tasks concurrently because its script also supplies `--parallel=3`; it was stopped with exit 130 to respect the workstation limit (70 tasks had succeeded, 39 cached). This is not a passed check. Browser installation timed out downloading revision 1248, then was stopped; browser oracle remains blocked on that executable. Broad required CI remains authoritative. The two intentional replay failures prevent treating this draft as green acceptance.

### b5 continuation verification

At continuation HEAD `339b7eb0b8d4e10d41bc2a1526d2c31e6f9dc8dc`, all parity assets and both reasoning fixtures were already tracked. The only inherited uncommitted change corrects the test's command discriminator from `command_execution` to the canonical `command`; this restores the ordinal assertion's observation point without changing production code or expected reasoning parts. No matching entry for this existing spec is present in the architecture review registry.

The exact comparator was rerun: 4 passed (fold, ordinal, summaryIndex and tool label corruption). These remain comparator mutations, not production mutation evidence. The focused MemoFlow rerun was blocked by the shared nonblocking heavy-check lock (exit 1 before Vitest started); prior 2 red replay cases remain the last actual baseline, not a new run. Upstream checkout HEAD was independently reverified at the pinned SHA. Oracle exports were not regenerated during this continuation. All unimplemented translations and production mutations listed above remain incomplete; this continuation does not satisfy full P1 acceptance.

Governance follow-up: the first `memoflow:governance-check` failed because the new comparator test had no primary collector and the generated inventory was stale. It is now collected by the existing ai-ui Vitest configuration, with the target command unchanged; its external reasoning golden is included in Nx cache inputs. After this correction, the comparator passed 4/4 under Vitest, all 24 inventory tests passed, architecture metadata had zero errors, and target governance passed. The generated inventory records exactly one ai-ui Vitest owner. This resolves the observed ownership failures; it does not change the incomplete P1 acceptance status or the intentionally red driver baseline.
