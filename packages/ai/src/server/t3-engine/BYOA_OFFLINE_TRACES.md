# BYOA 离线 trace 语料盘点（切片 1）

> **性质声明（先读）**
>
> 本文档盘点的全部材料都是仓库内**既有离线文件/夹具**。本次没有运行任何真实 CLI，没有连接真实账号或凭证，也没有采集新 trace。文中"A 驱动 trace"均指该 spec 通过子进程回放或内联脚本合成的协议帧，**不是实采**。
>
> 三份 `t3-*.ndjson` 的实际位置是 `packages/ai/src/server/t3-engine/__fixtures__/`（任务词所说的"工作树根附近"不准确）。其中 `t3-original-web-search.ndjson` 的元数据自称 upstream replay 的 byte-identical 副本；`codex-native-research-run.ndjson` 明确标注 `deterministic-construction`，即手写构造、**不得当成录制调用**。本文不做真伪升级，只按文件现状记录。
>
> 本次只写盘点，不改驱动逻辑、不写脱敏函数、不搭差分 harness。唯一例外是仓库 `fmt --write` 对 `provider-core/driver.ts` 产生的纯换行格式化（无行为变化）：`--check --changed` 的基线包含该文件，保留格式化才能满足 0 different 终检。差分覆盖以本表为准，缺口在下文列出，不补造、不冒充。

## 1. 范围与方法

盘点对象为提交 `3e2b0a557` 上的五个驱动：

| 驱动   | 主 spec                                                     | 其他相关 spec                                                       |
| ------ | ----------------------------------------------------------- | ------------------------------------------------------------------- |
| Codex  | `codex-driver.spec.ts`                                      | `codex-app-server-transport.spec.ts`                                |
| Claude | `claude-driver.spec.ts`                                     | —                                                                   |
| Pi     | `pi-driver.spec.ts`                                         | —                                                                   |
| DSH    | `dsh-driver.spec.ts`（经统一 `provider-acp-registry` 驱动） | `provider-differential.spec.ts`、`native-rpc-transport-acp.spec.ts` |
| AGY    | `antigravity-driver.spec.ts`                                | `antigravity-login.spec.ts`、`antigravity-login-process.spec.ts`    |

判定口径：

- **✓ 直接覆盖**：该资源自身包含对应事件，且至少一个 spec 断言了该语义。
- **△ 部分/间接**：有相关帧或相关断言，但缺少该维度的完整形态（例如只有 allow 没有 deny，只有初始选择没有中途变化）。
- **✗ 无**：该资源中没有对应内容。
- 文件 trace = `__fixtures__/` 下的独立文件；内联夹具 = spec 内 `-e` 脚本或 `FakeAcp` / `FakeAntigravity`，真实存在于 spec 文件中。
- 行号均指盘点时工作树中的文件行号。

§5 的十个差分维度在全文中编号如下：

- D1 文本与工具交错
- D2 commentary / final
- D3 多个 reasoning summary
- D4 审批 allow / deny / cancel / once / always
- D5 提问单选 / 多选 / 自由文本
- D6 模型选项变化
- D7 进程退出 / 超时 / 断流 / 用户中止与 close 竞争

## 2. 文件级语料清单

目录：`packages/ai/src/server/t3-engine/__fixtures__/`

