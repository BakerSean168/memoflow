# #1165 最终实施报告（草案）

本草案按 [#1165 §0 源码移植契约、§6 验收矩阵](https://github.com/BakerSean168/memoflow/issues/1165) 逐项复核。**尚不满足关单条件**；母单保持 OPEN，最终由用户复核决定。报告基准为 MemoFlow `ac72429381449fbdec93dcc03b9f2f4c4513e658`（[#1176](https://github.com/BakerSean168/memoflow/pull/1176) 合并提交），上游固定为 T3 Code `59c38681cac474c9e627559c501ee8d7d59e6ed5`。本次仅新增本报告，不修改生产代码、测试、oracle、expected、白名单或 port-map。

[独立审查（一）](./1165-independent-review-1.md) 是较早时点的快照。当前已集成 #1168、#1172、#1174、#1176，不能继续引用其“新投影未接线、生产仍走旧投影”的结论；但接线完成也不能替代真实 provider、持久化、浏览器及安装版验收。下文“完整”指覆盖整项契约，“部分”指有局部证据但仍有必要缺口，“缺失”指所要求的实际产物尚未在本基准提供。历史命令报告与本轮执行明确区分。

## A01：声明分类与来源校验

来源文件：`packages/ai-ui/tests/t3-parity/case-inventory.json`、`docs/internals/ai-chat-t3-port-map.md` §8.4，以及目标 `packages/ai-ui/src/t3-parity/MessagesTimeline.{logic,active-tools}.parity.spec.ts`。P1 JSON 仍记录旧分类：277 个源测试声明，blocked 258、excluded 18、adapted 1；它尚未同步 #1172 的声明移植进度。本草案按 **源路径 + 源行号** 叠加 §8.4 的已移植声明，不改源清单，也不把 §6.4 的拟议 adopted 当成已实施。

| 源测试文件（上游相对路径）                                           | 声明总数 | adopted | adapted | already equivalent | excluded | blocked |
| -------------------------------------------------------------------- | -------: | ------: | ------: | -----------------: | -------: | ------: |
| `apps/web/src/components/chat/MessagesTimeline.logic.test.ts`        |       70 |      10 |       0 |                  0 |        0 |      60 |
| `apps/web/src/components/chat/MessagesTimeline.active-tools.test.ts` |        2 |       2 |       0 |                  0 |        0 |       0 |
| `apps/web/src/components/chat/MessagesTimeline.browser.test.tsx`     |       69 |       0 |       0 |                  0 |       18 |      51 |
| `apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.test.ts`   |      135 |       0 |       1 |                  0 |        0 |     134 |
| `scripts/scenarios/replay-turn-streams.e2e.ts`                       |        1 |       0 |       0 |                  0 |        0 |       1 |
| 合计                                                                 |      277 |      12 |       1 |                  0 |       18 |     246 |

这是**声明级分类，不是展开后的执行通过数**。logic 叠加源行号为 1039、1159、1259、1359、1463、1501、1578、1659、1729、1797；active-tools 为 10、58，均来自 §8.4。该节历史报告的展开执行为 logic 13、active-tools 6，另有非上游跨边界用例；不得将它们加到源声明总数。adapted 的 reasoning 声明也不能算整个参数组通过：当前 `codex-driver.spec.ts` 只保留 `it.fails.each(['interrupted'])`，未见 completed 变体在该声明中执行，仍需补齐并复核。

本轮读取 `provenance.json`，通过 `git -C /home/baker/projects/t3code show <固定 SHA>:<源路径>` 后计算 SHA256，6 个 sources 全部匹配；对 9 个 assets 直接计算 SHA256，全部匹配。许可见 `packages/ai-ui/tests/t3-parity/LICENSE`、两个 `UPSTREAM.md` 和 `THIRD_PARTY_NOTICES.md`。来源校验不等于重跑上游 oracle，也不能消除 R4 路径误记。分类可复算：

```python
import collections, json, re
inventory = json.load(open('packages/ai-ui/tests/t3-parity/case-inventory.json'))
print('raw', collections.Counter(c['classification'] for c in inventory['cases']))
section = open('docs/internals/ai-chat-t3-port-map.md').read().split('### 8.4')[1].split('### 8.5')[0]
logic = {int(n) for n in re.findall(r'^\| (\d+)\s*\|', section, re.M)}
active = {int(n) for n in re.findall(r'^\| active (\d+)\s*\|', section, re.M)}
for case in inventory['cases']:
    if (case['path'].endswith('MessagesTimeline.logic.test.ts') and case['line'] in logic) or (case['path'].endswith('MessagesTimeline.active-tools.test.ts') and case['line'] in active):
        case['classification'] = 'adopted'
for path in sorted({c['path'] for c in inventory['cases']}):
    cases = [c for c in inventory['cases'] if c['path'] == path]
    print(path, len(cases), collections.Counter(c['classification'] for c in cases))
print('unified', collections.Counter(c['classification'] for c in inventory['cases']))
```

## A02 / A05 / A13：golden 实际消费边界

实际目录为 `packages/ai-ui/tests/t3-parity`，仓库根没有 `tests/t3-parity`。`provenance.json` 登记以下 projection golden：

| `expected/` 下文件                                                                                                | 比较器读取 | 目标投影差分消费 |
| ----------------------------------------------------------------------------------------------------------------- | ---------- | ---------------- |
| `v2-run-and-attempt-history-folds-settled-turn-commentary-and-work-behind-a-Worked-for-row.json`                  | 已消费     | 未消费           |
| `deriveMessagesTimelineRows-folds-the-first-assistant-message-and-settled-work-before-the-terminal-response.json` | 已消费     | 未消费           |
| `deriveMessagesTimelineRows-carries-the-latest-thought-on-the-live-row-while-a-later-tool-runs.json`              | 已消费     | 未消费           |
| `deriveMessagesTimelineRows-splits-a-settled-turn-s-work-at-each-steer-and-keeps-the-total-time-on-top.json`      | 已消费     | 未消费           |

`adapters/compare.test.mjs` 枚举 `expected/`，克隆 reference 后注入 fold、ordinal、summaryIndex、tool label 破坏，再用 `firstDifference` 比较。它没有调用 MemoFlow 投影。`src/t3-parity/*.parity.spec.ts` 调用真实 `deriveMessagesTimelineRows`，但用测试内构造输入和断言，不读取上述 JSON。`baseline-trace.parity.spec.ts` 也不是同源 driver → persistence → UI 回放。

`tools/test-system-v2/run-t3-parity.mjs` 同时发现 `src/t3-parity` 和 `tests/t3-parity`，由 Vitest 单 worker 执行；`.github/workflows/ci.yml` 的 `T3 parity gate` 已调用它（#1174）。因此已有 CI 入口与比较器负例门禁，但**尚无这批 golden 对目标投影输出的差分门禁**。runner 还允许无测试通过，不能只凭命令存在推定测试覆盖成立。

本轮读取并检索的命令：

```sh
cat tools/test-system-v2/run-t3-parity.mjs
rg -n 'expected|readFile|deriveMessagesTimelineRows|firstDifference' packages/ai-ui/src/t3-parity/*.spec.ts packages/ai-ui/tests/t3-parity/adapters/*.mjs tools/test-system-v2/run-t3-parity.mjs
rg -n 't3-parity' .github/workflows/ci.yml
```

## A15–A17：当前接线与旧投影退出

当前生产静态调用链：

```text
useConversationProjection / useAssistantStream → ChatItem[]
→ AIMessagePanel.projectRows
→ deriveChatTimelineRowsFromItems
→ buildChatTimelineBoundary（native / legacy 边界适配）
→ deriveMessagesTimelineRows（唯一算法定义）
→ AIMessagePanel 消息行 + AIActivityTimeline 活动行
→ AIWorkEntryRow / AIApprovalCard
```

证据：`AIMessagePanel.vue` 的 `projectRows` 与 `timelineRows`；`chat-items-to-timeline.ts` 的 `buildChatTimelineBoundary`、`deriveChatTimelineRowsFromItems`；`AIActivityTimeline.vue` 的 `allRows` 和行分发；`AIWorkEntryRow.vue` 只接收 `WorkLogEntry`。组件预览用单 item 输入时也调用同一入口。`agentActivity.ts` 仅保留计时/格式化/等待状态，不产出时间线。组件映射及迁移记录见 port-map §9、#1176（`10308be04` 接线提交、合并 `ac7242938`）。

本轮对全仓生产候选目录 `apps/`、`packages/` 搜索，使用单词边界，避免把新入口 `deriveChatTimelineRowsFromItems` 误算成旧函数。每个符号均单独执行下列命令模板；计数为匹配行数。排除测试、stories 和 fixtures，文档历史命中不当成生产消费者。

```sh
rg -n '\b<SYMBOL>\b' apps packages --glob '*.ts' --glob '*.tsx' --glob '*.vue' --glob '*.js' --glob '*.mjs' --glob '!**/*.spec.*' --glob '!**/*.test.*' --glob '!**/*.stories.*' --glob '!**/tests/**' --glob '!**/__fixtures__/**'
```

| `<SYMBOL>`（每行一次独立检索） | 匹配行数 |
| ------------------------------ | -------: |
| `deriveChatTimelineRows`       |        0 |
| `deriveTimelineRowsFromTurn`   |        0 |
| `buildAssistantTurn`           |        0 |
| `ChatTimelineRow`              |        0 |
| `ChatTurnFoldRow`              |        0 |
| `ChatWorkRow`                  |        0 |
| `AssistantTurnTimelineRow`     |        0 |
| `projectAgentActivity`         |        0 |
| `AgentActivityRecord`          |        0 |
| `classifyToolSummaryKind`      |        0 |
| `aggregateTurnRecords`         |        0 |
| `settledWorkRowsForItem`       |        0 |
| `turnKey`                      |        0 |

唯一算法定义检索：

```sh
rg -n '^export function deriveMessagesTimelineRows\(' apps packages
```

结果只有 `packages/ai-ui/src/t3-parity/messages-timeline.logic.ts:1745`，定义计数为 1。以上是静态接线/删除证据，取代审查第四节的旧生产路径判断；**不是全部 X 项、A15–A17 的验收通过证明**。

仍需验证/补齐：

- `useConversationProjection.ts` 中 `shape.items.safeParse(item.items).data` 仍丢失解析失败信息，且仅非空 items 回挂。新坏/空 items 与真正 legacy 尚无本轮可复核的诊断负例。边界适配器的 `nativeItems.length` 分支会选择输入转换方式，虽共用同一投影，也不能把新数据损坏当成合法历史。
- `chat-items-to-timeline.ts` 仍按末个非空 assistant_text 标记 terminal；`pushMessage` 未保留原始 phase 的完整映射，需补 phase/steer 特殊情形证明。ordinal 排序存在不等于全部 item 身份/顺序通过。
- content、reasoning、toolActivities、nativeActivities 等兼容字段仍有真实边界消费者（适配器 `appendAssistantEntries` 的 legacy 分支及 `useConversationProjection`）；`localAgentSource`、runTiming、审批字段用于 run 身份/状态恢复。不能直接删除，也尚未逐项证明 port-map X20–X26 的持久化/API/IPC 消费者和单向派生约束。
- port-map §9.5 记录目标组件定向测试及投影测试通过，但本轮未重跑这些产品测试。live/settled/reload/切会话、各 provider 和实际 Electron 安装包仍缺同源 trace。未实现视图的行类型以 §9.5 遗留清单为准，不能自行扩充白名单。

## A01–A18 当前证据矩阵

各行按 Issue §6 原定义评估，而非按单个 PR 的交付范围评估。路径未写目录时，组件在 `packages/ai-ui/src/components/`，驱动在 `packages/ai/src/server/local-agent/`，port-map 为 `docs/internals/ai-chat-t3-port-map.md`。

| ID  | 状态 | 当前最强证据（文件 / PR / 提交）                                                                                                           | 尚缺证据 / 后续动作                                                                                                        |
| --- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| A01 | 部分 | 本文声明分类合并表；P1 inventory/provenance/LICENSE；#1172 §8.4；本轮 hash 校验通过                                                        | 源 inventory 尚旧，完整目标测试映射与 R4 未闭合；adopted 不等于通过                                                        |
| A02 | 部分 | `adapters/export-reference.mjs` 固定 SHA 运行原实现导出；provenance 校验通过；port-map P1 记录上游执行                                     | 本轮未重跑 oracle；projection golden 未进入目标差分消费，覆盖仍有限                                                        |
| A03 | 部分 | port-map P1 红基线及 mutation 记录；`compare.test.mjs` 比较器负例；#1170 summary 修复；#1171 失败结算回归                                  | 缺同一集成 head 红→绿链、summaryIndex 生产 mutation、持久化/UI 负例；interrupted 仍 expected fail                          |
| A04 | 部分 | `codex-driver.ts` 的 summaryIndex schema、reasoningPartKey、summaryTextDelta/终态分支（#1170）；`acp-driver.spec.ts` thought 排除（#1171） | 缺真实公开 trace、完整 item/part/phase/ordinal/lifecycle 对比；当前 completed 变体未在 P1 参数组执行，interrupted 尚未验收 |
| A05 | 部分 | #1176 统一投影已生产接线；`AIActivityTimeline.spec.ts` provider 顺序与 fold；logic parity fold/steer 测试                                  | golden 未消费；缺真实 adapter→持久化→目标投影→DOM 同源链；terminal/phase 风险仍需证明                                      |
| A06 | 部分 | 新 `AIWorkEntryRow.vue`、`AIActivityTimeline.vue` 按投影分组；旧全局聚合函数已删除；适配器 `nativeToolName`                                | 未证明各工具均无不应展示的 enum；上游工具目录/preview helper 尚薄化，缺实际 DOM 全覆盖                                     |
| A07 | 部分 | `AIActivityTimeline.vue` turn-fold 将折叠标题/耗时放同一 button；`AIActivityTimeline.spec.ts` 保留 disclosure 原断言                       | disclosure 仍 `it.fails`；缺真实浏览器几何、键盘、aria、滚动验证，不能用 DOM 单测替代                                      |
| A08 | 部分 | logic/active-tools parity 测试；组件 live timer、并发工具、失败、停止和审批测试；#1171 终态结算                                            | 缺原浏览器完整场景与新会话/无终答/并发审批/停止切换的同源恢复证据                                                          |
| A09 | 部分 | `useConversationProjection.ts`、`useAssistantStream.ts`、边界适配器；#1176 引用/组件切换                                                   | 未提交真实 persist/reopen/IPC/DTO 全链回放；坏/缺 items 诊断、混合历史、串会话仍需负例                                     |
| A10 | 部分 | port-map P2 B 三驱动能力矩阵；#1169 工具 detail；#1170 Codex summary；#1171 ACP 隐私/失败结算                                              | Pi contentIndex/restart、Claude/ACP 独立 replay、Mastra/legacy 完整回归未证实                                              |
| A11 | 缺失 | **证据线在途**：预定 `docs/internals/1165-evidence/a11`；本基准未含该产物                                                                  | 缺两端同源浅深主题折叠/展开/流式/中断截图及 DOM/交互差分；等证据 PR 合并后由主线复核补终稿                                 |
| A12 | 缺失 | **证据线在途**：预定 `docs/internals/1165-evidence/a12`；port-map P1 的 Desktop `No tests found` 不是通过                                  | 缺隔离 profile 的打包/安装版 SHA/provenance、真实请求、重载/切会话和用户可复核截图；等证据 PR 合并后由主线补终稿           |
| A13 | 部分 | #1174 已将 `run-t3-parity.mjs` 接入 `ci.yml`；runner 同时收集移植测试/比较器，失败返回由 Vitest 管理                                       | 当前门禁没有目标输出对 golden 的完整差分；本轮未核实全部分支保护 required checks 设置，不以旧 CI 数字替代                  |
| A14 | 部分 | ACP thought 入站拦截、Codex public summary only；P1 provenance 与 MIT；port-map 明列 blocked/隐私边界                                      | 缺真实 trace 脱敏与历史/权限/审批/取消全链回归；R1 未授权语义差异仍在途                                                    |
| A15 | 部分 | port-map §7/§8 函数映射与 §9 Vue 组件映射；#1176 接线；唯一投影定义计数为 1                                                                | R1/R4 待修；未完成所有范围内 helper/原断言/生产消费者的等价证明                                                            |
| A16 | 部分 | `AIMessagePanel.projectRows`→单一边界→单一算法→实际 Vue；#1176 合并；旧入口引用为 0                                                        | 缺 live/settled/reload/Web/Electron/各 provider 的实际 trace，坏 items 不静默适配为 legacy 尚未证实                        |
| A17 | 部分 | #1176 删除旧算法/行契约；本轮逐符号为 0；legacy/native 在边界进入同一算法；`agentActivity.ts` 不产行                                       | X 清单所有兼容字段消费者/单向派生未逐项闭合，缺迁移前后持久化/混合历史回归；不再声称存在旧独立投影                         |
| A18 | 部分 | Issue §0/§6、独立审查 #1175、本文重核及 R 回应；各阶段 PR 可追溯                                                                           | 缺 R1/R4 合并复核和最终生产/退出/差分门禁独立审查；A11/A12 未交付前不得关单                                                |

按上表逐行统计：**完整 0 / 部分 16 / 缺失 2**。这一统计不沿用旧审查的理由：A15–A17 的静态接管与删除已成立，保留“部分”是因为整行必需的等价、动态链路和历史兼容验收仍不齐。

## R1–R4 回应

| 审查项                | 处置与状态                                                        | 复核依据 / 待办                                                                                                                                                                                                                      |
| --------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| R1 compaction 语义    | **修复在途、待合并后复核**；任务指定分支 `fix/1165-r1-compaction` | 当前 `messages-timeline.logic.ts:179` 仍为 tag 或不区分大小写的前缀匹配；修复口径恢复固定上游三条件：user 角色、trim 后严格等于 `/compact`、无附件。合并后核对负例和豁免理由；本报告不批准旧语义差异                                 |
| R2 Nx 配置删除        | `.nx/ci-config.yaml` 已恢复；`.nx/nx-mcp-config.json` 保持删除    | 本轮读取现存 ci-config；`git show --stat 6a5321814` 确认 #1174 恢复提交。全仓隐藏文件检索 `nx-mcp-config` 在报告新增前无命中，未发现消费者；这不等于验证外部工具所有默认行为                                                         |
| R3 #1170 正文失真     | 已更正                                                            | 本轮通过 PR read 读取 [#1170 正文](https://github.com/BakerSean168/memoflow/pull/1170)，确有 **2026-12-01** 更正段：明确驱动之外还改 spec/registry，纠正旧范围与测试状态，并说明四元组 expected 的独立审查依据；早期段落由该更正取代 |
| R4 UPSTREAM.md 大小写 | **在途**，随 R1 修复单一并处理，待合并后复核                      | `packages/ai-ui/src/t3-parity/UPSTREAM.md` 仍写 `./MessagesTimeline.logic.ts`，实际为 `./messages-timeline.logic.ts`；本基准尚未修复                                                                                                 |

R2 本轮命令（全仓搜索包含隐藏文件；报告新增后须排除报告，避免把证据文字误算作消费者）：

```sh
cat .nx/ci-config.yaml
git show --stat 6a5321814
rg -n --hidden -g '!.git' -g '!node_modules' -g '!pnpm-lock.yaml' -g '!docs/internals/1165-final-report.md' 'nx-mcp-config' .
```

最后一条预期无输出、exit 1，含义是无匹配，不是扫描失败。

## 本轮核查边界与交付说明

已实际执行：`pwd`、`git branch --show-current`、`git rev-parse HEAD`、`git fetch origin`，确认基准后 `git switch -c docs/1165-final-report origin/main`；`gh issue view 1165 --json url,body` 完整读取 §0/§6；完整读取独立审查；读取上述代码/清单/CI runner/工作流与 PR #1170 正文；执行本文声明合并统计、provenance SHA256 校验、旧符号逐项检索、唯一算法定义检索、golden 引用检索及 R2 配置核查。

hash 校验可复算：

```python
import hashlib, json, subprocess
p = json.load(open('packages/ai-ui/tests/t3-parity/provenance.json'))
for group in ('sources', 'assets'):
    for item in p[group]:
        data = subprocess.check_output(['git', '-C', '/home/baker/projects/t3code', 'show', p['upstreamSha'] + ':' + item['path']]) if group == 'sources' else open(item['path'], 'rb').read()
        print(group, item['path'], hashlib.sha256(data).hexdigest() == item['sha256'])
```

本轮没有运行上游导出、产品 Vitest、浏览器、真实 provider 或 Electron 验收；不把 port-map/#1176 历史测试记录包装成本轮通过。A11/A12 证据目录在本基准未交付，R1/R4 尚未合并复核，全部 required checks 的仓库保护设置亦未核实。文档交付按任务要求先格式化、提交推送并开非草稿 PR，再执行文档/治理核查，以 PR CI 为交付门禁。本文仅为最终实施报告**草案**。
