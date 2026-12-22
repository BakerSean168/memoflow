---
tags:
  - architecture
  - ai
  - port-map
  - t3code
description: MemoFlow 通用 Agent Chat 与 T3 Code 的行为对齐基线、缺陷复现与 native/runtime/contract/persistence 映射
created: 2026-11-30T00:00:00+08:00
updated: 2026-12-16T00:00:00+08:00
---

# AI Chat × T3 Code 行为映射（基线冻结）

## Desktop 业务引用

构建时，MemoFlow 的 Vite 插件按固定版本源码接入 T3 的新草稿、附件、提及、普通消息发送和历史消息。子模块保持原样。新建空白草稿只取当前窗口可见且已确认标题归属的目标或任务详情。已保存的草稿保留自己的引用。输入 @ 可选标签页，输入关键词可搜索目标、任务、日程和有稳定文档 ID 的笔记。笔记在 Obsidian 打开，工作区列表不代表正在查看某篇笔记。

聊天视图的独立 preload 只提供查询当前对象、搜索、重新校验和回跳。主进程检查调用框架、窗口、Profile 代次及当前身份。普通消息附带可见的 MemoFlow references 文本，字段限于类型、ID、显示名和来源。失效或改名会阻止发送。详情和写入仍由 T3 业务工具各自授权。`workspace_get_active_tab` 与 `workspace_list_tabs` 仅供当前本机环境、当前可见聊天线程按需调用。每次先请求确认，再从关联窗口获取目标或任务标识，按各自读取权限从本地业务库取标题，最多返回 30 项。标签页快照与发送时的引用相互独立。

## 历史基线

> **现状（2026-12，#1775 `ae0b6e813`）：** 本文大量路径指向 `packages/ai/src/server/t3-engine/**`、`packages/ai-ui/tests/t3-parity/**`（`byoa-sources.json`、`provenance.json`、`UPSTREAM.md`、`byoa-drift.mjs`）与旧 `handoff-budget.ts` / `native-handoff.ts` / `native-session-transition.ts`，这些文件均已随旧引擎与旧测试退役删除；`packages/ai-ui/src/t3-parity/UPSTREAM.md` 仍在，但 `packages/ai-ui/tests/t3-parity/` 目录已不存在。Desktop 现在由原生 T3 承载聊天与 Provider 设置（`apps/desktop/src/main/runtime/t3-profile.ts`），C01–C06 的对照保留为历史基线，不再对应可运行代码或可执行测试。
>
> #1718 已将 Desktop 聊天与提供商设置切换到原生 T3 Code。下文保留移植前的对照基线，旧引擎路径和测试仅对应当时的提交。
>
> 本页是 #1129 母单与 #1150 验收补缺单的**基线证据**，不是实施计划。它固定审查 SHA、记录四个用户可见问题的复现机制、给出全层映射状态，并说明旧历史与其他 provider 的降级口径。实施批次与验收清单仍由 GitHub Issue 持有。
>
> 状态口径只有五种：**已等价**（有代码/测试证据，行为一致）、**已确认缺陷**（源码可复现，不依赖运行）、**待实测**（静态不可判定，须真实事件或截图）、**业务差异**（有意保留的 MemoFlow 业务）、**已裁定排除**（用户明确不做）。本单不把未实测项预判为失败。

## 会话内查找与待发消息