| 编号 | 文件                               | 驱动  | 来源标注                                                      | 规模   | 事件种类与会话形态                                                                                                                                                                                                                                                                   | 被谁使用                                                                                                                 |
| ---- | ---------------------------------- | ----- | ------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| F1   | `t3-original-web-search.ndjson`    | Codex | `record-codex-app-server-replay-fixture`，自称 byte-identical | 61 行  | `initialize`/`config/read`/`thread/start`/`turn/start`；userMessage → commentary `agentMessage` → 单个 `webSearch`（带 27 条 text_result）→ `final_answer`；tokenUsage；`runtime_exit` success。单轮、无审批、无 reasoning。                                                         | `codex-driver.spec.ts:117`、`:736`                                                                                       |
| F2   | `codex-native-research-run.ndjson` | Codex | `deterministic-construction`，明确声明**非录制**              | 49 行  | 单线程单轮：2 条 commentary → 1 个 reasoning（仅 `summaryIndex:0`）→ 3 个 `webSearch` → `partial_answer` → `final_answer`（Markdown 链接 + 中文表格）；tokenUsage；`runtime_exit` code 0。`metadata.phaseNote` 说明 `partial_answer` 未在 T3 夹具中观测到。                          | `codex-driver.spec.ts:74,552`、`t3-engine/runtime.spec.ts`、`packages/ai-ui/src/t3-parity/baseline-trace.parity.spec.ts` |
| F3   | `t3-reasoning-completed.ndjson`    | Codex | T3 回放夹具（仓库既有）                                       | 8 行   | `turn/started`；item `thought` 的 `summaryTextDelta`，`summaryIndex` 0 与 1；一个 `commandExecution` completed；`reasoning` completed（summary 为 `["Final summary one","Summary two"]`，与 delta 文本不同，构成完成快照纠正）；另一个仅 completion 的 reasoning；`turn/completed`。 | `codex-driver.spec.ts:139,734`                                                                                           |
| F4   | `reasoning-completed.json`         | Codex | F3 的独立期望投影（`upstreamSha 59c38681`）                   | 32 行  | 三条期望 turn-item：`Final summary one`、`Summary two`、`Completion without deltas`，ordinal 101/102/105。不是 trace，是期望序列。                                                                                                                                                   | `codex-driver.spec.ts:137`                                                                                               |
| F5   | `t3-reasoning-interrupted.ndjson`  | Codex | T3 回放夹具（仓库既有）                                       | 6 行   | `turn/started`；`summaryIndex` 0/1 的 reasoning delta；一个 `commandExecution` completed；`turn/completed` 状态 `interrupted`。没有最终 reasoning completed。                                                                                                                        | `codex-driver.spec.ts:139,735`                                                                                           |
| F6   | `reasoning-interrupted.json`       | Codex | F5 的独立期望投影（`upstreamSha 59c38681`）                   | 23 行  | 两条期望 turn-item：`Summary one`、`Summary two`，status `interrupted`。                                                                                                                                                                                                             | `codex-driver.spec.ts:137`                                                                                               |
| F7   | `agy-acp-server.cjs`               | AGY   | 测试自有的官方 ACP server 假件                                | 202 行 | JSON-RPC over stdio + 本机 loopback OAuth listener；支持 `initialize`/`authenticate`/`session/new`/`session/close`/`logout`；`session/new` 返回单一 `fixture-google-model` 的 `configOptions`。**只用于登录握手与目录探测，不产生 turn 流。**                                        | `antigravity-login-process.spec.ts:16`（真实子进程登录流程）                                                             |

补充：F4/F6 是 F3/F5 的期望投影，不单独构成 trace；F2 也被 runtime 与 UI parity 复用，但 UI 侧属于 `packages/ai-ui`，不在本次五驱动范围内。

## 3. 各驱动 spec 与内联夹具

### 3.1 Codex

- `codex-driver.spec.ts`：真实子进程 `NativeRpcTransport` + `-e` 脚本。可识别的内联夹具：
  - 通用 `driver(extra)` 脚本（`:27-67`）：`turn/start` 后发 `agentMessage` delta，并主动发 `item/commandExecution/requestApproval`（`:48`），用于审批与恢复。
  - `fixtureDriver(fixture)`（`:74-113`）：把 `__fixtures__/*.ndjson` 的 `emit_inbound` 帧按序回放，是 F1/F2/F3/F5 的驱动器。
  - 失败/配额脚本（`:260-303`）：`turn/completed failed`、JSON-RPC 429、`insufficient_quota`。
  - MCP 工具脚本（`:383-444`）：`mcpToolCall` 与 `commandExecution` 活动，断言参数不泄漏。
  - 重复 delta/未知通知脚本（`:639-669`）。
  - 图片输入脚本（`:704-729`）。
- `codex-app-server-transport.spec.ts`：真实子进程的传输层边界——分片 UTF-8、请求超时、非零退出、未支持 server request、超大未终止帧（`:19-64`）。

### 3.2 Claude

