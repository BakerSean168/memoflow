# #1165 独立审查（一）：契约核查与验收证据

本审查按 [#1165 §0、§6](https://github.com/BakerSean168/memoflow/issues/1165) 核查源码移植、隐私、生产切换和退出门禁。结论：**尚不满足关单条件**。本次发现 4 项不符（P1 ×1、P2 ×1、P3 ×2），最高严重度为 #1172 的 compaction 判定语义偏差。矩阵 18/18 已逐项登记，完整验收证据为 0/18；16 项部分、2 项缺失。部分证据成立不等于该验收项通过。

这是用户明确要求落在此路径的独立审查产物；不修改生产代码、测试、oracle、expected 或豁免。本报告对三条精确身份比较豁免给出独立核查结论，对 compaction 豁免保留异议；不批准扩大业务差异白名单。

## 证据快照与方法

- MemoFlow：从 `origin/main` 的 `bb89d5b9c` 建立审查分支；生产现状均指此提交。未合并 PR 分别只读其固定 head，不把两条在途分支当成已集成产品。
- T3：`/home/baker/projects/t3code`，固定 `59c38681cac474c9e627559c501ee8d7d59e6ed5`；通过 `git show <sha>:<path>` 读原文，未 pull、未切换浮动基准。
- 八个 PR 的完整差异均已读取（diff 返回均未截断）；同时读取 #1165 正文及评论、#1170/#1172 的评论和已解决/未解决 review threads。后二者没有 review thread；可见评论没有对四条永久豁免的独立裁定。不能仅凭同一 GitHub 账号推断实施者身份，也不把缺少评论证明成“无人审查”。
- 下文 `U` 为固定 T3 的 `apps/web/src/components/chat/`；`P3` 为 #1172 的 `packages/ai-ui/src/t3-parity/`；所有行号按对应快照定位。
- 本轮独立执行：P1 断言体逐字比较、provenance 的 6 个源文件与 9 个资产 SHA256 校验、四条豁免原文核对、生产引用检索、compaction 函数输入探针。未重跑产品/browser/Electron/upstream 大型套件；PR 所报运行结果与本轮重验分开记载，不将历史运行冒充当前集成测试。

| PR                                                          | head（短 SHA） | 快照状态 | 变更边界及 oracle/断言结论                                                                                                                                                                |
| ----------------------------------------------------------- | -------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [#1166](https://github.com/BakerSean168/memoflow/pull/1166) | `888acddcf`    | merged   | 只追加 port-map §6；记录失败探针、277 个测试声明及缺口；未改 oracle/expected/测试。                                                                                                       |
| [#1167](https://github.com/BakerSean168/memoflow/pull/1167) | `76759d017`    | merged   | 只追加 §7，26 项退出清单、28 项映射；未改 oracle/expected/测试，未宣称接管。                                                                                                              |
| [#1168](https://github.com/BakerSean168/memoflow/pull/1168) | `fd7f643c9`    | open     | 导入独立 reference、fixture、比较器、UI/driver 测试和治理/缓存登记；两条 summary `it.fails` 的断言体未改。另新增一条 UI `it.fails`，不是只有两条 expected failure。P1 不完整。            |
| [#1169](https://github.com/BakerSean168/memoflow/pull/1169) | `6c41f6b8e`    | merged   | native-item-stream 工具 detail 与 port-map；无 oracle/expected/测试修改。临时回归 3 红→3 绿仅有正文记录，未留下永久回归，不能算完整独立差分证据。                                         |
| [#1170](https://github.com/BakerSean168/memoflow/pull/1170) | `25463ab4e`    | merged   | 驱动之外，确实改了两份既有 spec 中 summary identity 的 expected 和 registry hash；未改 P1 reference/golden。身份调整与固定上游一致，本审查认可这一局部适配，但正文未反映最终范围，见 R3。 |
| [#1171](https://github.com/BakerSean168/memoflow/pull/1171) | `88f1a6091`    | merged   | ACP 私有 thought 排除、队列/失败结算、正式回归与 inventory；无原 parity expected/oracle 改动。Pi 分段等缺口明确保留。                                                                     |
| [#1172](https://github.com/BakerSean168/memoflow/pull/1172) | `b9414bf0c`    | open     | 新投影、移植测试、MIT/映射、四条永久 failure-contract 豁免及两份 Nx 配置删除；未替换生产入口。四条豁免中三条精确比较与上游一致，一条不一致，见 R1/R2/R4。                                 |
| [#1173](https://github.com/BakerSean168/memoflow/pull/1173) | `8e5b79c21`    | merged   | 仅 CI 字体源与重试；版本 pin、字体 preflight、失败出口保留，未改 oracle、断言或截图阈值。                                                                                                 |

CI 快照：#1166/#1167/#1169/#1170/#1171 各 16 passed、#1173 18 passed；#1168 当前 15 passed，原 APT 阻塞已不是当前状态；#1172 16 passed 且 Delivery Observation failure，不能概括为全绿。证据分别见 [#1168 CI Check](https://github.com/BakerSean168/memoflow/actions/runs/46424531695/job/141967736012)、[#1170 CI Check](https://github.com/BakerSean168/memoflow/actions/runs/46419844658/job/141854774553)、[#1171 CI Check](https://github.com/BakerSean168/memoflow/actions/runs/46449419715/job/141959308711)、[#1172 Delivery Observation](https://github.com/BakerSean168/memoflow/actions/runs/46424095600/job/141967590088)。这些是交付证据，不代表 A01–A18 已验收。

## 一、oracle、expected、上游断言与豁免

### #1168 两个 summary expected failure

`codex-driver.spec.ts:132–185` 是 `it.fails.each(['completed', 'interrupted'])`，即两个展开用例。登记提交 `4078c0831` 只把 `it.each` 改成 `it.fails.each` 并加解释注释。从其父提交到审查 head，测试名起至闭合 `);` 的断言体逐字相同，SHA256 为 `630ee7665bb1235dbb499c53543174344a935e7b6540c01a888686c02f8c338c`。

保留的断言涵盖公开 summary 文本/终态、数量、ordinal 唯一、前两 part 在 command 之前；**没有完整 part ID/index 等价断言**，不能把断言未改解读成 A04 完成。意外通过会使 `it.fails` 失败，集成 #1170 后需独立确认失败原因并只在相应修复成立时撤登记，不得重写期望以继续 expected fail。

还检查了 `AIActivityTimeline.spec.ts:49–75` 新增 UI expected failure：保留详情文本、button/role-button 外置、aria-expanded、aria-controls 与目标包含关系；这是 Vue DOM harness，缺实际几何/键盘/滚动证据。

`tests/t3-parity/adapters/export-reference.mjs` 从固定 SHA 读原测试，在临时副本插入捕获，不替换原断言；summary 按原身份中的 `summary` 标志筛选，未用 MemoFlow 输出生成 expected。6 个 sources 和 9 个 assets hash 独立复核全部匹配。四份 projection golden 尚未被 MemoFlow projection 测试消费；比较器目前是精确结构比较，不是完整跨端归一化器。导出失败会返回非零，但之前写出的文件不会自动删除，重导时必须同时审查退出码与 provenance，不能只看文件存在。

### #1170 expected 调整

合并提交 `8143dc870` 第一父差异显示：`codex-driver.spec.ts:492/524` 和 `local-agent-runtime.spec.ts:1398/1468` 将旧 `rs_1150_plan` 改成 JSON 编码的 `[turnId, nativeItemId, 'summary', 0]`；文本、kind、phase、ordinal、terminal 断言保留。上游 `CodexAdapterV2.ts` 的 `reasoningPartKey/appendReasoning/completeReasoning`（约 4367 起）正以 turn/native item/stream/index 分身份，目标 `codex-driver.ts:694` 采用同样四元组。它是旧合并身份期望的纠正，未发现减弱为任意 ID 或删除正文断言。此结论仅覆盖这一局部 expected 变更；历史评论没有独立裁定记录，不能倒推当时已经履行 §0.3。

### #1172 四条永久豁免

`tools/governance/failure-contract-baseline.json` 的新增记录核对如下。它是静态扫描例外，不自动等于 #1165 的行为差异许可。

| fingerprint            | 目标行/表达式                                            | 固定上游原文                                                                    | 独立结论                                                                                          |
| ---------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `82ab2fb306a899f7acf8` | P3 logic:181，`/^\/compact\b/i.test(...)`                | `packages/contracts/src/orchestrationV2.ts:690` 的 `isCompactionCommandMessage` | **不同**：上游限定 user、trim 后严格等于 `/compact`、无附件；目标还接受自定义 tag 和前缀，见 R1。 |
| `1e9755450d811297aef9` | P3 logic:2887，`a.message === bm.message`                | U logic:2797                                                                    | 原样保留引用比较；是 row identity，不是失败消息匹配，局部豁免有依据。                             |
| `fe53386ccde34f827e29` | P3 logic:2995，同上                                      | U logic:2911                                                                    | 同上，局部豁免有依据。                                                                            |
| `0c244cc323dbfd6e8080` | P3 logic:2720，`entry.message === previousEntry.message` | U logic:2637                                                                    | 原样引用比较；streaming row 更新复用，局部豁免有依据。                                            |

三条身份比较的独立核查不为整份移植实现背书。compaction 例外的理由称 faithful port，但实际并非原样，不能据此批准其语义偏差。

## 二、隐私边界

**#1171 的 ACP thought 阻断有效（静态边界和保留回归层面）。** `acp-driver.ts:527–541` 解析 session 后，在读取/append thought 内容前 `return`；后方仍出现 thought 条件属于不可达旧分支，当前不会进入 `NativeItemStream`、runtime items 或 UI。`acp-driver.spec.ts` 第一例拦截 `queue.append`，验证 thought 零次、普通 message 正常一次；第二例验证工具/文本先结算 failed 再抛原错误。没有把无公开保证的 thought 改名为公开 summary。

全仓 `packages/`、`apps/` 以 `raw.?reasoning|reasoning/textDelta|reasoning_text|agent_thought_chunk|thinking_delta` 抽查，命中只在 ACP 驱动及其回归。另对 #1168 的受控 fixture/expected 路径检查相同私有流标记，无命中；导出的 reasoning JSON 仅保留 summary part，NDJSON provenance 与上游一致。Codex 生产分支只处理 `summaryTextDelta`，没有 raw content-stream 展示分支。Vue `AIWorkEntryRow` 仍可展示 reasoning summary；这一 renderer 本身不是公开性分类器，保障来自入站边界，后续 provider 新增必须继续验证。

结论：本次抽查未发现 raw trace 进入 fixture/展示路径；这不是对任意未标记私有文本的内容审计，也未读取真实用户会话/凭据。真实 provider trace 的公开性和脱敏验收仍缺，A04/A10/A14 不据此判全通过。

## 三、port-map 原文抽查

本次抽查 8 条（超过至少 5 条要求），同时检查上游符号存在、目标位置与状态措辞。未接线模块只记候选实现，不算实际生产消费者。

| 映射 | 固定上游原文 → 目标                                                                                                           | 结论                                                                                                                                            |
| ---- | ----------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| M29  | U logic:82 `timelineEntryRunId` → P3 logic:73                                                                                 | assistant/run、特殊行 run、work/run 分支一致。目标尚无生产消费者，映射成立。                                                                    |
| M33  | U logic:210 `workEntryReadOutput` → P3 logic:466                                                                              | 去重、路径 trim、斜杠、workspace root、空值返回控制流一致；`replaceAll` 改全局 replace 属等价语法适配，raw-path helper 的全部能力仍需专项覆盖。 |
| M38  | U logic:737 `deriveTerminalAssistantMessageIds` → P3 logic:803                                                                | user 推进 unkeyed response、按 run 记录最后 assistant 的算法一致；不代表旧生产末条正文逻辑已退出。                                              |
| M41  | U logic:893 `deriveUnsettledRunId` → P3 logic:960                                                                             | runningRunId 优先与 running/starting/waiting 的结算条件一致。                                                                                   |
| M42  | U logic:910 → P3 logic:977                                                                                                    | 两端均为 `liveSubagentCardEntryIds`；按 run/providerTurn 分批保留运行卡片，符号与映射一致。                                                     |
| M44  | U logic 的 compaction 调用 → contracts:690 → P3 logic:179                                                                     | 目标重新实现条件，已证实不等价；§8.2 的“直接复用”与 §8.3 的“允许差异”不可替代独立裁定，见 R1。                                                  |
| M22  | 上游 Codex reasoning part key → 生产 `codex-driver.ts:694–725`                                                                | 四元组 summary 身份已移植；port-map §7 的 itemId-only 是旧固定基准状态，不应用作当前未修结论。full persistence/UI parity 仍无证据。             |
| M19  | U `TimelineWorkGroupRows.logic.ts:7 formatWorkingTimerNow` → `agentActivity.formatWorkingTimer/computeRunElapsedMs`、Vue tick | 源函数确实存在，且组逻辑文件只导出 timer；目前映射标待替换合理，不能把分组算法归给 WG.logic。                                                   |

上游 logic SHA256 独立核对为 `d3efc1b33a8553663f839357372be7775aadca03faf7d91059ce6e9516824c69`，与 #1168/#1172 登记一致。映射表不是全模块等价证明：#1172 明示工具目录返回 null、复制指令恒等、compaction 薄化及部分测试 deferred，相关行为必须保留未验收状态。

## 四、旧实现退出现状

**§7.2 的 26 项尚不能关闭。** #1169–#1171 只处理驱动与共享流；#1172 明确未接线，生产路径仍为：

```text
useAIChatSession → useConversationProjection / useAssistantStream
→ AIMessagePanel.timelineRows / findEntries
→ agentActivity.deriveChatTimelineRows → deriveTimelineRowsFromTurn
→ AIActivityTimeline → AIWorkEntryRow
```

`AIMessagePanel.vue:710/714/716/846` 仍调用旧投影。`agentActivity.ts:1045` 以 `item.items?.length` 分 native/legacy，`:1049` 调 `settledWorkRowsForItem`；`:1189/1207` 还有 turn 级 any-items 开关。`useConversationProjection.ts:320/342` 仍有 `safeParse(...).data` 和非空才回挂，缺/坏/空 items 未从此处形成独立诊断。正常 HTTP/IPC schema 会先拒坏 DTO，因此这里只确认静态风险，不声称实际用户一定触发。

| 退出清单 | 当前与目标差距                                                                                                                                                              |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| X01–X08  | safeParse 静默丢字段、UI 内旧格式转换、混合补全、重复排序和 native/legacy 开关仍存在；尚无边界适配后唯一输入/投影负例证据。                                                 |
| X09–X19  | 旧 settled 分组、末条文本终答、native 逐项行、计数标题仍在生产；`AIActivityTimeline.vue:450` 仍能输出“共 N 次工具调用”。备用 props derive（`:296`）及无消费者导出尚未退役。 |
| X20–X26  | content/tool/native/reasoning、record_json、审批/计时、滚动锚点均仍有协议或业务消费者，不能直接删字段。尚未证明新数据只单向派生兼容字段，历史只在边界适配。                 |

#1170 已补 summary 身份、#1171 已补 thought 与失败结算，只能关闭对应局部驱动缺陷，不等于 X01–X26 的生产消费者退出。Web/Electron 共享 Vue 源码是静态事实，live/settled/reload/thread switch/实际安装包 trace 未提交，A16/A17 维持 incomplete。接线线在途，本审查只登记差距，不要求其等待本 PR 或虚报当前已完成。

## 五、A01–A18 证据矩阵草案

“已有证据”须覆盖整行验收；“部分”包括可追溯的局部测试/静态证据但仍缺必要环节；“缺失”表示没有要求的实际双端/安装版产物。已有 PR 正文运行数是报告证据，缺持久运行 artifact 时不提升为本轮重验。

| ID  | 状态 | 现有证据及位置                                                                                                                                                          | 缺失项与补齐路径                                                                                                        |
| --- | ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| A01 | 部分 | #1166 §6.4；#1168 provenance、LICENSE、case-inventory，6 source/9 asset hash 本轮全匹配；277 声明有分类（258 blocked/18 excluded/1 adapted）。                          | #1172 §8.4 的 10 logic+2 active-tools 声明进度未统一进 P1 inventory；合并后按实际运行统一分类，不把 blocked 算通过。    |
| A02 | 部分 | #1168 export-reference、四份 projection golden、两份公开 summary golden；port-map 记原 logic/active-tools 137 passed、adapter 2 passed；#1171 记 Pi 原测试 194 passed。 | golden 尚未接目标投影；补覆盖范围内原 oracle 运行与目标消费、可追溯运行产物，禁止双端 expected 自产。                   |
| A03 | 部分 | #1166 summary 合并失败探针；#1168 2 expected fail 和比较器负例、fold/ordinal/label/identity mutation 记录；#1171 正式失败结算回归；#1170 CI。                           | 在同一集成 head 重跑红→绿/意外通过登记清理，补 summaryIndex 生产 mutation 和持久化/UI 负例。                            |
| A04 | 部分 | #1170 summary 四元组及独立 ordinal/终态代码；#1171 thought 排除；P1 公共 summary golden。                                                                               | 完整 item/part/phase/index/lifecycle 对比、真实公开 trace 与完整身份断言；走 driver→存储→投影同源回放。                 |
| A05 | 部分 | #1168 四份原 projection captures；#1172 §8.4 fold/steer 逻辑测试（报告 13 个展开 logic 用例）；旧 driver research 回归。                                                | 用真实 adapter 输出接新唯一投影，比 commentary/summary/tool/final 和默认 fold；不得用 baseline-trace 手工形状替代链路。 |
| A06 | 部分 | #1169 工具 detail 保留；#1172 work label/group 候选逻辑；#1168 tool label mutation 记录。                                                                               | 工具目录/preview 仍薄化，旧 UI 仍 raw enum/计数路径；补原 WorkEntry/Group 逻辑与生产 DOM。                              |
| A07 | 部分 | #1168 Vue disclosure expected fail 保留 aria-controls；现有 Vue foldLabel/timer 实现。                                                                                  | 双端几何、keyboard/aria、标题/耗时/chevron 点击区域及滚动测试；修生产后撤 expected fail。                               |
| A08 | 部分 | #1172 steer/interrupted/active-tools 部分移植；#1171 shared failure 终态回归。                                                                                          | 无终答、无工具、并发审批、历史恢复、新会话、停止/切会话等完整原浏览器场景，先补原语义测试再生产接线。                   |
| A09 | 部分 | #1170 local-agent-runtime.spec 的 research expected 及正文保留；DB/IPC schema 静态链；旧 `safeParse` 风险定位。                                                         | 同源真实 persist/reopen/IPC/DTO/投影全链测试；新坏/缺 items、混合历史、重复/错序/串会话负例和诊断。                     |
| A10 | 部分 | port-map P2-B 三驱动能力/隐私/生命周期盘点；#1171 Pi upstream 194 passed；Codex summary 修复。                                                                          | Pi contentIndex/restart 明确未移植；Claude/ACP 独立 replay、Mastra/legacy 回归及逐能力差异裁定。                        |
| A11 | 缺失 | #1168/#1172 Visual CI success 是现有视觉 lane 证据，未见同源双端浅深主题差分产物。                                                                                      | 固定字体/时钟/窗口，导出 T3 与生产 Vue 折叠/展开/流式/中断截图、DOM/交互差分及有依据白名单。                            |
| A12 | 缺失 | #1166 记录 .194 声称版本/gitSha 与 main 祖先关系；#1168 桌面输出为 No tests found。                                                                                     | 隔离 profile 的 Windows 打包/安装版 provenance、SHA、真实 provider 请求、重载/切会话截图与运行链接；保留用户复核。      |
| A13 | 部分 | #1168 比较器已有 Vitest owner/cache inputs；#1173 字体步骤与 CI 成功；多个 required CI Check success。                                                                  | 四份 golden 尚未被目标消费，没有完整同源 parity gate；补必需 CI 入口、失败定位及 #1172 Delivery Observation 结果。      |
| A14 | 部分 | §0 差异/blocked 登记、MIT、隐私排除；本轮 fixture 标记抽查无 raw trace 命中。                                                                                           | 历史/审批/权限/取消业务回归及真正 provider 脱敏证据；R1 的新语义差异不能自批“允许”。                                    |
| A15 | 部分 | #1167 M01–M28、#1172 M29–M60；本轮 8 条抽查及 3 条精确引用比较核对。                                                                                                    | 修 R1/R4，补未移植 WorkEntry/Group 与所有范围内符号/原断言/生产消费者等价证明。                                         |
| A16 | 部分 | 本轮静态链确认旧生产入口；#1172 明确新模块无消费者，未虚报接管。                                                                                                        | 新唯一投影实接 Web/Electron，提供 live/settled/reload/各 provider trace，坏 items 不回退旧 UI。                         |
| A17 | 部分 | #1167 X01–X26 清单与本轮引用核查；兼容字段仍有真实消费者。                                                                                                              | 完成逐项迁移后前后引用差异、单向派生、合法旧历史/混合数据回归；当前第二套 settled 投影未退出。                          |
| A18 | 部分 | Issue §0/§6、各 PR Refs/incomplete 声明、本报告独立审查；部分 expected 适配已独立核对。                                                                                 | 任务继承的完整交付链证据、R1/R2/R3/R4 处理及生产切换/退出/差分门禁独立复核；最终仍由用户决定关单。                      |

## 不符项（按严重度）

### R1 · P1 · #1172 compaction 判定改变上游语义，永久豁免理由不成立

位置：P3 `messages-timeline.logic.ts:179–182`、`failure-contract-baseline.json` 的 `82ab2fb306a899f7acf8`、port-map §8.2 M44/§8.3。

上游 contracts:690 明确只识别 user 的纯 `/compact` 且无附件。目标按前缀或自定义 tag 判断，未核 role/attachments。本轮读取固定 head 的原函数，用 TypeScript transpile 后直接运行四个输入：普通 user `/compact` 两端 true；user `/compact explain`、assistant `/compact`、user `/compact` 带附件，目标全部 true，上游条件均 false。后面三者可能被错误当成 compaction prompt 折叠/替换，属于控制流差异，不是 Vue 语法适配。新模块尚未生产接线，当前产品未因本 PR 改变，但接管前必须解决。

补齐：恢复固定上游条件并移植相应负例，或事先提交精确能力/业务依据接受独立裁定；同步更正 faithful-port 豁免理由。不能因静态扫描已放行而视为语义验收通过。

### R2 · P2 · #1172 夹带两份 Nx 配置删除，正文无范围/证据说明

完整 PR 差异删除 `.nx/ci-config.yaml` 和 `.nx/nx-mcp-config.json`；前者原有 manual Ultracache worker dte/lifecycle，后者包括 disableTelemetry 与 MCP 选项。二者与新增时间线投影无直接必要关系，也不在正文范围内。本轮没有证据证明运行受损，因此不宣称造成 CI 故障；但不能把它们当作已审定移植适配。

补齐：从此 PR 恢复，或单独说明删除必要性、真实消费者/影响和验证，经独立 review 后交付；本报告不改配置。

### R3 · P3 · #1170 正文与最终测试变更范围不一致

正文仍称 Only codex-driver.ts changed、Tests/fixtures left untouched、旧 suite 23/24，并要求测试 owner 后续对齐；最终 head 已改两份 spec 和 registry，CI 已通过。局部 expected 变更有上游依据（第一节），本项不是“断言被削弱”的指控，而是交付说明失真，妨碍识别 §0.3 的独立审查边界。

补齐：更新最终范围、expected 身份依据、测试与独立审查结论；不要保留已失效的待合并说明作为最终证据。

### R4 · P3 · #1172 来源记录的目标路径误记

`P3/UPSTREAM.md` 将目标写为 `./MessagesTimeline.logic.ts`，实际为 `./messages-timeline.logic.ts`（Linux 大小写敏感）。port-map §8.1 已记实际 kebab-case 文件名，但来源页未同步。

补齐：来源页使用实际目标路径并与 port-map 对齐。本项不改变算法结论，但 A15 不能用不准确路径作证。

## 可复核操作边界

从固定 refs 读取文件使用 `git show <head>:<path>`；两条在途快照为 `fd7f643c93a68c3c224fcad5f836acac9ef6c682`、`b9414bf0c7043f6ff30e8aaf7e468c649d7d4a0f`。上游必须显式指定完整 SHA，不能换浮动 main。生产检索可复用 port-map §7.4 的 `rg` 命令，区分定义、测试引用和真实消费者。

本轮没有关闭任何 X 项、没有修改断言/白名单来制造通过，也没有用旧安装版或通用 Visual CI 代替真正客户端验收。后续接线及独立任务可以继续；关单仍受 A15–A18 与真实安装版/用户复核门禁约束。