下列交互基于 T3 Code `e783df705`。原 C01–C06 对照保留其当时的版本。对照 [f2cb0959 到 ffbbc5dfd 的源码变化](https://github.com/pingdotgg/t3code/compare/f2cb0959d8b78014f3f003d84b206569dbb4af05...ffbbc5dfdd13054f3c5f4b0fd336693324b56d64) 时，需区分以下边界。

- [ContextHandoffService.ts](https://github.com/pingdotgg/t3code/blob/ffbbc5dfdd13054f3c5f4b0fd336693324b56d64/apps/server/src/orchestration-v2/ContextHandoffService.ts) 新增按页倒读父会话的 `readSideChatDigest`。[Orchestrator.ts](https://github.com/pingdotgg/t3code/blob/ffbbc5dfdd13054f3c5f4b0fd336693324b56d64/apps/server/src/orchestration-v2/Orchestrator.ts) 将其接到旁支会话。MemoFlow 的同聊天 Agent 切换继续使用 [可分享正文选择](../../packages/ai-ui/src/composables/visibleHandoff.ts)，没有将父会话的工具输出并入交接。
- [ChatComposer.tsx](https://github.com/pingdotgg/t3code/blob/ffbbc5dfdd13054f3c5f4b0fd336693324b56d64/apps/web/src/components/chat/ChatComposer.tsx) 的旁支引用跳转、执行行跨线程标题订阅以及 [MessagesTimeline.logic.ts](https://github.com/pingdotgg/t3code/blob/ffbbc5dfdd13054f3c5f4b0fd336693324b56d64/apps/web/src/components/chat/MessagesTimeline.logic.ts) 的 `home-widget` 行依赖上游线程和组件协议。MemoFlow 的本地时间线没有这些事件类型。

### 当前交互

[会话侧栏](../../packages/app-vue/src/layouts/shell/ConversationSidebar.vue) 用上游 [threadTitleMatchesQuery](https://github.com/pingdotgg/t3code/blob/e783df705d01577366c19e6bb2743c1386b07261/packages/client-runtime/src/state/threadSearch.ts) 筛选已载入的活动会话标题。[字符串处理函数](../../packages/app-vue/src/layouts/shell/thread-title-search.ts) 和[上游测试用例](../../packages/app-vue/src/layouts/shell/ConversationSidebar.spec.ts)一并移植。普通查询允许词语分散或调换顺序，双引号限定连续短语，拉丁字母忽略重音。归档搜索仍由独立分页接口处理。

会话内查找使用 T3 Code [threadSearch.ts](https://github.com/pingdotgg/t3code/blob/e783df705d01577366c19e6bb2743c1386b07261/packages/shared/src/threadSearch.ts) 和 [threadFindBlockTags.ts](https://github.com/pingdotgg/t3code/blob/e783df705d01577366c19e6bb2743c1386b07261/packages/shared/src/threadFindBlockTags.ts) 的原始算法。计数和高亮共用匹配规则，保留原文偏移，允许跨行内标记匹配，段落之间不拼接。Vue 对接了 [threadFindHighlights.ts](https://github.com/pingdotgg/t3code/blob/e783df705d01577366c19e6bb2743c1386b07261/apps/web/src/components/chat/threadFindHighlights.ts) 的 DOM 范围计算和 [threadFindPosition.ts](https://github.com/pingdotgg/t3code/blob/e783df705d01577366c19e6bb2743c1386b07261/apps/web/src/components/chat/threadFindPosition.ts) 的可见位置读取。查找从视口开始，流式刷新按行 ID 和行内命中序号保持当前位置。

长消息按 [TimelineUserMessageRow.tsx](https://github.com/pingdotgg/t3code/blob/e783df705d01577366c19e6bb2743c1386b07261/apps/web/src/components/chat/TimelineUserMessageRow.tsx) 的 `beforematch` 机制展开被折叠的当前命中。关闭查找时还原自动展开的长消息。工具行与检索共用本地化的可见标签，不检索审批卡的内容。桌面本地 Agent 首次加载最近 500 条消息。在查找框输入关键词后，按会话内严格递增的创建时间向前分页，沿用 [ThreadFind.ts](https://github.com/pingdotgg/t3code/blob/1019012e50d385922e5ee283c3bf8611583d109c/apps/server/src/orchestration-v2/ThreadFind.ts) 的 `countSegments` 和 `selectMatch`。Vue 按渲染后的 Markdown 和工具标签计数，只在定位旧命中时展示其附近的行。旧页不回读附件预览，不合入发送、交接或审批使用的时间线。关闭查找、切换对话或身份后丢弃旧结果。内置运行时仍查找已载入内容。T3 在宿主读取投影并缓存扫描，MemoFlow 通过桌面 IPC 取页，由渲染进程计算可见文字。

[QueuedRunsControl.vue](../../packages/ai-ui/src/components/QueuedRunsControl.vue) 沿用[上游队列控件](https://github.com/pingdotgg/t3code/blob/e783df705d01577366c19e6bb2743c1386b07261/apps/web/src/components/chat/QueuedRunsControl.tsx)的折叠规则。超过三条时先显示前两条，向下移动折叠边界上的消息会展开列表。空输入框内按 `Alt+↑` 可取回最后一条待发消息。沿用 [queuedRunEdit.ts](https://github.com/pingdotgg/t3code/blob/e783df705d01577366c19e6bb2743c1386b07261/packages/client-runtime/src/queuedRunEdit.ts) 的提问保护。问题待回答或正在提交时暂停取回，取得队列锁后重新检查。编辑仍由本地队列将纯文本移回草稿，未实现宿主侧运行中转向或后台投递。

## f2cb0959对照：会话 C01–C06

T3 Code 固定于 `f2cb0959d8b78014f3f003d84b206569dbb4af05`；MemoFlow 已落地证据锚定 `d52328dc487bd757d37082a77ecf2dd24e950a00`。旧来源清单及其 Git blob 保留为原批次证据；下表是新版本源码对照，不是哈希更新，也不代表文件逐字相同。单测/离线 UI 验证和平台实测分列；未使用真实账号。

| 编号         | 上游来源                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | MemoFlow 实现及证据                                                                                                                                                                                                                                                                                                                                                                                                                                                | 保留差异                                                                                                                                                                                                                                                            |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C01          | [ChatComposer.tsx](https://github.com/pingdotgg/t3code/blob/f2cb0959d8b78014f3f003d84b206569dbb4af05/apps/web/src/components/chat/ChatComposer.tsx)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | [newSessionSelection.ts](../../packages/ai-ui/src/composables/newSessionSelection.ts)、[AIComposerControls.vue](../../packages/ai-ui/src/components/AIComposerControls.vue)；[AIComposerControls.spec.ts](../../packages/ai-ui/src/components/AIComposerControls.spec.ts)                                                                                                                                                                                          | Vue 交互翻译；保持本地 Provider 可用性约束                                                                                                                                                                                                                          |
| C02          | [ProviderSessionTransitionPolicy.ts](https://github.com/pingdotgg/t3code/blob/f2cb0959d8b78014f3f003d84b206569dbb4af05/apps/server/src/orchestration-v2/ProviderSessionTransitionPolicy.ts)、[ProviderSwitchService.ts](https://github.com/pingdotgg/t3code/blob/f2cb0959d8b78014f3f003d84b206569dbb4af05/apps/server/src/orchestration-v2/ProviderSwitchService.ts)                                                                                                                                                                                                                                                                                                                                                                                                                                                 | [native-session-transition.ts](../../packages/ai/src/server/t3-engine/native-session-transition.ts)、[local-agent.repository.ts](../../packages/ai/src/server/infrastructure/adapters/powersync/local-agent.repository.ts)；[conversation-switch.spec.ts](../../packages/ai/src/server/t3-engine/conversation-switch.spec.ts)                                                                                                                                      | 同聊天切换。兼容的 Codex 或 Claude 实例自动续接原生会话                                                                                                                                                                                                             |
| C03          | [ContextHandoffService.ts](https://github.com/pingdotgg/t3code/blob/f2cb0959d8b78014f3f003d84b206569dbb4af05/apps/server/src/orchestration-v2/ContextHandoffService.ts)、[ContextHandoffDelivery.ts](https://github.com/pingdotgg/t3code/blob/f2cb0959d8b78014f3f003d84b206569dbb4af05/apps/server/src/orchestration-v2/ContextHandoffDelivery.ts)                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | [visibleHandoff.ts](../../packages/ai-ui/src/composables/visibleHandoff.ts)、[native-handoff.ts](../../packages/ai/src/server/t3-engine/native-handoff.ts)、[handoff-budget.ts](../../packages/ai-contracts/src/handoff-budget.ts)；[useComposerModelSelection.switch.spec.ts](../../packages/ai-ui/src/composables/useComposerModelSelection.switch.spec.ts)、[conversation-switch.spec.ts](../../packages/ai/src/server/t3-engine/conversation-switch.spec.ts)   | #1604/#1621 已合并：一次显式共享，预算有界，只取可见内容；非持续交接账本，不宣称自动传送完整会话                                                                                                                                                                    |
| C04          | [threadStream.ts](https://github.com/pingdotgg/t3code/blob/f2cb0959d8b78014f3f003d84b206569dbb4af05/packages/client-runtime/src/state/threadStream.ts)、[ThreadSettlementService.ts](https://github.com/pingdotgg/t3code/blob/f2cb0959d8b78014f3f003d84b206569dbb4af05/apps/server/src/orchestration-v2/ThreadSettlementService.ts)、[QueuedRunOrder.ts](https://github.com/pingdotgg/t3code/blob/f2cb0959d8b78014f3f003d84b206569dbb4af05/apps/server/src/orchestration-v2/QueuedRunOrder.ts)、[Orchestrator.ts](https://github.com/pingdotgg/t3code/blob/f2cb0959d8b78014f3f003d84b206569dbb4af05/apps/server/src/orchestration-v2/Orchestrator.ts)、[QueuedRunsControl.tsx](https://github.com/pingdotgg/t3code/blob/f2cb0959d8b78014f3f003d84b206569dbb4af05/apps/web/src/components/chat/QueuedRunsControl.tsx) | [useConversationProjection.ts](../../packages/ai-ui/src/composables/useConversationProjection.ts)、[useQueuedTurn.ts](../../packages/ai-ui/src/composables/useQueuedTurn.ts)；[useAIChatSession.spec.ts](../../packages/ai-ui/src/composables/useAIChatSession.spec.ts)、[useAssistantStream.spec.ts](../../packages/ai-ui/src/composables/useAssistantStream.spec.ts)；#1627 已合并（`d52328dc`）；现有会话生命周期及流式控制测试                                 | 停止/观察是有限只读轮询（#1618），非基于序号的实时订阅。T3 有宿主调度、操控、通知与委派完成通道；本地最多 8 条普通纯文本；仅收到确认完成且绑定仍精确匹配时按 FIFO 继续。挂起项目须移回草稿并手动发送，不发送附件、不抢占正在执行的轮次，不是宿主持久化多轮 steering |
| C04 附：归档 | [ArchivedThreadsPanel.tsx](https://github.com/pingdotgg/t3code/blob/f2cb0959d8b78014f3f003d84b206569dbb4af05/apps/web/src/components/settings/ArchivedThreadsPanel.tsx)、[archivedThreads.ts](https://github.com/pingdotgg/t3code/blob/f2cb0959d8b78014f3f003d84b206569dbb4af05/packages/client-runtime/src/state/archivedThreads.ts)、[threadSearch.ts](https://github.com/pingdotgg/t3code/blob/f2cb0959d8b78014f3f003d84b206569dbb4af05/packages/client-runtime/src/state/threadSearch.ts)                                                                                                                                                                                                                                                                                                                        | [ConversationSidebar.vue](../../packages/app-vue/src/layouts/shell/ConversationSidebar.vue)、[useConversationProjection.ts](../../packages/ai-ui/src/composables/useConversationProjection.ts)、[local-agent.repository.ts](../../packages/ai/src/server/infrastructure/adapters/powersync/local-agent.repository.ts)；#1613 分页已合并，#1623 标题检索已合并（`d47286c1`）；SQLite 合成回归覆盖超过一千条记录                                                     | Web 内置与 Desktop 支持按拥有者做区分大小写的字面标题检索；不是全会话正文搜索。CI 通过，未单独实测线上 Postgres 或生产环境                                                                                                                                          |
| C05          | [MessagesTimeline.logic.ts](https://github.com/pingdotgg/t3code/blob/f2cb0959d8b78014f3f003d84b206569dbb4af05/apps/web/src/components/chat/MessagesTimeline.logic.ts)、[TimelineWorkEntryRow.tsx](https://github.com/pingdotgg/t3code/blob/f2cb0959d8b78014f3f003d84b206569dbb4af05/apps/web/src/components/chat/TimelineWorkEntryRow.tsx)、[ZoomableImage.tsx](https://github.com/pingdotgg/t3code/blob/f2cb0959d8b78014f3f003d84b206569dbb4af05/apps/web/src/components/chat/ZoomableImage.tsx)                                                                                                                                                                                                                                                                                                                    | [messages-timeline.logic.ts](../../packages/ai-ui/src/t3-parity/messages-timeline.logic.ts)、[AIWorkEntryRow.vue](../../packages/ai-ui/src/components/AIWorkEntryRow.vue)、[ZoomableImage.vue](../../packages/ai-ui/src/components/ZoomableImage.vue)；[AIActivityTimeline.spec.ts](../../packages/ai-ui/src/components/AIActivityTimeline.spec.ts)、[trace-differential.spec.ts](../../packages/ai/src/server/t3-engine/provider-core/trace-differential.spec.ts) | 仅局部纯投影是历史版本直接移植。图库 #1607 真实离线 Chromium：fit / 2× / 8×、拖动、箭头、焦点、Esc；#1614 未知数量及截断通过合成协议/DTO/UI。未加入 T3 按需原始工具输出；DSH 仅列表元数据                                                                           |
| C06          | 工作树、仓库、checkpoint、rollback 与 PR 研发工作流                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | 无 MemoFlow 通用聊天等价项                                                                                                                                                                                                                                                                                                                                                                                                                                         | 明确排除，不视为遗漏                                                                                                                                                                                                                                                |

审批卡参考 [TimelinePendingApprovalRow.tsx](https://github.com/pingdotgg/t3code/blob/f2cb0959d8b78014f3f003d84b206569dbb4af05/apps/web/src/components/chat/TimelinePendingApprovalRow.tsx) / [ComposerPendingApprovalActions.tsx](https://github.com/pingdotgg/t3code/blob/f2cb0959d8b78014f3f003d84b206569dbb4af05/apps/web/src/components/chat/ComposerPendingApprovalActions.tsx)。MemoFlow [AILocalRequestCard.vue](../../packages/ai-ui/src/components/AILocalRequestCard.vue) 不把首选业务长期授权当作通用 native 授权；原生驱动仍按支持范围处理，未引入额外快捷键或 scope。

## BYOA：同一聊天里的切换与交接

本节比较 T3 `b17391fba7d08dd349073d84ef5a8473b03464de` 与 MemoFlow 主干 `b90d0a5fc1c0669ab8479021847f51017af845c5`。T3 路径、符号、Git blob 和本地测试当时见来源清单 `packages/ai-ui/tests/t3-parity/byoa-sources.json` 的 `chat` 组（**现状：已删除**），[离线核对方法](./ai-provider-t3-mapping.md)与 Provider 共用。代码、合成测试和真实运行是不同证据。

### C01–C06 实现及验证边界

| 编号                   | 已合并的 MemoFlow 职责与证据                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | 差异或未完成边界                                                                                                                                                                                                                                                                                                                                       |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| C01 新会话与选择       | #1550 `4e100003`：`newSessionSelection.ts` 和 `AIComposerControls.vue` 保留不可用的显式选择，并跳过键盘无法提交的目标。见 `useComposerModelSelection.new-session.spec.ts` 和 `AIComposerControls.spec.ts`                                                                                                                                                                                                                                                                                             | 不偷偷改用另一个 Agent；不重做侧栏，也未宣称所有驱动/UI 操作已实机逐项等价。                                                                                                                                                                                                                                                                           |
| C02 同聊切换与原生续接 | #1508 `7b530f2e`、#1557 `89739bdf`：对应 T3 `provider.switch` 和 `decideProviderSessionTransition`。`useComposerModelSelection.ts` 等宿主确认；`LocalAgentRepository.switchConversation` 保留聊天 ID/条目，`nativeSessionTransition` 按实例、启动配置和账号绑定区分 fresh/continue/reject。见 `conversation-switch.spec.ts`                                                                                                                                                                           | 直接切换时沿用 T3 的同驱动、同续接身份判断。兼容时自动续接原生上下文，不重复交接正文。配置不兼容时按预算交接可见正文。「审阅或跳过」始终新建目标会话。仅支持 Codex 或 Claude，要求启动配置相同且有账号绑定，驱动在恢复前复核账号。续接不能同时交接选中正文。活动回合、待答交互或待交接时禁止续接。                                                     |
| C03 上下文交接回执     | #1508、#1527 `86ee83a8`：`HandoffSelectionSchema` 仅以本地历史页大小限制候选条数，按 [T3 的序列化成本和优先级](../../packages/ai/src/server/t3-engine/handoff-budget.ts) 选取完整条目；`selectedHandoffItems` 复核选中正文摘要；`handoffForTurn` 重验目标；`buildContextHandoff` 使用共享 64,000 字节预算的剩余部分。`recordHandoff` 以授权标识撤销，完成与纳入结果原子提交。见 `conversation-switch.spec.ts` 和 `useAIChatView.lifecycle.spec.ts`                                                    | 自动切回已验证的原生会话时只交接上次离开后新增的正文，审阅或跳过会清除旧续接记录。自动模式附带工具完成、失败和拒绝次数，不传命令或原始输出。目标回合可用本地 MCP 工具 `memoflow_handoff_read` 分页读取本次已授权但因预算省略的正文，回合结束后失效。无工具桥时只交付预算内的内容。assembled 只是本地纳入，不证明模型阅读；目标或内容变化不发送旧授权。 |
| C04 停止、脱离与下一轮 | #1543 `cbc786a3`：宿主历史 DTO 区分仍在跑与确已中断。#1573 `8205af02`：`useConversationProjection.refreshObservedHistory` 做按 Profile/聊天/运行固定的有界单飞历史查询，每两秒检查一次，最多 30 次或 60 秒，切 Profile/退出/终态丢弃旧结果。测试在 `useAIChatSession.spec.ts`。#1532 `d2b38d4c`、#1562 `5bae55125`：`useQueuedTurn.ts` 显式排一条纯文本，只在同一轮确认完成且重新验证目标、草稿后自动续发；重开时恢复为待审阅草稿。见 `useAIChatView.lifecycle.spec.ts`、`useAssistantStream.spec.ts` | 这是历史读取，不是 T3 的线程订阅恢复、同一原生流接管或再次发送；待审阅草稿不是持久自动队列。失败、取消、目标变化不自动发，不跨 Agent 复用或回放；没有通用暂停／重新执行承诺。                                                                                                                                                                          |
| C05 投影与原生历史     | #1551 `f4d7ffb` 的 `AIActivityTimeline.spec.ts` 把工具展开绑定到精确回放项。Codex 合成原始协议 fixture `codex-native-research-run.ndjson` 经 adapter/runtime/SQLite/重读验证（`local-agent-runtime.spec.ts` 的 P0 research case）。#1566 `31444511` 的 `DshSessionListing` 仅在协议协商支持时按需列当前工作区的会话元数据；`dsh-driver.spec.ts`、`AIConversationSidebar.status.spec.ts` 覆盖无能力及脱敏                                                                                              | DSH 列表不是 transcript 导入，不公开原生会话 ID/供应商正文；Codex 的原始事件验证仅限固定合成 fixture，不代表 DSH 或其他驱动均有等价 trace。原生额度余额、重置时间未获证据，只独立显示观察到的请求限制。                                                                                                                                                |
| C06 代码仓库操作       | **排除**：T3 的 Git 工作树、checkpoint、rollback、PR 能力没有 MemoFlow 通用聊天同构                                                                                                                                                                                                                                                                                                                                                                                                                   | Git 回滚不自动撤回 Goals/Tasks/Knowledge 等真实业务写入。                                                                                                                                                                                                                                                                                              |

**直接移植**的例子仍是 `MessagesTimeline.logic.ts` 的局部纯投影与断言，受 `59c38681` 的 [UPSTREAM](../../packages/ai-ui/src/t3-parity/UPSTREAM.md) 和当时的 provenance 清单约束（`packages/ai-ui/tests/t3-parity/provenance.json` **现状：已删除**）。本节不刷新该哈希，也不把时间线证据扩大到会话恢复或真实账号。

## 固定审查基准

| 对象             | 固定值                                                                                                                   | 说明                                                                                                |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| MemoFlow         | `2949a9a71`（main）                                                                                                      | 本页所有 `packages/…` 行号以此为准                                                                  |
| T3 Code 参照     | `0b42e2e2febf51627d6c150be686c02d26ef2739`（WSL `~/projects/t3code`）                                                    | 只读参照，未 pull、未切分支                                                                         |
| 原生事件形状来源 | `apps/server/src/orchestration-v2/testkit/fixtures/`（注意：**不是** issue 正文写的 `apps/server/src/testkit/fixtures`） | `multi_turn`、`web_search`、`turn_interrupt`、`provider_thread_resume` 的 `codex_transcript.ndjson` |
| 脱敏 fixture     | `packages/ai/src/server/t3-engine/__fixtures__/codex-native-research-run.ndjson`                                         | 确定性构造，非真实调用录制                                                                          |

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
| 契约         | `packages/ai/src/server/t3-engine/drivers/codex/driver.ts:50-60`      | `NativeAgentEvent` 只有 `{ type: 'delta'; content }`，**没有 itemId、turnItem 序号、phase、kind**                                          |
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
| Native lifecycle            | 已确认缺陷 | `server/orchestration-v2/Adapters/CodexAdapterV2.ts:5268-5307`（turnId/itemId coalesce、独立 reasoning summary）、`:5858-5871`、`:6282-6329`（phase 与完成对账去重）、`:4143-4205`（稳定 item ID/ordinal）；`ClaudeAdapterV2.ts`；`testkit/fixtures/*` | `packages/ai/src/server/t3-engine/{codex,claude,pi,acp}-driver.ts`、`local-agent-runtime.ts`                                                                                                                                | 四家 driver 都只 emit 无身份 `delta`；Codex 显式丢弃 `agentMessage/reasoning` 生命周期（codex-driver.ts:450），`phase`/`summary` 不解析；Claude 的 `thinking` 块、Pi 的 reasoning、ACP 的 `agent_thought_chunk` 均被忽略 | `codex-driver.spec.ts` 增加真实帧顺序失败用例；fixture 经 adapter→runtime 断言 item 序号/phase；live provider 抽样        |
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
- 引入 T3 算法时按 MIT 归属登记到 `packages/ai/src/server/t3-engine/THIRD_PARTY_NOTICES.md` 与仓库 `THIRD_PARTY_NOTICES.md`，固定参照 SHA 与文件。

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

文件：`packages/ai/src/server/t3-engine/__fixtures__/codex-native-research-run.ndjson`（49 行）。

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
| `packages/ai/src/server/t3-engine/drivers/codex/driver.ts`    | 文本匿名 delta、工具 activity；忽略 agentMessage/reasoning 生命周期 | item identity/kind/phase/ordinal、公开 summary delta、结构化 detail；仍无 summaryIndex | 268 / 25 |
| `packages/ai/src/server/t3-engine/runtime.ts`                 | content/nativeActivities、run 结算                                  | nativeItemView、upsertRuntimeItem、appendRuntimeItemDelta、item 持久化与事件           | 203 / 11 |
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
const source = fs.readFileSync('packages/ai/src/server/t3-engine/drivers/codex/driver.ts', 'utf8');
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
| D    | `packages/ai/src/server/t3-engine/drivers/codex/driver.spec.ts`；跨 runtime 生命周期同时落 `local-agent-runtime.spec.ts`                      |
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

- `testkit/fixtures/web_search/codex_transcript.ndjson` → `packages/ai/src/server/t3-engine/__fixtures__/`：adapted（保留原始入站字节与顺序，仅调整握手）；multi_turn 的 codex/claude/pi 同类目标，跨 provider 各自验证能力，不伪造缺失 summary。
- `CodexAdapterV2.test.ts:7362` 的公开 reasoning 内联 replay → D：adapted；本轮只执行上节的边界探针，不导入 fixture、不执行原测试。
- fixture 目录其余资产：blocked（按对应 provider/场景筛选，尚未逐资产运行；不可把整个目录标成 adopted）。P1 须保存所有实际采用资产的 hash、MIT/provenance 与第三方内容审核结果。
- 已有 `codex-driver.spec.ts`、`local-agent-runtime.spec.ts`、`useAssistantStream.spec.ts`、`agentActivity.spec.ts`、`AIActivityTimeline.spec.ts` 是目标宿主；P0 未重跑其生产测试，也未声称等价。仅文档变更，格式与 docs/governance 检查结果记录于 PR；完整 oracle 和安装版验收保持 blocked。

## P1 b5 execution evidence — incomplete import

MemoFlow base: `61bbbc0196a02cacdf1cd8d2ae4be8e43df584b1`, branch `test/1165-p1-parity-b5`. Upstream fetch succeeded; detached HEAD is `59c38681cac474c9e627559c501ee8d7d59e6ed5`. No production code changed. P0's per-case classifications above remain proposed mappings unless execution is explicitly recorded below; they must not be read as completed P1 adoption.

| Original path / case                                                                                                                              | Target                                                                          | Classification / execution                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.test.ts`: `retains Codex reasoning parts when the turn is %s` (completed / interrupted) | `packages/ai/src/server/t3-engine/drivers/codex/driver.spec.ts`, same case name | adapted public replay subset; **2 failed** on MemoFlow; original upstream **2 passed**. Part identity and full ordinal parity remain incomplete. Raw content assertions explicitly excluded by privacy boundary. |
| `apps/web/src/components/chat/MessagesTimeline.logic.test.ts`: `folds settled-turn commentary and work behind a Worked-for row`                   | parity `expected/` capture, original name in JSON                               | upstream passed; MemoFlow translation incomplete, not adopted                                                                                                                                                    |
| Same path: `folds the first assistant message and settled work before the terminal response`                                                      | parity `expected/` capture                                                      | upstream passed; MemoFlow translation incomplete, not adopted                                                                                                                                                    |
| Same path: `carries the latest thought on the live row while a later tool runs`                                                                   | parity `expected/` capture                                                      | upstream passed; MemoFlow translation incomplete, not adopted                                                                                                                                                    |
| Same path: `splits a settled turn's work at each steer and keeps the total time on top`                                                           | parity `expected/` capture                                                      | upstream passed; MemoFlow translation incomplete, not adopted                                                                                                                                                    |

Independent upstream execution: original logic + active-tools files **137 passed** (single worker). Instrumented original adapter reasoning selection **2 passed / 246 unselected**; instrumented original four projection cases **4 passed / 127 unselected**. These overlap the original runs and must not be summed as unique tests. Original browser execution initially failed before test collection because Playwright headless shell revision 1248 was missing; installation was then attempted. Browser translation and Electron replay are not delivered by this slice.

First actual MemoFlow difference: completed `thought` produces one `Final summary one\n\nSummary two` item instead of two public summary parts. Interrupted replay produces `Summary oneSummary two` with `inProgress` instead of two `interrupted` parts. These are semantic assertion failures after real child-process transport, not import/setup failures. No production fix or weakened expected value is included.

Commands, provenance rules, export privacy boundary and current comparator limits are in `packages/ai-ui/tests/t3-parity/UPSTREAM.md`. `pnpm exec vitest run --config packages/ai-ui/vitest.config.ts packages/ai-ui/tests/t3-parity/adapters/compare.test.mjs --maxWorkers=1` passed **4/4**: deliberately corrupted fold label, ordinal, summary part identity and tool label were each rejected. This verifies the comparator only; production mutation coverage remains incomplete.

P1 remains **incomplete**: the rest of the P0 case inventory has not been translated/executed against MemoFlow; complete adopted/adapted/equivalent/excluded/blocked statistics cannot yet be claimed. Original recorded fixture NDJSON, full cross-end semantic normalization, Vue behavior/geometry/Unicode preview coverage, runtime persistence replay and desktop harness integration are outstanding. No missing implementation is declared a business difference, and these omissions are not external blockers. Do not advance P2–P4 or merge this as complete P1 acceptance evidence.

Post-push checks for this slice: formatter and style guard passed. `pnpm check:changed --parallel=2` still started three tasks concurrently because its script also supplies `--parallel=3`; it was stopped with exit 130 to respect the workstation limit (70 tasks had succeeded, 39 cached). This is not a passed check. Browser installation timed out downloading revision 1248, then was stopped; browser oracle remains blocked on that executable. Broad required CI remains authoritative. The two intentional replay failures prevent treating this draft as green acceptance.

### b5 continuation verification

At continuation HEAD `339b7eb0b8d4e10d41bc2a1526d2c31e6f9dc8dc`, all parity assets and both reasoning fixtures were already tracked. The only inherited uncommitted change corrects the test's command discriminator from `command_execution` to the canonical `command`; this restores the ordinal assertion's observation point without changing production code or expected reasoning parts. No matching entry for this existing spec is present in the architecture review registry.

The exact comparator was rerun: 4 passed (fold, ordinal, summaryIndex and tool label corruption). These remain comparator mutations, not production mutation evidence. The focused MemoFlow rerun was blocked by the shared nonblocking heavy-check lock (exit 1 before Vitest started); prior 2 red replay cases remain the last actual baseline, not a new run. Upstream checkout HEAD was independently reverified at the pinned SHA. Oracle exports were not regenerated during this continuation. All unimplemented translations and production mutations listed above remain incomplete; this continuation does not satisfy full P1 acceptance.

Governance follow-up: the first `memoflow:governance-check` failed because the new comparator test had no primary collector and the generated inventory was stale. It is now collected by the existing ai-ui Vitest configuration, with the target command unchanged; its external reasoning golden is included in Nx cache inputs. After this correction, the comparator passed 4/4 under Vitest, all 24 inventory tests passed, architecture metadata had zero errors, and target governance passed. The generated inventory records exactly one ai-ui Vitest owner. This resolves the observed ownership failures; it does not change the incomplete P1 acceptance status or the intentionally red driver baseline.

## 七、#1165 P0 补充：旧实现退出与逐符号移植

本节补齐 Issue §0.1/§0.2 的静态账本，承接第六节测试清单，不重新分类或重写原测试表。**只追加文档，未修改生产代码、导入测试或执行独立 oracle；A15–A18 仍 incomplete**。下列去向是 P2/P3 的退出约束，不表示已经退出；真实调用 trace、实际 Electron 构建、独立 review 和差分门禁仍须按 Issue 提供，不以本表替代。

### 7.1 本次证据基准与生产入口

- 起始工作区 `/home/baker/.t3/worktrees/memoflow/memoflow-b7`，起始分支 `feat/1150-p6-katex`、HEAD `b486b17464adeffdcb3c36f9f51340b6a937c999`，工作区干净。
- `git fetch origin main` 后从最新 `origin/main` 创建 `docs/1165-p0-exit-list`，审查基准为 **`61bbbc0196a02cacdf1cd8d2ae4be8e43df584b1`**。本节 MemoFlow 行号只针对该提交，前六节的旧基准不变。
- `git -C ~/projects/t3code status --short` 无输出；`git -C ~/projects/t3code rev-parse HEAD` 为 **`59c38681cac474c9e627559c501ee8d7d59e6ed5`**，无需切换。以下上游符号及测试均来自此 checkout，不读取浮动 main。
- 精确定位补充：本基准历史归一化函数名是 `useConversationProjection.ts:262` 的 **`normalizeChatItem`**，第 6.2 节以 `toChatItem` 描述的是同一职责，此处以实际符号为准。

路径缩写仅用于下表：`A`=`packages/ai-ui/src/composables/agentActivity.ts`；`C`=`packages/ai-ui/src/composables/useConversationProjection.ts`；`S`=`packages/ai-ui/src/composables/useAssistantStream.ts`；`P`=`packages/ai-ui/src/components/AIMessagePanel.vue`；`T`=`packages/ai-ui/src/components/AIActivityTimeline.vue`；`W`=`packages/ai-ui/src/components/AIWorkEntryRow.vue`；`D`=`packages/ai-contracts/src/api/assistant-runtime.dto.ts`；`R`=`packages/ai/src/server/t3-engine/runtime.ts`；`K`=`packages/ai/src/server/t3-engine/drivers/codex/driver.ts`；`H`=`packages/ai/src/server/mastra/runtime/assistant-history.service.ts`；`DB`=`packages/ai/src/server/infrastructure/adapters/powersync/local-agent.repository.ts`。`L/B/D-test/E` 指第 6.4 节的目标测试宿主（D-test 对应原别名 D，避免与 DTO 路径混淆）。

静态生产调用链（由 7.4 的引用检索核实；箭头不是运行过的 trace）：

```text
useAIChatView.ts:212 useAIChatSession
  → useAIChatSession.ts:65 useConversationProjection → C refreshRuntimeHistory/normalizeChatItem → chatTimeline
  → useAssistantStream（live item 更新同一 ChatItem[]）
  → views/AIChatView.vue:140 AIMessagePanel
  → P:844 timelineRows → A:1347 deriveChatTimelineRows
  → buildAssistantTurn → deriveTimelineRowsFromTurn
  → P:288 <AIActivityTimeline :rows="[row]">
  → T:107/154 <AIWorkEntryRow> → W label/detail
```

`P:710/714/716` 的 `findEntries` 还会对同一 timeline 以不同展开集合调用投影，以揭示搜索命中；它不是第二个持久化真相，但必须随同投影迁移。Web 与 Electron 共用此 Vue 层的静态入口；本次未执行两个 surface，不能由此宣称 A16 通过。

### 7.2 旧实现退出清单（Legacy Removal Gate）

共 **26 项**：**P2 删除 8、P3 退役 11、转为边界兼容适配保留 7**。删除/退役均指被替换的职责或分支，不要求机械删除同名文件；组件容器、审批及业务卡不得随旧投影一起删除。每项消费者列都给实际函数/模板证据；无生产消费者也明确记录，不把测试调用算成生产入口。

| ID  | 待退出的分支、函数或字段                                                                                             | 实际生产消费者 / 引用证据                                                                                                                                               | 计划去向与理由                                                                                       | 退出条件                                                                                                 |
| --- | -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| X01 | `C:320` `shape.items.safeParse(...).data`，无效数组整体消失                                                          | `C refreshRuntimeHistory:554` → `normalizeChatItem` → `P timelineRows`；`A deriveTimelineRowsFromTurn:1050` 据此改走 legacy                                             | **P2 删除**静默失败分支；合法旧历史与新契约损坏须区分                                                | 新消息缺失/坏 item 有诊断和显式错误，安全正文可见；负例不进入另一 UI 算法；合法旧历史仍可恢复            |
| X02 | `C:342` 仅 `items?.length` 才挂回，空/缺/坏三种输入趋同                                                              | 同 X01；`A buildAssistantTurn:1189` 又消费该存在性                                                                                                                      | **P2 删除**以数组存在性决定投影的职责                                                                | 来源/能力在边界可判定，空 items 不等于可静默使用旧路径；live/reload 一致                                 |
| X03 | `C:306–331` tool/native activity、reasoning、timing、outcome、receipt、source 的逐字段 `safeParse(...).data`         | `normalizeChatItem` 的 status、records、approval、run timing → `P`；不是所有失败都触发 native 切换，但可能丢状态                                                        | **P2 删除**无诊断丢弃职责，保留解析校验                                                              | 每字段损坏均可定位；坏新数据负例覆盖错误/审批/时间；HTTP/IPC 原有抛错不得弱化                            |
| X04 | `A projectRawItemRecords:636–660` singular/array legacy tools 合并、`.slice(-256)`、共享 `item.createdAt`            | `aggregateTurnRecords:818`、`projectItemRecords:873` → `buildAssistantTurn` / `settledWorkRowsForItem` → `T`                                                            | **P2 删除**UI 内旧格式转换；限长/隐私校验移到边界                                                    | tool/native 历史从边界转成 canonical items；不伪造丢失时序，合法内容不丢                                 |
| X05 | `A projectRawItemRecords:662–677` nativeWork 分支及 `!hasNativeReasoning` unshift、`!hasNativeTools` push 的混合补全 | 同 X04；native 与旧记录在聚合阶段竞争权威                                                                                                                               | **P2 删除**第二套投影选择/补全算法                                                                   | native/legacy/mixed fixture 统一输入同一投影，重复身份去重有 oracle，缺字段不改走旧 UI                   |
| X06 | `A aggregateTurnRecords:812` 按 id 覆盖，再选 ordinal 排序或 reasoning-first/tools-tail256                           | `buildAssistantTurn:1168` → live 行、fold、失败状态                                                                                                                     | **P2 删除**重复排序/分组职责                                                                         | 唯一 canonical ordinal/状态来源；混合 records、重放和历史顺序回归通过                                    |
| X07 | `A deriveTimelineRowsFromTurn:1047–1060` workflowInterruption→空 natives，`item.items?.length` 选择 settled legacy   | `deriveChatTimelineRows:1399` → `P timelineRows/findEntries`                                                                                                            | **P2 删除**按格式选择 UI 算法的分支；保留业务中断可见语义                                            | 中断/旧历史由边界转换，业务卡仍可见；只有一套投影入口                                                    |
| X08 | `A buildAssistantTurn:1189/1205` `hasNativeItems=items.some(...)`，`!hasNativeItems` 才建 live group                 | `deriveTimelineRowsFromTurn:1120` 追加 workRows → `T work-live`                                                                                                         | **P2 删除**turn 级格式开关，避免与 X07 单消息级规则冲突                                              | 同 turn 混合新旧消息的 live/settled/reload 均不漏行；负例和生产 trace 可复查                             |
| X09 | `A settledWorkRowsForItem:896` reasoning 先拆、工具整批聚合、hiddenCount=records.length                              | `deriveTimelineRowsFromTurn:1057` → `T work-toggle/work`                                                                                                                | **P3 退役**按 ChatItem 总数聚合工具的旧分组                                                          | 上游 run/resource/steer 分组测试先迁入，输出与 oracle 相同；旧函数无生产引用                             |
| X10 | `A classifyToolSummaryKind:753` native kind/名称正则计数选组类                                                       | `settledWorkRowsForItem:939` → `T summaryKind` 图标                                                                                                                     | **P3 退役**UI 猜测分类                                                                               | 语义化类型与上游 presentation/group 边界接管，不靠 raw enum 猜测                                         |
| X11 | `A buildAssistantTurn:1209–1230` latest running/last record 与整轮 history group                                     | `deriveTimelineRowsFromTurn` → `T:106 work-live`、`:150 work`                                                                                                           | **P3 退役**旧 latest-tool/live history 算法                                                          | latest thought 与 later tool 同时保留、过期工具不复活、原 active-tools 断言通过                          |
| X12 | `A lastReplyItemId:877`、native 末个非空 text `:1071`、`buildAssistantTurn` hiddenMessageIds/fold                    | `deriveTimelineRowsFromTurn` → `P assistant-message` / `T turn-fold`                                                                                                    | **P3 退役**末条文本即终答及单段折叠规则                                                              | final phase、steer、superseded、interrupted 原断言通过，终答和审批不被隐藏                               |
| X13 | `A nativeTextPartItem:973` / `nativeWorkRow:997` 的逐 item 直接出行                                                  | `deriveTimelineRowsFromTurn:1080/1094` → `P` / `T`                                                                                                                      | **P3 退役**与 legacy 分组并行的 native 展示算法；身份薄适配可重用                                    | canonical items 进入同一 T3 投影；不以“一 item 一 work”代替上游分组                                      |
| X14 | `T workToggleSummary:446` “共 N 次工具调用”，work-toggle/work-live/work 分派与 max-h-56                              | `P:288 rows` → `T:106/119/145` → `W`                                                                                                                                    | **P3 退役**计数标题及旧组展示，保留组件承载职责                                                      | 上游语义标题、组高/展开/滚动断言在生产 renderer 通过                                                     |
| X15 | `T:250–305` `item/turn` 备用 props、自行 derive、四个 local disclosure sets；emitToggle 的本地切换                   | **无生产调用方**：全仓组件引用只见 `P:288 :rows`；测试/Storybook 使用不算生产消费者                                                                                     | **P3 退役**未使用的第二投影入口，不能以示例为兼容理由保留                                            | 示例/测试改用真实 rows 入口，删 props fallback 与本地投影状态；生产引用仍唯一                            |
| X16 | `W label:17` 的无 itemKind 名称/正则动词、reasoning 固定 Thought/Thinking                                            | `T:107/154` 传 entry；native 与 legacy 都走 label                                                                                                                       | **P3 退役**双标签规则，保留本地化边界                                                                | 上游 display/live label、compact thought 及 Unicode/math 测试通过；raw enum 不泄漏                       |
| X17 | `W hasDetail/expanded`、通用状态图标、detail kind 模板                                                               | `T` 两个 `W` 调用点；公开 summary 用 AIMessageContent 展开                                                                                                              | **P3 退役**简化 presentation/disclosure 实现；Vue 容器可保留                                         | 上游 icon/body/预览逻辑移植；详情在 toggle 外，权限/限长边界不放宽                                       |
| X18 | `A projectAgentActivity:680`、`isAgentActive:554` 独立 activity API                                                  | **无生产调用方**：全仓 rg 仅定义（另有 spec 调用）；生产走 deriveChatTimelineRows                                                                                       | **P3 退役**无生产消费者的平行 API                                                                    | 测试改保护 canonical 路径，删无消费者导出；不再保留第二状态投影                                          |
| X19 | `ChatWorkRow` 旧 groupId/hiddenCount/groupedEntries/isExpandedToolGroup 及 `P findEntries` 展开职责                  | `A settledWorkRowsForItem/buildAssistantTurn` 写；`T` 和 `P:710–716 findEntries` 读                                                                                     | **P3 退役**旧行结构/搜索展开适配；同名上游组字段可保留                                               | 搜索能揭示新组/steer fold 的命中，disclosure 身份稳定，旧计数组生产者归零                                |
| X20 | `D:577 toolActivities`、`ChatItem.toolActivities/toolActivity`                                                       | `H readMessages:249–255`、`mastra-ai.runtime.ts:741`、`ordered-memory.shared.ts:21` 写；`S:645–654`、`C`、`A`、`useTimelineScrollAnchoring.contentStartedWork:116` 消费 | **边界兼容适配保留**：Mastra 历史、审批 receipt 与 live tool 协议仍有消费者；singular 仅 UI snapshot | P2 将输入转 canonical items；P3 移除 UI 对旧字段的读取；字段删除另需 API/Mastra 消费者归零，不得先删历史 |
| X21 | `D:578 nativeActivities`、`ChatItem.nativeActivities/nativeActivity`                                                 | `R:1728` 写并持久化；`S:601–612` 写 UI snapshot；`C/A`、滚动锚点 `:119` 读；`DB` 保存完整 DTO                                                                           | **边界兼容适配保留**：旧 native 历史与 activity 协议仍在使用                                         | 新消息由 items 单向派生兼容快照；旧消息只在边界适配；UI 不再按此独立排序/分组，删除须历史/API 迁移证据   |
| X22 | `D:570–572 reasoning/reasoningTruncated`、`ChatItem` 对应字段                                                        | `H messageReasoning/readMessages:250–257`、`S:554–575` 写；`C:331`、`A projectRawItemRecords`、`W` 展示公开摘要                                                         | **边界兼容适配保留**：Mastra/无 item 身份 provider 公开 summary 与截断提示，不含 raw trace           | 兼容 summary 进 canonical item，截断标记保留；新数据不将多个 part 合并成独立 reasoning 权威              |
| X23 | `D content` / `ChatItem.content`，legacy 无身份整段正文                                                              | `DB saveMessage/listMessages`、HTTP/IPC listMessages、`H messageText`、`S`、`P` 正文/复制/搜索                                                                          | **边界兼容适配保留**：并非仅旧投影字段；用户/系统文本及外部 DTO 均依赖                               | assistant 新数据只单向派生兼容正文；旧历史入适配层，不再与 items 竞争终答；不能删除用户正文              |
| X24 | `DB StoredMessageSchema:28` 的完整 DTO + `record_json`                                                               | `saveMessage:332/374` 写、`listMessages:386/403` decode；`R` 与 history API 读写                                                                                        | **边界兼容适配保留**：不存在独立 legacy 表或可直接删除的旧投影列，旧字段在 JSON 内                   | 证明 persist/reopen 不丢历史；边界迁移可诊断，canonical 状态唯一；不清库或修改用户 profile               |
| X25 | `D items` 可选性及 runTiming/approvalReceipt/runOutcome/localAgentSource                                             | `DB`、ai-client HTTP/IPC schema；`C`、`S` 的审批、计时、错误与运行身份                                                                                                  | **边界兼容适配保留**：这些不是旧投影专用字段，真实协议/安全消费者仍需                                | 兼容版本/能力在边界判定；新消息缺/坏 items 显式诊断；审批/失败/计时不得被 fold 隐藏或另建权威            |
| X26 | `useTimelineScrollAnchoring.ts contentStartedWork:96` 的 tool/native singular/array/reasoning 检测                   | `useAIChatSession.ts:372` 安装该滚动控制器；`P` 通过 preserveTimelineDisclosure 使用；不生成时间线行但依赖旧字段判开始工作                                              | **边界兼容适配保留**当前输入：防滚动回归，随后适配 canonical rows/状态                               | P3 将此检测改接唯一 items/rows；展开锚点、流式跟随和切换会话浏览器断言通过后去掉旧字段检测               |

“保留”不是无限期保留旧 UI：X20–X26 允许的是历史/协议/业务边界及必要消费者的适配；**当前代码尚未满足单向派生**。P2/P3 必须给出迁移后的引用搜索、数据流和回归，证明它们不再进入 X04–X19 的第二投影。审批、ask-user、workflow/business interruption 的产品行为继续保留，转换方式与上游范围差异按 Issue §0.1 独立裁定。

### 7.3 实现文件 / 符号补充映射

本表新增 **28 行**实现映射；第 6.4 节所有原测试名、分类与目标宿主仍有效，不复制整张测试表。上游缩写 `M`=`apps/web/src/components/chat/MessagesTimeline.logic.ts`、`WE`=`apps/web/src/components/chat/TimelineWorkEntryRow.logic.ts`、`WG`=`apps/web/src/components/chat/TimelineWorkGroupRows.logic.ts`、`CA`=`apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts`。测试 `logic`/`active`/`browser` 分别为第 6.4 节的 `MessagesTimeline.logic.test.ts` / `MessagesTimeline.active-tools.test.ts` / `MessagesTimeline.browser.test.tsx`；`adapter` 为 `CodexAdapterV2.test.ts`。这些路径均针对固定上游 SHA。

方式表示应如何移植，而非声称已复制。**待替换**表示目标已有非等价职责；**待迁移**表示缺该职责/链路或未建立上游等价证明；本次无“已等价”行。每行验收测试名是精确上游索引（参数化模板也保留），目标测试拟沿用原名；均未在本补充执行。框架无关算法标直接复用，确需接口转换标薄适配，React 视图标等价翻译；隐私、Vue、主题/本地化、provider 能力只在允许边界转换，不能降低其余断言。

| ID  | 上游文件 / 符号 / 原测试索引                                                                                                                                                                                                                                          | 目标文件 / 符号                                                                 | 方式 / 状态       | 实际生产调用方                                                                              | 差异依据、旧实现去向                                                                             | 验收证据指向（待提供）                                                                                                                                                       |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ----------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M01 | `M timelineEntryRunId`、`timelineEntryFoldRunId`、`responseBoundaryRunId`；logic `folds the first assistant message and settled work before the terminal response`                                                                                                    | `A resolveItemRunId/deriveChatTimelineRows`                                     | 薄适配 / 待替换   | `P timelineRows/findEntries` → derive                                                       | MemoFlow ChatItem/run identity 与 T3 entries 不同；适配输入，不另造分组；X07/X08                 | L 同名原断言 + adapter→reload 身份，A04/A09/A15                                                                                                                              |
| M02 | `M deriveTerminalAssistantMessageIds`、`retainedAssistantReplyEntryIds`；logic `retains phase %s ending at %s only when it is a final reply: %s`                                                                                                                      | `A lastReplyItemId`、`deriveTimelineRowsFromTurn terminalTextId`                | 直接复用 / 待替换 | `P` → `A buildAssistantTurn/deriveTimelineRowsFromTurn`                                     | 目标取末条非空，缺 explicit phase/superseded 保护；X12                                           | L 参数矩阵 + completed/interrupted fixture，A05/A08                                                                                                                          |
| M03 | `M deriveTurnFolds`（steerSegments/hiddenEntryIds）及 `deriveTimelineTurnFolds`；logic `splits a settled turn's work at each steer and keeps the total time on top`                                                                                                   | `A buildAssistantTurn foldRow/hiddenMessageIds`                                 | 直接复用 / 待替换 | `P` → `T turn-fold`                                                                         | 目标单 fold，不含 steer segment；X12                                                             | L 原行序/总耗时/分段展开断言，A05/A07/A08                                                                                                                                    |
| M04 | `M deriveTurnFolds` 时间边界 / interrupted label；logic `uses latest-turn timings and the stopped label for an interrupted latest turn`                                                                                                                               | `A computeRunElapsedMs/buildAssistantTurn`、`T foldLabel`                       | 薄适配 / 待替换   | `P` → `T foldLabel/workingLabelAt`                                                          | 暂停时间与时钟为 MemoFlow 边界，不能代替 T3 turn/steer 计时；X12                                 | L 原 stopped/elapsed 断言 + B 按钮几何，A07                                                                                                                                  |
| M05 | `M deriveSupersededAttemptFolds`、`deriveInFlightSteerAnswerIds`；logic `collapses only output from a superseded V2 attempt within the active logical run`                                                                                                            | `A buildAssistantTurn/deriveTimelineRowsFromTurn`（attempt 层待补）             | 薄适配 / 待迁移   | `P timelineRows` 当前无 attempt 投影调用                                                    | 缺 attempt 契约/分段，不得当业务豁免；X12                                                        | L 同名 + phase 模板；先补 P2 identity，A04/A08                                                                                                                               |
| M06 | `M deriveMessagesTimelineRows` work 分组、`expandedWorkGroupRow`；logic `uses the final tool call for mixed work groups when %s`                                                                                                                                      | `A settledWorkRowsForItem/classifyToolSummaryKind`                              | 直接复用 / 待替换 | `A deriveTimelineRowsFromTurn` → `T`                                                        | ChatItem 工具总数/名称正则不等于 run/resource 分组；X09/X10                                      | L 原 mixed 参数表，A05/A06                                                                                                                                                   |
| M07 | `M deriveMessagesTimelineRows` active work、`settleSupersededReasoning`、`liveAnswerPreview`；logic `carries the latest thought on the live row while a later tool runs`                                                                                              | `A aggregateTurnRecords/buildAssistantTurn/shouldShowThinkingRow`               | 直接复用 / 待替换 | `P` → `T work-live/thinking`                                                                | 目标只选 latest record，native 又绕过共享 live 行；X06/X08/X11                                   | L 同名 + active `preserves chronological order and the latest activity, expanded=%s`，A08                                                                                    |
| M08 | `M deriveMessagesTimelineRows isPendingApproval/work exceptions`；browser `keeps concurrent approvals actionable outside collapsed work and restores settled rows`                                                                                                    | `A deriveTimelineRowsFromTurn seenApprovals`、`T approval`                      | 薄适配 / 待替换   | `P onToolDecision` ← `T tool-decision`                                                      | 保留 MemoFlow 权限/业务 owner；不能仅以旧审批卡存在证明并发/fold 等价；X25                       | B 同名 + persist/reopen，A08/A09/A14                                                                                                                                         |
| M09 | `M attachTrailingToolGroupsToAssistant`；logic `folds %i completed activities after the terminal response`                                                                                                                                                            | `A deriveTimelineRowsFromTurn`                                                  | 直接复用 / 待迁移 | `P timelineRows`                                                                            | 目标按 ChatItem 内先 work 后正文，无相同尾组附着规则；X09/X13                                    | L 原终答后工具行序，A05                                                                                                                                                      |
| M10 | `M deriveMessagesTimelineRowsWithState`、`replaceStreamingMessageRows`、`computeStableMessagesTimelineRows`、`sameRowsInput`                                                                                                                                          | `P timelineRows` computed / `A deriveChatTimelineRows`                          | 直接复用 / 待迁移 | `P timelineRows/findEntries`                                                                | 目标每次重算，无同等增量 identity 证明；先保留独立 full derivation oracle                        | L `keeps every row not holding streaming %s text when it changes`、`matches a full derivation when streaming %s text turns blank or completes`，A15                          |
| M11 | `M workEntryDisplayLabel/singleToolCallLabel`；active `labels a $status entry titled $toolTitle as $expected`                                                                                                                                                         | `W label`                                                                       | 薄适配 / 待替换   | `T` → `W`                                                                                   | 结构化 command/search/path 语义与通用名称/动词不同；X16                                          | L/active 原标签断言 + B 可见文本，A06                                                                                                                                        |
| M12 | `M liveWorkEntryLabel`；logic `carries the latest thought on the live row while a later tool runs`                                                                                                                                                                    | `W label`、`T work-live`                                                        | 薄适配 / 待替换   | `A buildAssistantTurn` → `T:107 W`                                                          | 目标没有共享 live thought + tool 的标签逻辑；X11/X16                                             | L 同名 + B 流式实际 DOM，A06/A08                                                                                                                                             |
| M13 | `M workEntryReadOutput/workEntryIsVisibleInGroup`；logic `shows a lone read relative to the workspace`                                                                                                                                                                | `W hasDetail/detail`、`A settledWorkRowsForItem`                                | 薄适配 / 待迁移   | `T` → `W`                                                                                   | 有界 detail DTO 不含全部上游 read output/path；能力缺口需记录，不能展示私有命令/文件；X17        | L 同名及 B `offers no empty details for a file search whose label already shows its pattern`，A06/A14                                                                        |
| M14 | `M resolveWorkGroupScrollIndex/shouldFollowWorkGroupAppend`；browser `only scrolls groups well above the height cap (%i tools)`                                                                                                                                       | `T work` 列表、`useTimelineScrollAnchoring`                                     | 等价翻译 / 待替换 | `P` 滚动控制 + `T` 组列表                                                                   | max-h-56 简化限高不是上游组滚动状态；X14/X26                                                     | B 原高/位置断言 + E 真 renderer，A07/A11                                                                                                                                     |
| M15 | `WE toolGroupSummaryIconName`                                                                                                                                                                                                                                         | `T work-toggle` summaryKind 图标                                                | 薄适配 / 待替换   | `P` → `T work-toggle`                                                                       | 目标只有 search/read/edit/wrench，需对范围内 command 等映射；T3 专用工具须单独裁定；X10/X14      | L `uses the final tool call for mixed work groups when %s` 及原 icon 断言，A06                                                                                               |
| M16 | `WE workToneIcon/workEntryIconName`                                                                                                                                                                                                                                   | `W` 状态图标模板                                                                | 薄适配 / 待替换   | `T:107/154` → `W`                                                                           | 上游 structuredPayload/toolSurface/tone 优先级缺失；X17                                          | logic 原 icon 断言 + B 图标/可访问文本，A06/A14                                                                                                                              |
| M17 | `WE workEntryRawCommand/buildToolCallExpandedBody`；browser `keeps expanded tool output outside the row's toggle button`                                                                                                                                              | `W hasDetail/detail kind` 模板                                                  | 薄适配 / 待替换   | `T` → `W`                                                                                   | 去重 visibleLabel、command/detail/path 的算法待移植；DTO 限长/脱敏必须保持，不照搬 raw 输入；X17 | B 同名 + command/detail 去重，A06/A14                                                                                                                                        |
| M18 | `WE THOUGHT_PREVIEW_SOURCE_MAX_LENGTH/THOUGHT_PREVIEW_MAX_LENGTH/sliceThoughtPreviewSource/thoughtPreviewMarkdown`；browser `keeps formulas while flattening compact reasoning previews: %j`、`does not split a surrogate pair at the reasoning preview source limit` | `W label` / `AIMessageContent`（compact preview 职责待补）                      | 直接复用 / 待迁移 | `T` → `W` 当前固定 Thought 标签、展开 Markdown                                              | 8192 source / 2048 preview、surrogate 与 math flatten 缺失；Markdown 引擎接口薄适配；X16/X17     | B 两原测试同名/完整参数，A06                                                                                                                                                 |
| M19 | `WG formatWorkingTimerNow`                                                                                                                                                                                                                                            | `A formatWorkingTimer/computeRunElapsedMs`、`T workingLabelAt`、`AITickText`    | 薄适配 / 待替换   | `T working` → tick 回调                                                                     | ISO/server-clock → ms/clockOffset；暂停为 MemoFlow 边界，秒取整/无效值要保留上游语义             | B `keeps following a streaming turn after a heading is expanded at the bottom` + 固定时钟比较，A07/A08                                                                       |
| M20 | `MessagesTimeline.tsx` + `TimelineWorkGroupRows.tsx` fold/group disclosure                                                                                                                                                                                            | `P toggleTurn/toggleWorkGroup`、`T` rows 分派                                   | 等价翻译 / 待替换 | `AIChatView` → `P` → `T`                                                                    | 保留 Vue/本地化，去掉 item/turn 本地 derive 和工具总数标题；X14/X15/X19                          | B `keeps the worked-for heading in place when expanded at the bottom` + E，A07/A11/A16                                                                                       |
| M21 | `TimelineWorkEntryRow.tsx` 调用 `WE` helpers（标签/独立详情/预览）                                                                                                                                                                                                    | `W` Vue 组件、`AIMessageContent`                                                | 等价翻译 / 待替换 | `T` → `W`                                                                                   | Vue ref/computed 替 React，布局/交互不因此降低；X16/X17                                          | B tool-output-outside-toggle、compact preview 两用例；真实生产 DOM，A06/A07                                                                                                  |
| M22 | `CA reasoningPartKey/appendReasoning/completeReasoning`；adapter `retains Codex reasoning parts when the turn is %s`                                                                                                                                                  | `K notification/emitItemDelta/describeItem`                                     | 薄适配 / 待替换   | `R` 驱动 stream → nativeItemView → S → A                                                    | 目标 key=itemId、summary join，丢 summaryIndex；只移植公开 summary，不移 raw content；X05/X22    | D-test 同名 completed/interrupted + 第 6.3 节失败探针，A04/A09                                                                                                               |
| M23 | `CA resolveItemOrdinal/resolveItemPosition`（summary flush 前预留位置）                                                                                                                                                                                               | `K ordinalFor`、`R upsertRuntimeItem/appendRuntimeItemDelta`                    | 薄适配 / 待替换   | `K` → `R` → DB/S → `A sortNativeItems`                                                      | item 级 ordinal 缺 part identity；不以到达 UI 的时间重排；X06                                    | D-test reasoning parts + adapter `orders a later provider %s after progress from the same turn`，A04/A09                                                                     |
| M24 | `CA agentMessageDeltas`、`item/agentMessage/delta`、`item/completed` assistant phase/全量结算                                                                                                                                                                         | `K emitItemDelta/describeItem`、`R upsertRuntimeItem`                           | 薄适配 / 待替换   | `R` stream → `S flush/item.completed` → `A`                                                 | 相邻相同 delta 去重与 partial/final 重复需按身份忠实移植，不能只比文字                           | D-test `preserves a final answer that repeats a preceding partial answer (streamed: %s)`、`suppresses a trailing empty final answer after a non-empty final answer`，A04/A05 |
| M25 | `CA item/started,item/completed` 工具 context/状态/结构化内容                                                                                                                                                                                                         | `K notification/describeItem`、`native-item-stream.ts`、`R nativeItemView`      | 薄适配 / 待替换   | `R` → DB/HTTP/IPC → `S` → `A nativeWorkRow`                                                 | 框架从 Effect 适配已有 runtime，不移植第二 runtime；有界公开 detail，X13/X21                     | D-test `terminalizes running command items before turn.terminal on failed turns` + 原工具 fixture，A04/A06/A09                                                               |
| M26 | `CA` terminal reasoning/tools 清理与 late result context；adapter `marks a reply cut off by Stop interrupted (image: %s)`                                                                                                                                             | `K/R` 终态分支、`S` terminal 对账、`A nativeItemState`                          | 薄适配 / 待替换   | `R` → DB + `S` → `P`                                                                        | 父 status 推断 interrupted 不等于 provider item 生命周期；旧快照不得复活；X06/X21                | D-test 同名 + L `does not revive stale in-progress tools before a fresh send has a turn id`，A08/A09                                                                         |
| M27 | `CodexAdapterV2.test.ts` 公开 replay → `MessagesTimeline.logic.test.ts` ordered entries                                                                                                                                                                               | `K/R` → `DB saveMessage/listMessages` → ai-client → `C normalizeChatItem` → `A` | 薄适配 / 待迁移   | DB/native history、`runtime-assistant.ts` HTTP/IPC listMessages → `C refreshRuntimeHistory` | 上游存储/事件模型不同，目标 schema 已传 items，不证明唯一投影；X01–X08/X20–X25                   | D-test + L + B `keeps rows in item order after a reload or thread switch, before any timer runs`，A09/A16/A17                                                                |
| M28 | `scripts/scenarios/replay-turn-streams.e2e.ts`：`A replayed turn streams a reply, shows its tool calls, and finishes`                                                                                                                                                 | `apps/desktop/e2e/` 现有 harness → `AIChatView/P/T/W`                           | 等价翻译 / 待迁移 | 真实 Electron renderer 的聊天入口；本次未运行                                               | 保留 inbound 顺序，仅握手/动态身份/时钟薄适配；补明确 summary/tool 断言，不用 preview 理想 items | E 同名 + Web/Electron live/settled/reload、各 provider trace，A10–A13/A16–A18                                                                                                |

M01–M28 对应的实现先读原始源码和测试，P1 移植测试并保留独立 oracle，P2/P3 再替换；本节没有给新的差异白名单。上游专用 minimap/worktree、子 agent 等既有 excluded/blocked 分类仍见第 6.4 节，不能通过删除这些相关分支的断言来宣称范围内 timeline 全等价。

### 7.4 可复核引用检索与命中摘要

以下在 7.1 的两个固定 checkout 执行。命令使用源码路径，不把本页自引用当生产消费者；`rg` 的定义命中与调用命中分别判断。命中摘要是静态结果，不能替代 A16 的真实运行证据。

```sh
# MemoFlow：投影入口及组件调用（排除 spec/test/story）
rg -n 'deriveChatTimelineRows|deriveTimelineRowsFromTurn|projectAgentActivity|isAgentActive|AIActivityTimeline|AIWorkEntryRow' packages apps --glob '!*.spec.*' --glob '!*.test.*' --glob '!*.stories.*'
rg -n 'useConversationProjection|useAIChatSession|AIMessagePanel|useTimelineScrollAnchoring' packages/ai-ui/src --glob '!*.spec.*' --glob '!*.stories.*'
# 分支与内部符号证据
rg -n 'projectRawItemRecords|aggregateTurnRecords|settledWorkRowsForItem|classifyToolSummaryKind|hasNativeItems|terminalTextId|nativeWorkRow|nativeTextPartItem|safeParse|items\?\.length' packages/ai-ui/src/composables/agentActivity.ts packages/ai-ui/src/composables/useConversationProjection.ts
# 字段生产者、协议和消费链；不搜测试/本文
rg -n 'toolActivity|toolActivities|nativeActivity|nativeActivities|reasoningTruncated' packages/ai-ui/src packages/ai/src/server packages/ai-contracts/src/api/assistant-runtime.dto.ts --glob '!*.spec.*' --glob '!*.test.*' --glob '!*.stories.*'
rg -n 'StoredMessageSchema|saveMessage|listMessages|record_json' packages/ai/src/server/infrastructure/adapters/powersync/local-agent.repository.ts
rg -n 'listMessages|safeParse|parse\(' packages/ai-client/src/runtime-assistant.ts
# T3 固定源码 / 实际视图消费者
rg -n '^export function|^function' ~/projects/t3code/apps/web/src/components/chat/MessagesTimeline.logic.ts
rg -n 'formatWorkingTimerNow|workEntryDisplayLabel|liveWorkEntryLabel|thoughtPreviewMarkdown|buildToolCallExpandedBody|workEntryIconName' ~/projects/t3code/apps/web/src/components/chat/TimelineWorkEntryRow.tsx ~/projects/t3code/apps/web/src/components/chat/TimelineWorkGroupRows.tsx
rg -n 'reasoningPartKey|appendReasoning|completeReasoning|resolveItemOrdinal|resolveItemPosition|item/agentMessage/delta|summaryTextDelta|item/started|item/completed' ~/projects/t3code/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts
```

| 查询域           | 命中摘要 / 可复查调用关系                                                                                                                                                                                                                                          |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 生产投影入口     | `P:710/714/716 findEntries`、`:846 timelineRows` 调 `deriveChatTimelineRows`；`A:1399` 调 `deriveTimelineRowsFromTurn`；`T:290/296` 还有备用 derive。`projectAgentActivity/isAgentActive` 仅 `A:680/554` 定义，没有生产调用                                        |
| Vue 消费者       | `P:288/499` 唯一生产 `AIActivityTimeline` 引用，传 `rows`；`T:107/154/226` 引用 `AIWorkEntryRow`；`AIChatView.vue:140/418` 引用 P，另有 `views/__fixtures__/AIChatViewPreview.vue`（显式排除为生产证据）                                                           |
| 旧记录算法       | `A:818 aggregateTurnRecords`、`:873 projectItemRecords` 调 raw records；`:901/906/908` settled reasoning 拆组递归；`:939` classify；`:1057` legacy settled；`:1094` nativeWorkRow；`:1189/1205` turn any-items 开关                                                |
| 历史解析         | `C:320 items.safeParse.data`、`:342 items?.length`；`:554` history messages → normalizeChatItem；`:600` 赋回 chatTimeline。工具/summary 等 safeParse 同函数；上游坏 DTO 在 ai-client 正常入口会先抛协议错，不能声称本分支必然被用户触发                            |
| 旧字段仍有消费者 | `S:601–612 native`、`:645–654 builtin` 写 live 快照；`R:1728–1736` 写 native 数组；`H:179/206` 保存 receipt 工具、`:248–257` 恢复 tools/reasoning；`ordered-memory.shared.ts:21`、`mastra-ai.runtime.ts:741` 仍写工具；滚动 `contentStartedWork:96–120` 读这些快照 |
| 持久化/传输      | `DB:28/337/374/403` 对完整 DTO 校验、保存/读取 record_json；ai-client `runtime-assistant.ts:172/362 listMessages` 分别 HTTP/IPC；无单独的 legacy timeline DB 列可删                                                                                                |
| 上游视图调用     | `TimelineWorkEntryRow.tsx:394/499/560/677` 消费 display label/icon/body/preview；`TimelineWorkGroupRows.tsx:124/619/670/703` 消费 timer/live label/preview/icon。WG.logic 只导出 timer，分组算法在 M，不能误记到 WG.logic                                          |
| 上游 adapter     | `CA:4367/4377/4391` reasoning part key/append/complete；`:5420–5424` summaryIndex/contentIndex 分流（只允许移植公开 summary）；`:5946/6103` 生命周期 handlers；与 K itemId-only key 的差异已在第 6.3 节探针复现                                                    |

退出后的复核必须复跑这些查询，提交前后命中差异及同源回归：允许边界出现兼容字段，不允许 UI 继续以其生成独立 group/终答/运行状态。每项 X 的关闭都必须附具体提交、目标测试原名/结果及适用生产 trace；本次只完成 P0 静态清单与映射补充，未关闭 #1165 或母单。

### P1 continuation inventory and merge evidence

Merged origin/main while retaining both appended P1 baseline and P0 mapping sections. The notices merged automatically; the port-map conflict was resolved by retaining both additions.

`packages/ai-ui/tests/t3-parity/case-inventory.json` records all 277 source test declarations across the five required files (70 logic, 2 active-tools, 69 browser, 135 adapter, 1 replay), with pinned source hashes, target, classification, reason and result. Parameterized declarations are not expanded execution counts. Two public-summary parameter cases remain failed; all untranslated declarations remain blocked, rather than being waived as product differences. This inventory does not complete their translation.

Comparator negative cases re-run: 4 passed (fold, ordinal, summaryIndex, tool label). These mutate reference structures only, not production implementations. Upstream last verified execution remains 137 logic/active-tools passed and 2 reasoning passed; no new upstream execution is claimed. First baseline divergence remains the merged public summary parts; interrupted summary also remains inProgress. Vue/browser translations, original NDJSON import, production mutation coverage and desktop replay remain incomplete. No production logic or broken mutation code is included.

### P1 known failure registration (#1165)

The completed and interrupted variants of `retains Codex reasoning parts when the turn is %s` execute with Vitest `it.fails.each`. Existing precedent: `packages/app-vue/src/layouts/shell/AppShell.spec.ts` uses `it.fails`. Assertions are unchanged; an unexpected pass fails the test. Known differences: public summary parts merge, and interrupted summaries retain inProgress status. Remove the expected-failure marker with the P2 production correction. This is option (a), not a skip or acceptance of parity. Browser translation, original NDJSON privacy review/import, Desktop replay and production mutation evidence remain incomplete.

### #1165 P2 B：三驱动结构化工具标签

基准：T3 `59c38681cac474c9e627559c501ee8d7d59e6ed5`；MemoFlow 起点
`597652b26fcc7082c1d64602ed0bf03af18df0ed`。
生产调用：`claude-driver.ts`、`pi-driver.ts`、`acp-driver.ts` →
`NativeItemStream.push` → local-agent runtime item 投影。

确认并修复 1 个共享差异：activity 有 label，但 started/completed tool item 无
结构化 detail，导致 item 消费者丢失工具名称。参照上游
`ClaudeAdapterV2.ts` 的 `normalizedClaudeToolName` / `classifyClaudeNativeTool`
和 ACP `AcpAdapterV2.test.ts` 的 toolName/title 断言，薄适配为既有
`NativeItemDetail { kind: 'tool', name }`，保留各驱动已筛选的标签，不复制参数。
原 ordinal、身份、状态及文本分段保持当前行为；这不是完整 F7 验收。

隐私/能力边界（§0.1）：Claude thinking、Pi thinking_delta 不作为公开摘要；
不推断 provider 未给出的 phase/summaryIndex。ACP 只沿用现有安全 kind/裸标识，
不存储可含命令参数的 title。上述为既有边界登记，未新增差异白名单。
ACP agent_thought_chunk 的公开性及失败时 item 结算仍需进一步独立核验，
本切片不声明三驱动全部语义已等价。

验证：临时 `native-item-stream.tmp-verify.spec.ts` 以 Claude Read、Pi read、
ACP search 的 activity 边界输入验证 started/completed detail；修复前 3 failed，
修复后 3 passed，提交前删除。既有 `claude-driver.spec.ts`、`pi-driver.spec.ts`、
`native-rpc-transport-acp.spec.ts` 与临时用例同跑，4 files / 31 tests passed，
`--maxWorkers=2`。ACP 没有独立 acp-driver.spec.ts，其现有覆盖位于 transport spec。
未改既有 spec 或 P1 parity 资产；未运行上游 oracle，完整差分验收仍 incomplete。

### P1 remaining evidence (fourth continuation)

Working baseline: `58369621ff0255beb807b762c0491b5e3e391469`, branch
`test/1165-p1-parity-b5`. Original web_search NDJSON, provenance and driver test
were present before editing. Restored driver baseline command:
`flock -n "$XDG_RUNTIME_DIR/memoflow-heavy.lock" pnpm exec vitest run --config packages/ai/vitest.config.ts packages/ai/src/server/t3-engine/drivers/codex/driver.spec.ts --maxWorkers=1`:
25 passed / 2 expected fail (27); public-summary assertions remain unchanged.

Vue translation of upstream `MessagesTimeline.browser.test.tsx:893`,
`keeps expanded tool output outside the row's toggle button`, uses
`mount` / `trigger` in `AIActivityTimeline.spec.ts`. All upstream DOM assertions
are preserved: expanded state, output text, absence of role-button ancestors,
and aria-controls linkage to the containing detail node. The focused command
`flock -n "$XDG_RUNTIME_DIR/memoflow-heavy.lock" pnpm exec vitest run --config packages/ai-ui/vitest.config.ts packages/ai-ui/src/components/AIActivityTimeline.spec.ts -t 'keeps expanded tool output' --maxWorkers=1`
returned 1 failed / 12 unselected: `expected undefined to be truthy` for
aria-controls (`/tmp/1165-final4-browser-baseline.log`). This new red baseline
is registered with `it.fails`; the two driver expected failures are untouched.
`AIWorkEntryRow.vue` has neither aria-controls nor a matching detail ID.
Production accessibility changes are outside this test-only slice; this is
not an authorized Vue difference or an exclusion.
The previous 36 passed comprised existing component coverage, not all 69
upstream browser declarations. Remaining entries remain blocked, not accepted.

Production mutation evidence (both restored before final verification):

- Tool label: replaced the native item localized name in `AIWorkEntryRow.vue`
  with `BROKEN_TOOL_LABEL`. The component command above produced 2 failed /
  10 passed: `renders native reasoning and structured search items in provider
  order under the fold` and `shows a running native search as visible work
  before the turn settles`. Output: `/tmp/1165-final4-label.log`.
- Summary identity: replaced the reasoning delta item ID with
  `${value.itemId}:summary:0` in `CodexDriver.notification`. The driver command
  above produced 1 failed / 24 passed / 2 expected fail:
  `preserves fixture item identity, phase and order across commentary, search
  and answers`; ordinals became `[0,1,3,4,5,6,7,8]` instead of `[0,1,2,3,4,5,6,7]`.
  Output: `/tmp/1165-final4-summary.log`. This proves identity corruption is
  detected; **it does not prove summaryIndex support**. Production does not
  currently parse summaryIndex, so a mutation of an existing summaryIndex
  branch cannot be performed. The two expected failures continue to expose
  the merged summary baseline. P2 production repair remains required.
- Previous ordinal and fold evidence is retained in
  `/tmp/1165-final3-ordinal.log` (2 failed) and
  `/tmp/1165-final3-fold.log` (6 failed); not rerun.

Desktop replay evidence retained from prior continuation:
`pnpm exec playwright test --config apps/desktop/playwright.config.ts --grep "replayed turn streams a reply, shows its tool calls, and finishes"`.
Complete saved output `/tmp/1165-final2-desktop.log`: `Error: No tests found`.
Conclusion: current harness has no corresponding scenario. This is blocked,
not a Desktop pass. No redundant Desktop run was started.

P1 browser completeness and summaryIndex mutation therefore remain incomplete;
passing unit checks do not establish P1 acceptance. No production changes or
mutation code are included in this slice.

Browser inventory disposition now records 18 excluded T3-specific host surfaces
under existing §5 boundaries (minimap, cross-environment agent previews,
automation prompt presentation, built-in Browser destination, push-hook
approval and HTML-render accordion). Each entry gives its reason; exclusions
are not passes. The remaining 51 are blocked, including the newly translated
red disclosure case. This is not completion of the requested browser port.

Local `pnpm check:changed` was attempted with its temporary Nx parallelism
changed from 3 to 2 (package.json restored afterward). Formatter and style
checks passed. Nx made no progress beyond `Affected criteria defaulted to
--base=main --head=HEAD`; the first run was terminated, then retried with
`NX_DAEMON=false NX_PARALLEL=2` under the shared heavy lock. The second run was
terminated after over two minutes at the same point (exit 130). Full logs:
`/tmp/1165-final4-check.log`, `/tmp/1165-final4-check2.log`. Neither is a passed
check. Neither modified spec has an architecture-review-registry entry;
there is no existing sourceSha256 row to update. No test file was added or
deleted, so no test-file inventory regeneration is needed.

Final focused UI result: 12 passed / 1 expected fail (13); driver result:
25 passed / 2 expected fail (27). The new UI expected failure preserves the
original disclosure assertion; it is not a green equivalence claim.
`NX_DAEMON=false pnpm nx run memoflow:docs-check` passed (1 task succeeded).

## 八、#1165 P3 切片 A：时间线投影逻辑移植（dev 侧）

本节记录 P3 第一刀：只移植 T3 时间线**投影逻辑**及其逻辑测试。该刀当时不接线、不删旧投影；接线与退出见 §九，现行生产组件已改为消费本节产出的 rows。

### 8.1 基准与交付范围

- MemoFlow 基线：`origin/main` `597652b26`（#1167 合并后），分支 `feat/1165-p3-projection-dev`。
- T3 固定参照：`59c38681cac474c9e627559c501ee8d7d59e6ed5`；三个参照文件 sha256 与任务词一致（`d3efc1b3…`、`b8d9895b…`、`dc09273e…`）。
- 新增模块：`packages/ai-ui/src/t3-parity/`
  - `types.ts`：投影读取的 T3 条目/行模型（裁剪到实际字段）。
  - `messages-timeline.logic.ts`：fold、分组、排序、active tools 的逐函数移植的公开门面（目标文件名按仓库 file-naming 治理改为 kebab-case，上游原名 MessagesTimeline.logic.ts）。#1677 Phase 3 已按单一职责把实现拆到同目录 `messages-timeline-*.ts` 子模块（messages/types/entry-predicates/work-labels/row-model/turn-folds/row-assembly/rows/incremental），本文件只保留 re-export，导出面与行为不变。
  - `MessagesTimeline.logic.parity.spec.ts`、`MessagesTimeline.active-tools.parity.spec.ts`：上游逻辑测试。
  - `baseline-trace.parity.spec.ts`：账本基线 research trace 的跨边界检查。
  - `UPSTREAM.md`：固定 SHA、三个源文件 sha256、MIT 许可与移植范围。
- `THIRD_PARTY_NOTICES.md` 增加本次固定 SHA 与模块路径的 MIT 归属。
- 该刀未改 `agentActivity.ts`、`AIActivityTimeline.vue`、`AIWorkEntryRow.vue` 或任何旧投影消费者；组件接线、WorkEntry/WorkGroup 视图与 F1 外观留给后续 P3（已完成，见 §九）。

### 8.2 逐函数映射

行号均为上游 `MessagesTimeline.logic.ts`（固定 SHA）。「直接复用」指控制流、分支条件、排序与输出字段一致；「薄适配」只替换 T3 外部依赖。

| ID  | 上游符号（行）                                                                                                                                 | 目标符号                               | 方式     | 说明                                                                                                    |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------- |
| M29 | `timelineEntryRunId`（82）                                                                                                                     | 同名                                   | 直接复用 | 条目→run 身份。                                                                                         |
| M30 | `workEntryIsActiveTurnActivity`（95）                                                                                                          | 同名                                   | 直接复用 | inProgress 或无状态的 task.progress/tool。                                                              |
| M31 | `workLogEntryIsToolLike` / failure/success/neutral 判定（session-logic）                                                                       | `workLogEntryIsToolLike`、`workEntry*` | 薄适配   | 目标类型无 T3 session-logic 判别器，按同一字段优先级重写；不改调用点。                                  |
| M32 | `workEntryDisplayLabel`（146）、`liveWorkEntryLabel`（239）、`singleToolCallLabel`（104）                                                      | 同名                                   | 薄适配   | 保留 commandless/reasoning/search/read/detail 分支；T3 工具展示目录（M11/M12）未随本刀移植，返回 null。 |
| M33 | `workEntryReadOutput`（210）                                                                                                                   | 同名                                   | 直接复用 | 相对路径拼 workspace root，保留 home/绝对路径。                                                         |
| M34 | `workEntryIsVisibleInGroup`（282）                                                                                                             | 同名                                   | 直接复用 | reasoning 需有文本；中性状态过滤。                                                                      |
| M35 | `resolveWorkGroupScrollIndex`（308）、`shouldFollowWorkGroupAppend`（317）                                                                     | 同名                                   | 直接复用 | 组滚动锚点与追加跟随。                                                                                  |
| M36 | `workGroupId` / `expandedWorkGroupRow` / `viewedImagesRows`（691–718）                                                                         | 同名                                   | 直接复用 | 行 id/group id 形状不变。                                                                               |
| M37 | `resolveAssistantMessageCopyState`（720）                                                                                                      | 同名                                   | 薄适配   | 保留 visible/text 条件；Codex 指令渲染留钩子（本刀恒等），待 Markdown 切片。                            |
| M38 | `deriveTerminalAssistantMessageIds`（737）                                                                                                     | 同名                                   | 直接复用 | 每个响应键最后一条 assistant 才是终答。                                                                 |
| M39 | `retainedAssistantReplyEntryIds`（783）                                                                                                        | 同名                                   | 直接复用 | 仅显式 `final_answer` 或有完成时间的无 phase 回复保留；`DateTime.isLessThan`→`Date.parse`。             |
| M40 | `deriveSupersededAttemptFolds`（838）                                                                                                          | 同名                                   | 直接复用 | 被取代 attempt 的整段折叠及 deferredWorkItemIds。                                                       |
| M41 | `deriveUnsettledRunId`（893）                                                                                                                  | 同名                                   | 直接复用 | running/starting/waiting 视为未结算。                                                                   |
| M42 | `liveSubagentCardEntryIds`（910）                                                                                                              | 同名                                   | 直接复用 | 只按 runId+providerTurnId 分批保留运行中的子 agent 卡。                                                 |
| M43 | `timelineEntryFoldRunId`（939）                                                                                                                | 同名                                   | 直接复用 | system_notice 不折叠；assistant/work/event 的 run 归属。                                                |
| M44 | `timelineEntryIsSteer` / `timelineEntryStartsResponse` / `timelineEntryEnd` / `timelineEntryIsCompaction` / `responseBoundaryRunId`（956–984） | 同名                                   | 直接复用 | steer、响应边界与 compaction 判定；`/compact` 命令消息按上游严格语义（user + 精确文本 + 无附件）。      |
| M45 | `lastResponseBoundaryIndex`（987）                                                                                                             | 同名                                   | 薄适配   | `findLastIndex`→本地倒序循环（包 lib 为 ES2020）。                                                      |
| M46 | `deriveActiveVisualResponseRunIds`（991）                                                                                                      | 同名                                   | 直接复用 | 新 prompt 前的响应仍属活跃视觉区。                                                                      |
| M47 | `timelineEntryFailedItem` / `failedTimelineRunIds` / `itemizedFailedRunIds`（1020–1062）                                                       | 同名                                   | 直接复用 | usage-limit 暂停保留工具组，其余失败逐项展示。                                                          |
| M48 | `deriveTurnFolds`（1064）                                                                                                                      | 同名                                   | 直接复用 | steerSegments、终答后 trailing work、compaction 可见性、interrupted 标签与总耗时。                      |
| M49 | `attachTrailingToolGroupsToAssistant`（1306）                                                                                                  | 同名                                   | 直接复用 | 终答后的工具组把 assistant meta/copy 移到最后。                                                         |
| M50 | `withoutSubagentDelegationRows`（1400）                                                                                                        | 同名                                   | 薄适配   | 无 T3 MCP 委托定义表时保守保留行，不猜测隐藏。                                                          |
| M51 | `settleSupersededReasoning`（1431）                                                                                                            | 同名                                   | 直接复用 | 非末位 inProgress reasoning 结算为 completed（WeakMap 缓存）。                                          |
| M52 | `workShownAsFinalAnswerOnly`（1450）                                                                                                           | 同名                                   | 直接复用 | zen 可见性下的审批/回答/失败/通知保留。                                                                 |
| M53 | `deriveInFlightSteerAnswerIds`（1470）、`liveAnswerPreview`（1491）、`runningSubagentsAtRunTail`（1508）                                       | 同名                                   | 直接复用 | steer 后即时回答、活跃预览、尾部运行子 agent 计数。                                                     |
| M54 | `timelineRowEntries`（1529）、`deriveTimelineTurnFolds`（1577）                                                                                | 同名                                   | 薄适配   | 保留 zen/hideTools/hideReasoning 分支；Resolve 用默认英文解析器。                                       |
| M55 | `deriveMessagesTimelineRows`（1610）                                                                                                           | 同名                                   | 薄适配   | 主循环、work 分组、active work、thinking、fold 插入顺序、assistant meta 与相邻用户消息分组全部保留。    |
| M56 | `attachCreatedThreadSummaries`（2466）                                                                                                         | 同名                                   | 直接复用 | 终答后的 thread_created 摘要行与折叠成员抑制。                                                          |
| M57 | `timelineTurnFoldRunIdsByEntryId`（2529）                                                                                                      | 同名                                   | 直接复用 | 条目→fold 合成 runId。                                                                                  |
| M58 | `replaceStreamingMessageRows` / `isStreamingThoughtUpdate` / `deriveMessagesTimelineRowsWithState`（2560–2748）                                | 同名                                   | 薄适配   | 流式增量替换；`shallow`/`Equal.equals` 换本地结构比较。                                                 |
| M59 | `computeStableMessagesTimelineRows` / `isRowUnchanged`（2750–2924）                                                                            | 同名                                   | 薄适配   | 行身份复用；逐 kind 字段比较保留。                                                                      |
| M60 | `sameRowsInput`（2937）                                                                                                                        | 同名                                   | 直接复用 | 输入浅比较，Set 按内容比较。                                                                            |

未移植（明确排除，不计入本刀完成）：

| 上游符号                                                                           | 去向 / 理由                                                                          |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| minimap 全部函数（296–495）                                                        | 第 6.4 节已裁定 excluded；与时间线投影无关。                                         |
| `worktreeSetup` 插入块（2333–2374）                                                | T3 专属 worktree 能力，第 6.4 节 excluded；MemoFlow 无对应运行宿主。                 |
| `deriveRevertTurnCountByUserMessageId`（1650）                                     | 输入改为可选 `revertTurnCountByUserMessageId` 适配器；回滚来源属 MemoFlow 业务边界。 |
| `handoffRunsSignature`（2926）                                                     | Handoff 不在本刀；无消费者。                                                         |
| `formatWorkingTimerNow`、工具展示目录、`thoughtPreviewMarkdown`（M19/M11/M12/M18） | WorkEntry/WorkGroup 视图切片；本刀只保留纯度投影需要的回退标签。                     |
| Codex 指令渲染、T3 MCP 委托定义、provider compaction 精确解析                      | 属 Markdown/Provider 适配层；本刀以钩子或保守分支处理，不伪造能力。                  |

### 8.3 与上游的允许差异

| 差异                | 处理                                                                                                | 依据                                                    |
| ------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| 条目/行类型         | 只保留投影读取字段；`projectedItem`/`attempt` 仍为可选，缺失即降级                                  | §0.1 接口不同优先薄适配；不引入 T3 Effect/React 全栈    |
| 时间比较            | `effect/DateTime` → `Date.parse` 数值比较                                                           | 框架无关算法等价；无效值语义保持（null/回退）           |
| 结构相等            | `effect/Equal`、`zustand/shallow` → 本地 `shallowEqual`/`entriesEqual`                              | 同上                                                    |
| 本地化              | `gt-react` `m/msg` → 可注入 `MessageResolver`，默认英文模板 + 参数替换                              | Vue/i18n 接线在组件切片；测试使用上游英文标签           |
| ES 版本             | 包 `lib=ES2020`，`replaceAll/at/findLast/findLastIndex` 换等价本地实现                              | 构建目标约束，不改变语义                                |
| 回滚计数            | 由输入 map 提供，不在投影内推导                                                                     | T3 shell 选择器无对应物；X19 退出时再接线               |
| compaction 消息识别 | 与上游一致：user、文本 trim 后严格等于 `/compact`、且无附件；resume age 读 `questionAnswer.idleAge` | R1 已否决前缀匹配与 tag 分支；对应浏览器测试仍 blocked. |
| subagent 委托隐藏   | 无 T3 MCP 工具定义表时保留行                                                                        | 宁可多显示，不按名称猜测隐藏；委托测试仍 blocked        |
| Codex 指令复制      | 保留钩子，当前恒等                                                                                  | Markdown 渲染器属另一映射（M 表）；对应测试未移植       |
| worktree setup      | 不实现                                                                                              | 第 6.4 节 excluded                                      |

### 8.4 测试移植与分类

上游 `MessagesTimeline.logic.test.ts` 共 49 条 adopted 声明（第 6.4 节口径）。本刀移植其中 **10 条声明**（含参数化展开后 13 个用例），其余 adopted 声明保持 deferred，blocked/excluded 原分类不变。`MessagesTimeline.active-tools.test.ts` 的 2 条 adopted 声明全部移植（展开后 6 个用例）。另加 1 个非上游的跨边界基线用例。

| 上游行    | 原测试名                                                                                  | 分类    | 结果    |
| --------- | ----------------------------------------------------------------------------------------- | ------- | ------- |
| 1039      | `only enables assistant copy for the terminal assistant message in a turn`                | adopted | pass    |
| 1159      | `folds the first assistant message and settled work before the terminal response`         | adopted | pass    |
| 1259      | `folds %i completed activities after the terminal response`                               | adopted | pass ×3 |
| 1359      | `derives a sane duration for a steer-superseded turn with one instant commentary message` | adopted | pass    |
| 1463      | `uses latest-turn timings and the stopped label for an interrupted latest turn`           | adopted | pass    |
| 1501      | `keeps the duration header at the initiating prompt when %s arrives before output`        | adopted | pass ×2 |
| 1578      | `splits a settled turn's work at each steer and keeps the total time on top`              | adopted | pass    |
| 1659      | `stacks back-to-back steers as one burst with a single steer label`                       | adopted | pass    |
| 1729      | `keeps the previous turn folded while a newly sent message awaits its turn`               | adopted | pass    |
| 1797      | `does not show Thinking once the provider turn has ended or its reply is streaming`       | adopted | pass    |
| active 10 | `preserves chronological order and the latest activity, expanded=%s`                      | adopted | pass ×2 |
| active 58 | `labels a $status entry titled $toolTitle as $expected`                                   | adopted | pass ×4 |

未移植的 39 条 logic adopted 声明及全部 blocked/excluded 声明仍由第 6.4 节逐条持有；本刀不以同名弱断言替代，也不把“模块存在”当作这些用例已通过。移植测试仅把上游 `deriveTimelineEntriesFromVisibleTurnItems` 等条目构造器换成本地同形状构造，测试名、输入顺序与断言强度保持。

### 8.5 跨边界基线检查

以第 4 节 `codex-native-research-run.ndjson` 的 9 个投影 item 形状（user → commentary1 → reasoning → webSearch1 → commentary2 → webSearch2/3 → partial_answer → final_answer）喂入新投影，`isWorking=false`、run 总时长 8420ms：

- 收起：3 行 — `user`、`turn-fold:turn_1150`（`Worked for 8s`）、`final`。
- 展开：8 行 — user、fold、commentary1、`work-toggle`（reasoning+search1，hiddenCount 2）、commentary2、`work-toggle`（search2+search3，hiddenCount 2）、partial、final。
- 输入 item 顺序与展开后的 work 组顺序一致；非空结果，无丢项/重复。partial 与 final 均保留，未被机械合并。

该检查使用账本基线的形状而非新增 provider 调用；是投影层的行为证据，不是 Electron/DOM 验收。

### 8.6 未接管与下一步

- 生产入口仍是 `useConversationProjection → agentActivity.deriveChatTimelineRows → AIMessagePanel/AIActivityTimeline`；本模块没有生产消费者，F1 的 `ms-auto` 外观未改变。
- X09–X19 的退役、`AIActivityTimeline`/`AIWorkEntryRow`/`AIWorkGroupRows` 的 Vue 等价翻译、剩余 39 条 adopted 逻辑测试与浏览器测试，属于后续 P3 切片；完成前不得声称时间线已单一投影。
- 旧投影未删除；新旧并存仅限本模块无消费者，因此不构成第二套运行路径。

### #1165 P2 B 续：ACP 公开摘要边界补缺（审计未完成）

起点 `b2d3e93bb877a61abdc7a2f093eb33a6f6e9c441`；上游仍固定
`59c38681cac474c9e627559c501ee8d7d59e6ed5`，未 pull。
本次确认 1 项差异并修复：ACP `agent_thought_chunk` 被直接写成
`reasoning_summary`。上游 `AcpAdapterV2.test.ts:4349` 的原始事件包含
`weighing it`，没有公开摘要标记；按 §0.1 隐私边界排除该原始思考内容，
不伪造公开摘要。普通 `agent_message_chunk` 保持原样。
这是隐私边界适配，不是上游 oracle 全等价的证明。

定位：Claude `claude-driver.ts` / `claude-driver.spec.ts`；Pi
`pi-driver.ts` / `pi-driver.spec.ts`；ACP `acp-driver.ts`，原有 wire 覆盖
`native-rpc-transport-acp.spec.ts`，新增 `acp-driver.spec.ts` 隐私回归。
生产调用仍为各 driver → NativeItemStream → runtime。

临时 `acp-driver.tmp-verify.spec.ts` 使用上述上游事件形态：修复前 1 failed，
修复后与三份既有 spec 同跑 4 files / 29 tests passed（maxWorkers=2）。
临时名称提交前删除，断言保留为正式 ACP 回归。

未完成项：三个驱动完整种类集合、生命周期、文本分段与固定 SHA 的逐项
源码/测试比对，以及失败结算独立 oracle。共享 NativeEventQueue.fail 会先抛错，
是否导致 pending item 缺少终结事件仍需跨 runtime 验证；本次不宣称已修。
Claude/Pi 私有 thinking 排除沿用前节边界。工具标签不重复修改。
本补缺不能作为完整三驱动审计验收，#1165 P2 B 仍 incomplete。

### #1165 P2 B 最后一棒：失败结算与剩余审计

固定源仍为 `59c38681cac474c9e627559c501ee8d7d59e6ed5`（本地 checkout
HEAD 核实相同）。合入 main：`f30a766e35a81329257c7c2394a191161f1cc510`。
以下是逐项结论，不将静态核对冒充独立 oracle 已通过。

| 驱动 / 项目            | 源码证据与目标                                                                                                                                       | 结论                                                                                                                                  |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Claude 种类 / 隐私     | `ClaudeAdapterV2.ts`；目标 `claude-driver.ts:390–459` 仅 text/tool_use/tool_result 入 item                                                           | text/tool 保留；thinking 排除沿用 §0.1；不伪造 phase 或公开摘要                                                                       |
| Claude 生命周期 / 分段 | 目标 content_block_delta → assistant finishText → result；工具以 tool_use_id 关联                                                                    | 静态核对完成；失败统一由下述共享结算修复；完整 block/restart 差分仍 blocked，未获得独立 replay 输出                                   |
| Pi 种类 / 隐私         | 源 `packages/provider-pi/src/server/adapter.ts:2392` text_delta/thinking_delta；目标 `pi-driver.ts:218`                                              | text/tool；私有 thinking_delta 排除，符合既有隐私边界                                                                                 |
| Pi 生命周期            | 源 adapter.ts:1364–1378、2417 completeOpenStreamItems；目标 message_end/agent_settled                                                                | 消息结算与回合失败分开；共享失败补缺已修，不改先前已 completed 的消息                                                                 |
| Pi 分段                | 源 adapter.ts:2380–2416 以 contentIndex 区分、text_start 重置、text_end 结算；目标只消费 text_delta/message_end                                      | **blocked/incomplete**：目标未实现 contentIndex/restart；这是实际语义差异，不登记为允许差异，需独立 replay 回归后移植，不能宣称全等价 |
| ACP 种类 / 公开性      | 源 `packages/provider-acp/src/server/adapter.ts:7370/7389` 分别处理 message/thought；原 `AcpAdapterV2.test.ts:4349` 无公开摘要标记                   | text/tool；原始 thought 已排除，现有隐私回归通过，无新公开性证据，不放宽边界                                                          |
| ACP 生命周期           | 源 adapter.ts:9777/9806、10236 terminalizeOpenForegroundTools；目标 tool_call/update 与 prompt end_turn/cancel/fail                                  | 常规终态已映射；失败结算已修；deferred/subagent 生命周期无独立输出，仍 blocked，未声明支持等价                                        |
| ACP 分段               | 源 adapter.ts message/thought 独立分支；目标连续 message chunk 合并、工具打断文本                                                                    | 普通连续段已静态核对；steer/restart 完整差分 blocked，缺少独立 replay 输出                                                            |
| 三驱动工具标签         | 既有结构化 detail 与 ACP safe kind/裸标识                                                                                                            | 保留 #1169 修复，不复制 title 参数，不重复修改                                                                                        |
| 独立上游核验           | 原 `CodexAdapterV2.ts:3165 terminalizeRunningCommandItems` 与原测试 `terminalizes running command items before turn.terminal on failed turns` 已读取 | 忠实翻译为先交付排队事件、结算 running items、再交付原错误；未修改 oracle/expected/上游断言                                           |

共享修复：`NativeEventQueue` 排空已接收事件后抛错；`NativeItemStream`
在迭代失败出口直接 yield 未结算 text/tool 的 failed 终态，再抛原错误。
直接 yield 避免 256 事件队列满时再次入队丢失结算。原身份、ordinal、文本保留。
回归保留于既有 `acp-driver.spec.ts`：修复前 1 failed / 1 passed；修复后
四份定向 spec 4 files / 30 tests passed（maxWorkers=2）。无新增/删除测试文件。
registry 检索该 spec 无 sourceSha256 条目，故不制造新条目。

独立运行：共享 heavy lock 下调用固定 checkout 的 `vp test run --root /home/baker/projects/t3code --config /home/baker/projects/t3code/vite.config.ts`
执行 Pi 原 `packages/provider-pi/src/server/adapter.test.ts`，1 file / 194 tests passed（maxWorkers=1）。首次未指定 root 未找到测试，修正 root 后成功。
Pi 独立上游运行已通过；Claude/ACP 独立运行、三驱动全量分段/restart、真实生产 trace 仍 incomplete；
这次失败修复可交付，不能据此关闭 #1165 或将上述差异静默视作允许差异。

> > > > > > > origin/main

## 九、#1165 P3 切片 B：组件接线与旧投影退出

### 9.1 单一投影管线

`ChatItem[]`（唯一权威 item 契约）经 `packages/ai-ui/src/t3-parity/chat-items-to-timeline.ts`
适配为 T3 `TimelineEntry[]` 与 `MessagesTimelineRowsInput`，再由
`deriveMessagesTimelineRows` 产出 `MessagesTimelineRow[]`。适配器是唯一读取
`ChatItem` 的投影边界，其余渲染层只消费 rows：

- `AIMessagePanel.vue`：一次投影得到用户/助手 `message` 行与活动行；
  `assistant-meta` 语义由 `showAssistantMeta` 决定，不再另建行。
- `AIActivityTimeline.vue`：按行类型渲染 `working`、`thinking`、`work-live`、
  `work-toggle`、`work`、`viewed-images`、`turn-fold`、`attempt-fold`、
  `context-compaction`。
- `AIWorkEntryRow.vue`：只接受 `WorkLogEntry`；`AIApprovalCard.vue` 承担审批卡。

### 9.2 组件映射（T3 → MemoFlow）

| T3 组件                                 | MemoFlow                                        | 说明                                   |
| --------------------------------------- | ----------------------------------------------- | -------------------------------------- |
| `MessagesTimeline.tsx` 行分发           | `AIMessagePanel.vue` + `AIActivityTimeline.vue` | 消息行留在面板，活动行集中在时间线组件 |
| `TimelineWorkEntryRow.tsx`              | `AIWorkEntryRow.vue`                            | 状态图标、失败容器、详情折叠、时间戳   |
| `TimelineWorkGroupRows.tsx` 的 toggle   | `AIActivityTimeline.vue` `work-toggle`          | 组摘要/计数/失败标记来自投影字段       |
| `TimelineWorkGroupRows.tsx` 的 thinking | `AIActivityTimeline.vue` `thinking`             | 带 groupId 时可点击展开失败组          |
| `TurnFoldTimelineRow`                   | `turn-fold` 行                                  | 折叠句与耗时同一可点击目标             |
| `WorkingTimelineRow`                    | `working` 行                                    | 计时、静默提示、等待态                 |
| `ApprovalText`                          | `AIApprovalCard.vue`                            | 仅文案与主题沿用 MemoFlow              |

主题色和语义令牌沿用 MemoFlow；投影产生的英文模板经 `createParityResolver`
映射到 MemoFlow i18n，未命中的模板保留 T3 文案。

### 9.3 切换点

1. `AIMessagePanel.vue` 的行来源：`deriveChatTimelineRows` → `deriveChatTimelineRowsFromItems`。
2. 面板折叠状态由 `turnKey` 改为 `runId`；查找定位同样按 run/组展开。
3. `AIActivityTimeline.vue` 的渲染输入：`ChatTimelineRow[]` → `MessagesTimelineRow[]`，
   仅保留单条 item 的内部投影作为预览入口。
4. `AIWorkEntryRow.vue` 的输入：`AgentActivityRecord | WorkLogEntry` → `WorkLogEntry`。
5. `threadFind.ts` 的匹配键：`turnKey` → `runId`（语义即 run）。

### 9.4 退出清单

| 退出项                                                                                        | 动作             | 证据                                                        |
| --------------------------------------------------------------------------------------------- | ---------------- | ----------------------------------------------------------- |
| 旧投影算法 `deriveChatTimelineRows` / `deriveTimelineRowsFromTurn` / `buildAssistantTurn`     | 删除             | `grep -rn "deriveChatTimelineRows("` = 0                    |
| 旧行契约 `ChatTimelineRow` 及 `ChatTurnFoldRow`、`ChatWorkRow`、`AssistantTurnTimelineRow` 等 | 删除             | `grep -rn "\bChatTimelineRow\b"` = 0；`ChatTurnFoldRow` = 0 |
| 旧 item 状态视图 `projectAgentActivity` / `AgentActivityRecord`                               | 删除             | 同上两符号 = 0                                              |
| 旧分组/聚合 `classifyToolSummaryKind` / `aggregateTurnRecords`                                | 删除             | 各 0                                                        |
| 旧行类型 `work-live`/`work-toggle`/`approval`/`system-divider` 的 MemoFlow 专属形态           | 删除，改用 T3 行 | `kind === 'approval'` = 0                                   |
| 旧 `turnKey` 命名                                                                             | 改为 `runId`     | `grep -rn "turnKey" packages/ai-ui/src` = 0                 |

`agentActivity.ts` 只保留运行计时、时长格式化、共享秒针与等待判定，不再产出任何行。

### 9.5 验证与遗留

- 定向：`AIActivityTimeline.spec.ts`、`AIMessagePanel.spec.ts`、`agentActivity.spec.ts`、
  `useAssistantStream.spec.ts`、`useConversationProjection.spec.ts` 全部通过；
  `t3-parity/*.parity.spec.ts` 20 项通过（未改 oracle/上游断言）。
- 组件测试按 T3 的两级披露更新：展开折叠后再展开工具组；停止徽标与失败恢复沿用原断言。
- 遗留（未验证）：`proposed-plan`、`html-render`、`mcp-app`、`sent-message`、`event`
  五类行无法由 MemoFlow 现有 item 产生，组件未实现其视图；接入前需单独评审。