- `claude-driver.spec.ts`：全部为 `ClaudeQueryFactory` 内联假 SDK，无独立 trace 文件。
  - `resumes the SDK session...`（`:134-225`）：resume、MCP 注入、`canUseTool` allow、文本 delta、单次 stream。
  - 四种 runtimeMode 的桥权限（`:226-342`）：`PreToolUse` hook 对 MCP 业务工具 allow/deny。
  - 权限卡片 signal 过期（`:344-382`）：`request_resolved: cancelled`。
  - effort 传递（`:96-132`）、会话/账号切换拒绝（`:29-54`）、错误归一化（`:447-518`）。

### 3.3 Pi

- `pi-driver.spec.ts`：内联 `-e` 脚本。
  - 主流程（`:28-110`）：`get_state`/`get_available_models`/`set_model`/`prompt`；发 `extension_ui_request` `method:'input'`，回答自由文本后出 `text_delta`，resume + 清理临时目录。
  - 超时 UI（`:180-221`）：`confirm` + `timeout:20`，过期后 `request_resolved: cancelled`，迟到回答被拒。
  - 非零退出（`:143-156`）、鉴权失败（`:157-179`）、空目录（`:223-253`）、诊断脱敏（`:255-299`）。

### 3.4 DSH

- `dsh-driver.spec.ts`：`FakeAcp` 内联实现，无独立 trace 文件。
  - 主流程（`:171-255`）：`session/new` → `session/prompt` 发 `tool_call` 与 `session/request_permission`（allow_once/reject_once）→ `tool_call_update completed` → `agent_message_chunk`；第二轮 `session/resume` 并轮换 MCP token。
  - 拒绝写权限（`:402-424`）：`reject_once`，并拒绝迟到 approve。
  - 模型路由（`:321-400`）：未在目录中的模型、以及 ACP 未实际选中的模型都应在 prompt 前失败。
  - 分类失败（`:257-296`）、脱敏（`:298-319`、`:443-487`）、工具 operation 映射（`:489-507`）。
- `provider-differential.spec.ts`：断言 `agent_thought_chunk` 不进入公开 summary；统一 ACP 引擎覆盖 DSH/AGY 离线回放（旧 `acp-driver.spec.ts` 已随 `acp-driver.ts` 在 Slice 3 退场）。

### 3.5 AGY（Antigravity）

- `antigravity-driver.spec.ts`：`FakeAntigravity` 内联实现。
  - 目录/登录（`:218-321`）：缓存 OAuth、`thinking_level` 映射、缺失登录、缺失可执行文件。
  - 选型与流（`:323-397`）：只选已广告模型，文本流 + completed。
  - full-access / resume（`:399-449`）：`session/set_mode` yolo，恢复时回 default。
  - 提问（`:452-487`）：`interaction_*` toolCall 映射为单问题单选，非法/重复回答被拒。
  - 取消（`:489-513`）：pending permission 被 cancel，迟到批准被拒；`:515-562` 覆盖 preflight 与 close 竞争。
  - 工具类型（`:587-650`）：`tool_call`/`tool_call_update` 的 execute/edit/read 投影，过滤私有参数。
- `antigravity-login-process.spec.ts`：用 F7 走真实子进程完成 OAuth callback、模型校验、refresh 与 sign-out（`:69-132`）。
- `antigravity-login.spec.ts`：登录状态机单测（`FakeTransport`），不产生 turn 事件。

## 4. §5 维度覆盖表（逐份打勾）

图例：✓ 直接覆盖；△ 部分/间接；✗ 无。

| 资源                                        | D1 文本/工具交错 | D2 commentary/final | D3 多 reasoning summary | D4 审批 allow/deny/cancel | D5 提问单选/多选/自由文本 | D6 模型选项变化 | D7 退出/超时/断流/中止 |
| ------------------------------------------- | ---------------- | ------------------- | ----------------------- | ------------------------- | ------------------------- | --------------- | ---------------------- |
| F1 `t3-original-web-search.ndjson`          | ✓                | ✓                   | ✗                       | ✗                         | ✗                         | ✗               | △                      |
| F2 `codex-native-research-run.ndjson`       | ✓                | ✓                   | △                       | ✗                         | ✗                         | ✗               | △                      |
| F3 `t3-reasoning-completed.ndjson`（+F4）   | △                | ✗                   | ✓                       | ✗                         | ✗                         | ✗               | ✗                      |
| F5 `t3-reasoning-interrupted.ndjson`（+F6） | △                | ✗                   | ✓                       | ✗                         | ✗                         | ✗               | ✓                      |
| I-Codex（`codex-driver.spec.ts` 内联）      | ✓                | ✗                   | ✗                       | △                         | ✗                         | △               | △                      |
| I-Claude（`claude-driver.spec.ts` 内联）    | ✓                | ✗                   | ✗                       | ✓                         | ✗                         | △               | ✗                      |
| I-Pi（`pi-driver.spec.ts` 内联）            | △                | ✗                   | ✗                       | △                         | △                         | ✗               | △                      |
| I-DSH（`dsh-driver.spec.ts` 内联）          | ✓                | ✗                   | ✗                       | △                         | ✗                         | △               | ✗                      |
| I-AGY（`antigravity-driver.spec.ts` 内联）  | ✓                | ✗                   | ✗                       | △                         | △                         | △               | △                      |

### 4.1 打勾依据

- **F1**：`item/started` + `agentMessage/delta` 的 commentary（`:28-47`）→ `webSearch`（`:49-50`）→ `final_answer`（`:52-57`），D1/D2 直接成立。`runtime_exit status:"success"`（`:61`）只有正常退出，没有失败/中止，D7 记 △。
- **F2**：commentary → reasoning → 3×webSearch → partial → final（`:12-45`），D1/D2 成立；reasoning 只有 `summaryIndex:0`（`:17-21`），D3 记 △。`runtime_exit code:0`（`:48`）无异常路径，D7 记 △。`partial_answer` 的 `phaseNote` 明确说未在真实上游观察到，不能当作已确认协议。
- **F3**：`summaryIndex` 0/1 的 delta（`:2-4`）、completed summary 与 delta 文本不一致（`:6`）、仅 completion 的 reasoning（`:7`），D3 成立。没有 `agentMessage`，D1 记 △（reasoning 文本 + 工具）。有 `turn/completed`，但没有进程退出/中止，D7 记 ✗。
- **F5**：`summaryIndex` 0/1（`:2-4`）→ command（`:5`）→ `turn/completed status:"interrupted"`（`:6`），D3 与 D7（中断语义）成立。注意：`codex-driver.spec.ts:133` 的 `it.fails` 表明当前适配器尚未保留 interrupted turn 的 reasoning summary，属于已知 P1 基线差异（#1165），不是语料缺口。
- **I-Codex**：MCP 工具/命令 + 文本 delta（`:383-444`）；审批只测 `approve_once`（`:305-333`、`:501-536`），没有 turn 级 deny/cancel，D4 记 △。effort/serviceTier 只在 turn 起始转发（`:446-462`），D6 记 △。失败探针与传输层超时/非零退出/超大帧（`codex-app-server-transport.spec.ts:19-64`）覆盖了 D7 的一部分，但没有流中断或用户中止，D7 记 △。
- **I-Claude**：工具审批 + 文本（`:134-225`），D1 成立；hook 的 allow/deny（`:226-342`）与 signal 过期 cancel（`:344-382`）使 D4 成立。effort 只在 query 起始传入（`:96-132`），D6 记 △。没有进程退出/超时/中止，D7 记 ✗。
- **I-Pi**：`extension_ui_request` + 文本 delta（`:28-110`），但没有工具执行项，D1 记 △；`confirm` 超时取消（`:180-221`）只覆盖 cancel，D4 记 △；单问题自由文本（`:28-110`）覆盖 D5 的自由文本，单选/多选缺，D5 记 △；非零退出与 UI 超时覆盖 D7 一部分，记 △。
- **I-DSH**：tool_call → permission → tool completed → text chunk（`:171-255`），D1 成立；allow 与 deny（`:171-255`、`:402-424`）覆盖 allow/deny，cancel 无，D4 记 △；模型目录/未选中路由（`:321-400`）不是中途变化，D6 记 △；没有退出/超时/中止，D7 记 ✗。
- **I-AGY**：tool kind + text（`:587-650`），D1 成立；allow 与 cancel（`:452-513`）覆盖，无显式 deny，D4 记 △；单问题单选（`:452-487`）记 △；模型/effort 初始选择（`:251-291`、`:323-357`）不是中途变化，D6 记 △；cancel/close 竞争（`:489-562`）覆盖用户中止与 close，但无进程退出/超时/断流，D7 记 △。

## 5. §5 其余维度（补充表）

| 资源     | 完成快照纠正 delta                       | 重复/乱序事件                | 审批 once/always       | resume/load | 断流/close 竞争               | raw thought 丢弃                        |
| -------- | ---------------------------------------- | ---------------------------- | ---------------------- | ----------- | ----------------------------- | --------------------------------------- |
| F3       | ✓（`Summary one` → `Final summary one`） | ✗                            | ✗                      | ✗           | ✗                             | ✗                                       |
| I-Codex  | △（completed 文本覆盖 delta，`:639`）    | △（重复 delta 去重；无乱序） | ✗（只有 approve_once） | ✓（`:501`） | ✗                             | ✓（差分断言不含 `raw thought`，`:766`） |
| I-Claude | ✗                                        | ✗                            | ✗                      | ✓（`:134`） | ✗                             | ✗                                       |
| I-Pi     | ✗                                        | ✗                            | ✗                      | ✓（`:28`）  | ✗                             | ✗                                       |
| I-DSH    | ✗                                        | ✗                            | ✗                      | ✓（`:171`） | ✗                             | ✓（`provider-differential.spec.ts`）    |
| I-AGY    | ✗                                        | ✗                            | ✗                      | ✓（`:411`） | ✓（cancel/close，`:489-562`） | ✓（`provider-differential.spec.ts`）    |

## 6. 缺口清单（不补造）

1. **D2 commentary/final 只有 Codex 有真实 phase**。F1/F2 覆盖 `commentary`/`partial_answer`/`final_answer`；Claude、Pi、DSH、AGY 的公开事件一律 `phase:'unknown'`，没有对应 trace。`partial_answer` 本身也未被真实上游确认（F2 自述）。
2. **D3 多 reasoning summary 只有 Codex 两份小夹具**。F3/F5 各含 `summaryIndex 0/1`；F2 只有单条；其他四驱动没有 reasoning summary 夹具。且 interrupted 保留目前是 `it.fails`（#1165），属于适配器未达标，不是材料缺失。
3. **D4 审批矩阵不全**。没有 always/持久授权；Codex 内联只测 allow，Claude 有 allow/deny/cancel，DSH 有 allow/deny，Pi 只有 confirm 超时取消，AGY 只有 allow/cancel、无显式 deny。没有任何一条 trace 同时覆盖 allow→deny→cancel 的连续决策。
4. **D5 提问形态单一**。只有 Pi 覆盖自由文本（单问题单值）；AGY 覆盖单问题单选；Claude/Codex 代码支持多问题（`codex-driver.ts:879`、`claude-driver.ts:478`）但 spec 无测试；**没有任何多选（multi-select）或一次多问题的 trace**。
5. **D6 没有中途模型选项变化**。现有材料只验证初始 model/effort/serviceTier 的转发与非法值拒绝，没有"会话进行中切换模型/effort 并观察后续 turn"的 trace。
6. **D7 的退出/断流没有协议级 trace**。进程非零退出、请求超时、超大未终止帧只在 `codex-app-server-transport.spec.ts` 的传输层内联脚本中；Pi 有非零退出与 UI 超时；没有"turn 中途 EOF/断流"的 ndjson。用户中止主要由 AGY cancel/close 覆盖，Codex F5 是 interrupted 终态；Claude/Pi/DSH 没有 turn 级用户中止 trace。
7. **真实采集为零**。F2 是手写构造，F1/F3/F5 是仓库既有 T3 回放夹具；本次没有新增任何录制。任何"已验证真实 provider"的说法都不能引用本表。
8. **没有多轮/跨 resume 的连续 trace**。resume 只在各驱动的内联脚本里单次验证，没有"同一会话多轮 + resume 后继续"的完整回放材料。
9. **没有乱序事件**。只有 Codex 的重复 delta 去重（`:639`），没有乱序到达的夹具。

## 7. 结论

现有离线语料足以支撑 Codex 的文本/工具交错、commentary/final、多 reasoning summary 与完成快照纠正，以及五驱动各自的单点审批/取消/恢复路径；但**不足以**声称覆盖审批全矩阵、多选/多问题、运行中模型选项变化、进程退出/断流，也没有任何真实采集。后续差分 harness 若需要这些维度，必须先补造带明确"构造"标注的夹具或安排隔离环境录制，不能把本表的 ✓ 当作端到端验收。

## 8. 脱敏规则

本节是切片 1 第二片新增的实现说明，对应确定性脱敏函数；上一节与第 1 节关于"本次只写盘点"的表述仍指盘点当时的状态。

**落点**：`packages/ai/src/server/t3-engine/provider-core/sanitize-trace.ts`，导出纯函数 `sanitizeTrace(text: string): string`。输入与输出均为 NDJSON 文本；测试在同目录 `sanitize-trace.spec.ts`，用 F1、F2、F3、F5 四份既有 fixture 验证。本函数只做脱敏，不做归一化差分、不搭 harness、不改任何驱动。

规则（与实现逐条对应）：

1. **行与结构不变**：按 `\n` 逐行处理，空行原样保留；每行 `JSON.parse` 后递归只替换“值”，键名、键序、行序、事件数量不变。非 JSON 行按普通文本走第 8 条清洗后原样保留。
2. **ID 键按首次出现顺序归一化**：键名为 `id`、`*Id`、`*ID`、`*_id` 且值为非空字符串时，首次出现的原始值映射为 `<id:1>`，第二个不同值映射为 `<id:2>`，依此类推；同一原始值始终得到同一编号。数字型 ID（如协议请求/响应的 `frame.id`）保持原值，以维持请求配对。空值、`null` 保持。
3. **session/账号/机器身份整值移除**：`sessionId`、`session_id`、`accountId`、`account_id`、`installationId`、`installation_id`、`processId`、`userAgent`、`email`、`username`、`hostname`、`machineId`、`machineName`、`accountFingerprint`、`fingerprint`、`serverName`、`displayName` 的值替换为 `<redacted>`（`null` 保持）。session 身份按值移除，不与第 2 条的事件 ID 序列混用。
4. **凭证整值移除**：`accessToken`、`access_token`、`refreshToken`、`refresh_token`、`idToken`、`id_token`、`apiKey`、`api_key`、`clientSecret`、`client_secret`、`password`、`secret`、`token`、`authorization`、`cookie`、`set-cookie` 的值替换为 `<redacted>`（`null` 保持）。
5. **绝对路径替换**：键名为 `cwd`、`path`、`home`、`homePath`、`homeDir`、`codexHome`、`configDir`、`executablePath`、`executable`、`workspaceRoot`、`rootDir`、`sessionPath`、`grantRoot`、`runtimeWorkspaceRoots`、`writableRoots`、`instructionSources` 且值为绝对路径（`/`、盘符、UNC 或 `~/` 开头）时，整值替换为 `<path>`；数组逐元素处理。
6. **时钟/时间戳归零**：键名匹配 `*At`、`*AtMs`、`*_at`，或为 `durationMs`、`timestamp`、`ts` 时，数字/字符串值统一替换为 `0`（`null` 保持）。不保留原始时刻与耗时。
7. **其余字符串做自由文本清洗**：UUID、`msg_` 后接至少 16 位十六进制、`exec-` 后接十六进制/UUID → `<id>`；`sk-`、`ghp_`/`gho_`/`ghu_`/`ghs_`/`ghr_`、`AKIA`、`Bearer`/`Basic` 后接凭据正文 → `<redacted>`；邮箱 → `<redacted>`；家目录、`/workspace`、`/tmp`、`/var`、`/mnt`、`/private`、`/opt`、`/srv`、`/etc`、`/usr` 等绝对路径以及 `~/`、Windows 盘符路径 → `<path>`。URL 的 `https://` 不会被当作路径。
8. **确定性与幂等**：步骤 2 的编号状态在整份 trace 内只初始化一次；同一输入两次调用返回字节一致的结果，已脱敏结果再次脱敏不变。占位符固定为 `<id:N>`、`<id>`、`<path>`、`<redacted>` 与 `0`。

边界：规则不脱敏提问/回答正文、事件种类、phase、ordinal、token 用量、模型名等语义内容；路径、凭证、邮箱、UUID 出现在正文中时仍会被第 7 条清洗。该函数不判断两份 trace 是否等价，也不替代真实采集或 §5 的逐维度验收。
