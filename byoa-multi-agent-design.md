# BYOA 多 Agent 与 Mastra 退役设计

## 1. 范围、基线与结论

本阶段仅调研与设计，不修改业务代码，不推送、不创建 PR。用户已定：外部 Agent 是唯一 AI 执行方向；Mastra 整体移除；对外出口沿用单一聚合 `memoflow` MCP server 和 LocalToolBridge。下文的待裁定项不重新打开这三项决定。

复核日期：2026-12-03。MemoFlow 工作树 `/home/baker/.t3/worktrees/memoflow/memoflow-byoa`，分支 `refactor/byoa-multi-agent`，HEAD `92036c16f422ae6e90eba89c3ad50f7f3232cd63`。所有本仓 `文件:行号` 均指这个提交，不把 S4 的旧基底当作当前事实；本次未另行切换 MemoFlow 主干。

T3 Code 克隆 `/home/baker/projects/t3code` 已切 main 并完成 `git pull --ff-only`，阅读 SHA **`dfba2c3b056816d0817fc9bfa2203689fa6b4469`**。原本地 main `0b42e2e2` 与远端分叉，首次 ff-only 失败；先以 `research-preserved-main-0b42e2e2` 保留本地分支，再让 main 指向 origin/main，二次 ff-only 成功。没有丢弃原提交。

**推荐混合路线：ACP 官方 TypeScript SDK 承担稳定协议编码，官方 registry 提供候选清单；按 T3 文件边界复刻 provider 注册、ACP 会话/事件适配及必要的原生 Codex/Claude/Pi 适配，改写 Effect/React/T3 产品依赖为 MemoFlow 端口。现有 LocalToolBridge、权限与领域 owner 保留。每个驱动完成差分验证就替换并删除相应旧驱动，不留可选择的双实现。** SDK 与 T3 的 effect-acp 不能同时充当传输真值。Antigravity 的 v2 例外须隔离并保留现有行为证据，不能强塞进 stable v1。

“多 Agent”首先指多种外部执行器、多个命名实例可选；不自动增加自主拆任务、Agent 互相委派或第二套调度运行时。实施需求与验收转交 GitHub Issue；此根目录文档是用户指定交付物，不增加 docs 下的任务日志。

## 2. 当前代码盘点

### 2.1 已有实现并非只有三个 driver

| 证据（本仓相对路径）                                                              | 已核实事实                                                                                                  |
| --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `packages/ai-contracts/src/api/local-agent.dto.ts:32`                             | driver 枚举为 codex、claude、pi、dsh、antigravity 五种。                                                    |
| `packages/ai/src/server/local-agent/local-agent-runtime.ts:46`、`:93`、`:562`     | 四个实现类；统一形状是 `probe / run / respond / cancel / close`，DSH 与 Antigravity 共用 AcpDriver。        |
| `packages/ai/src/server/local-agent/acp-driver.ts:242`、`:302`                    | 当前 ACP driver 显式只接 DSH/Antigravity；分别 protocolVersion 1/2。不能声称已是任意 ACP provider。         |
| `packages/ai/src/server/application/agent-instance/agent-instance.registry.ts:53` | Web 默认仅 mastra；Desktop 有 mastra 加五种外部 driver，已有实例注册权威，不另建实例数据库。                |
| `packages/ai/src/server/local-agent/THIRD_PARTY_NOTICES.md:3`                     | 现有 driver 曾参考 T3，但采用自有 Node transport，没有嵌入 Effect；不能把它称为已完成最新 T3 的逐文件复刻。 |

### 2.2 一个 driver 的完整构成

下表路径前缀为 `packages/ai/src/server/local-agent/`。

| 环节      | Codex                                                                                             | Claude                                                                                | Pi                                                                                                                  | ACP（现有）                                                                                            |
| --------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| 配置/启动 | `codex-driver.ts:291` connect：app-server、home、身份指纹；run 中注入会话 MCP config              | `claude-driver.ts:106` connect；SDK query 指向用户 CLI、home、resume；`:169` HTTP MCP | `pi-driver.ts:78` connect；`--mode rpc`、关闭自动扩展，临时扩展目录，session 参数                                   | `acp-driver.ts:242` spawn；`:302` initialize/capabilities；Antigravity 临时目录与缓存 OAuth，DSH home  |
| MCP 注入  | `codex-driver.ts:456` run 中 `mcp_servers.memoflow`                                               | `claude-driver.ts:169` `mcpServers.memoflow`，注册工具名单过滤                        | `pi-driver.ts:34` 扩展 `registerMcpServer`；`:102` 会话内名称实际为 `memoflow_<uuid>`，同一聚合桥，并非字面固定名称 | `acp-driver.ts:317` `mcpServers` HTTP Bearer，缺 HTTP capability 直接失败                              |
| 会话/turn | `codex-driver.ts:410` run；thread start/resume、turn/start、native ID 与账户指纹绑定              | `claude-driver.ts:297` run、`:357` consume，SDK init/stream/result，恢复与身份检查    | `pi-driver.ts:124` get_state、模型发现；run 中 set_model/prompt，原生 JSONL session                                 | `acp-driver.ts:327` session/resume 或 new，`:407` run、set_model/config_option、prompt                 |
| 事件      | `codex-driver.ts:85` 统一 NativeAgentEvent；`:599` reasoning summary；item identity/phase/ordinal | `claude-driver.ts:357` SDK streaming 与 tool activity；主要匿名 delta                 | `pi-driver.ts` notification/message/tool 映射，经 NativeItemStream                                                  | `acp-driver.ts:531` 起 session/update 文本与工具活动；不持久化无公开摘要标记的 thought                 |
| 审批/提问 | Codex server requests → request map → respond                                                     | `claude-driver.ts:217` canUseTool、`:465` permission，AskUserQuestion 转问题          | `pi-driver.ts:34` tool_call extension；`:261` extension_ui_request，confirm/select/input 等映射                     | `acp-driver.ts:67` permission options schema，requestPermission → 原选项 ID；通用 elicitation 尚需补齐 |
| 取消/回收 | run signal、turn interrupt、关闭进程                                                              | `claude-driver.ts:552` cancel、`:561` close，清 pending                               | Pi cancel/abort、清 UI timer、删除临时扩展                                                                          | `acp-driver.ts:710` 正常 close session；cancel 不等待该回合，清 pending/临时资源                       |

公共传输 `native-rpc-transport.ts:107` 默认请求超时 30 秒；`:271` 先结束输入，再 300ms TERM、1000ms KILL，兼顾 Windows 进程树。ACP Antigravity 请求与 runtime probe 上限 90 秒，其他 probe 为 30 秒（`local-agent-runtime.ts:1164`）。这些是通用请求/probe 上限；ACP prompt 另设 300 秒（`acp-driver.ts:495`），Codex/Claude 的流式 turn 不共享该定时语义，不能把 30 秒当成所有模型 turn 的截止时间。Pi 的 UI 请求计时依据 agent 提供值（`pi-driver.ts:291`）。

runtime 的顺序是：实例/连接与模型检查（`local-agent-runtime.ts:1329`）→ 持久化 user/assistant 占位 → 打开本次桥 grant（`:1525`）→ MCP 连通性检查（`:1575`）→ `driver.run`（`:1636`）→ native session 绑定（`:1664`）→ 标准 AssistantRuntimeEvent 及历史写入（`:1680` 至 `:1944`）→ finally revoke（`:1949`）。runtime 还合并业务审批与原生事件，不能仅复制 provider 文本输出。

MCP 安全边界已存在：`local-tool-bridge.ts:365` loopback 监听，`:523` Bearer 解析，`:570` 每请求/事务授权与活性复核，`:462` 审计包装，`:838` 会话 grant；外部持久客户端另有摘要凭证与逐请求 scopes。`:160` 表明审计 sink 可选，不能把“有审计代码”误报为所有部署必然持久审计。保留现有桥，禁止 provider 自行获得数据库或重放业务调用。

### 2.3 新增一个 Agent 今天要改什么

原生新协议：新增 driver 与 spec；runtime import/factory、native-executable 的启动表、native-identity 的身份规则；`local-agent.dto.ts` driver 枚举与 DTO；agent-instance registry 的名称/默认实例及 Web 校验；设置页的 driver 标签、连接表单、能力/模型选项；必要的 API/IPC schema/fixture 和 notices。先用 `rg` 按枚举 exhaustiveness 检查全链，不能只改一个 switch。

当前四个 driver 分别 **940 / 568 / 348 / 735 行**（Codex / Claude / Pi / ACP，`wc -l` 含空行注释）；这是现状量级，不是工作量承诺。估算每个新私有协议 350–950 行实现、相近量级测试，涉及约 8–15 个生产文件，3–7 工程日加平台验证；简单 ACP provider 当前仍需修改 DSH/Antigravity 限定、启动与身份分支，约 100–300 行并补合同测试，1–3 日。登录、终端/fs、非 HTTP MCP、私有 ask-user 语义会使估算失效。估算是设计判断，未实施计时。

### 2.4 能力差异与现有 UI

UI 已固定复刻 T3 `59c38681cac474c9e627559c501ee8d7d59e6ed5` 的 timeline 逻辑（`packages/ai-ui/src/t3-parity/UPSTREAM.md:4`），与本次研究 provider 的新 SHA 不同；不能顺手升级 UI 基线。`useAssistantStream.ts:532 / :552 / :579` 消费 request、reasoning、item completion，`assistant-events.dto.ts:36` 是公开 envelope 真值。

| 能力           | 当前差异                                                                                                                                      | 设计规则                                                                                                    |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| 文本/活动/阶段 | Codex 有 item/turn/phase/ordinal；Claude/Pi/ACP 仍可能匿名 delta/activity                                                                     | 适配层稳定 itemId、ordinal、phase；缺失阶段用 unknown，禁止猜 final。完成快照覆盖累计 delta，避免回放重复。 |
| reasoning      | Codex public summary 可展示；ACP thought 缺摘要标记，现实现丢弃                                                                               | 保留公开摘要边界，不能为了 T3 新版一致而展示原始思考。                                                      |
| 审批           | Codex sandbox/request；Claude canUseTool；Pi extension UI；ACP permission options                                                             | 保留原生选项 ID/一次或持久 scope，未知权限 fail closed；业务 MCP 写权限继续由桥独立裁决。                   |
| ask-user       | Codex requestUserInput、Claude AskUserQuestion、Pi UI；ACP permission 不等于问卷                                                              | 映射单/多选与自由文本、取消和 resolved；不支持则声明能力不足，不把“允许工具”伪装为回答。                    |
| 模型/思考强度  | Codex models list 有 effort/tier；Claude 由 SDK models/effort；Pi 当前发现模型、未实现 modelOptions；ACP configOptions 与 model/mode 动态返回 | 只展示实测/协商选项，不能统一硬编码 low/high；服务档位不是思考强度；保存选择前验证 capability revision。    |
| 恢复/附件      | 原生 session 受 home/身份绑定；ACP loadSession/resume 可不同；HTTP MCP、image 能力非必有                                                      | 分别标注 resume/load/list/image/MCP transport；身份变化拒绝恢复，不静默创建新会话冒充延续。                 |

### 2.5 Mastra 六类职责复核与 S4 差异

`rg --files` 为 **85 个文件**，直接含 `@mastra/` import 的文件 **44 个**；S4 的 48 个不适用于该提交。`packages/ai/package.json:37 / :47 / :54 / :55` 仍有 memory/pg/core/libsql 四个直接依赖。

| 职责                                 | 落点与调用方证据                                                                                                                                                                                                          | 数据落点/与 S4 的差异                                                                                                                                                                                                                                                |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 内置循环/流式/审批/问答              | `mastra/runtime/mastra-ai.runtime.ts:137`，`:190` Memory，`:255` controller，`:282` Mastra；`agents/memoflow-assistant.ts:18` Agent；API/桌面 `runtime/compose-ai.ts:196 / :137`                                          | 内置 Assistant 依旧唯一 Mastra 执行，但 BYOA 已独立运行；标题生成也依赖它（`server/infrastructure/ai.module.ts:552`），不能只删 chat。                                                                                                                               |
| Goal/Task/Knowledge durable workflow | `mastra-durable-workflow.runtime.ts:66 / :192 / :224 / :252`；三个 workflow 的 execute 在 `goal-create.workflow.ts:175`、`task-create.workflow.ts:128`、`knowledge-capture.workflow.ts:124`；各 planner 用 Agent.generate | workflows store 保存状态；Goal review/lease、Task external apply、Knowledge 自动 apply 各异，不能把三条视为完全相同的聊天模板。API `ai-workflow.routes.ts:30`、Electron `handlers/workflow.ts:32`、`goal-ui/GoalDialog.vue:365`、AI UI workflow composables 都调用。 |
| 线程与消息历史                       | `assistant-history.service.ts:122` 明确 Memory 为内置历史权威；`mastra-ai.runtime.ts:507`；本地 runtime `:1311 / :1440` 自有 store                                                                                        | Desktop `apps/desktop/src/main/main.ts:764` 指 `storage/mastra.db`；API PostgreSQL，见 `storage.ts:179`。S4 “transcript 真值”必须限定内置会话，BYOA 不在 mastra.db。                                                                                                 |
| workflow snapshot/Goal 事件          | `mastra-durable-workflow.runtime.ts:151` workflows store、`:400` 取 snapshot；`storage.ts:14 / :148` 自定义 PG/LibSQL store；goal-workflow-events.*                                                                       | snapshot 是未完成 run 的恢复真值；Goal 事件源独立表/registry 挂到 composite store，属于同一存储生命周期，不可随 DB 文件整体丢弃。                                                                                                                                    |
| 产品工具/Ask User/权限               | `tools/product-tools.ts:38 / :250 / :267` createTool/分类校验；`ask-user-tool.ts`；`product-tool-policy.ts:21`；controller 执行                                                                                           | 业务写最终仍经领域 mutation ports。BYOA 已有 `apps/desktop/src/main/modules/ai/local-agent-tools.ts:277`，其中 `:337` Knowledge drafts、`:594` draft create，不是零起点。原生审批不是产品授权的替代品。                                                              |
| 模型解析/Provider/SecretVault        | `models/model-resolver.ts:15 / :24 / :137`；assistant resolver `memoflow-assistant.ts:55`；compose 注入                                                                                                                   | 解析器依赖 Provider config repo、SecretVault；删除 Mastra 不等于删除平台所有 secret/index 能力。`ai.module.ts:483 / :565 / :693` 还存在 OpenAI-compatible、Knowledge query、analytics 能力，BYOA 唯一执行要求需覆盖这些旁路。                                        |

另外，`apps/api/src/server.ts:420` 的 `EAG_ASSISTED_ENABLED` 明确强制 workflowRuntime；`ai.module.ts:767` 仍硬编码 capabilities mastra；`ai-capabilities.dto.ts:4` runtimeMode 是 literal mastra；`agent-instance.dto.ts:8` 包含 driver mastra。治理 `tools/governance/architecture-surface-manifest.json:123` 锁定类/组合，ADR-120 仍保留内置 Mastra。S4 对这些风险的判断仍成立。

## 3. 三条路线的实证比较

### 3.1 开源库、注册表与其他项目

以下在线信息为 2026-12-03 访问 GitHub API、原始 README/LICENSE/agent.json 的结果。日期是 repository pushed_at（不是兼容性或发布质量保证）。只选宽松许可库/代码；闭源 Agent 仅作为用户安装的外部进程候选，不复制其代码或随包分发。registry 的 Apache 许可证不会自动覆盖每个 Agent。

| 仓库与许可                                                                                                                        | 语言/活跃度                                                   | 覆盖与接入形态                                                                                                                                    | 结论                                                                                                                                                                    |
| --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [官方 TS SDK](https://github.com/agentclientprotocol/typescript-sdk)，Apache-2.0                                                  | TS，11-28 推送                                                | `@agentclientprotocol/sdk` stable v1，另有 experimental v2；提供协议连接/类型，不提供安装、模型库、登录或产品事件适配                             | 可依赖，锁版本。用 capability negotiation；不默认 unstable。                                                                                                            |
| [官方 registry](https://github.com/agentclientprotocol/registry)，Apache-2.0                                                      | JSON/脚本，12-02 推送                                         | 覆盖下表八类；agent.json 给命令/包/版本/平台哈希/许可证；[README](https://github.com/agentclientprotocol/registry/blob/main/README.md) 给索引 URL | 可复用清单/验证规则，不是可直接替代 MemoFlow driver 的 TS provider SDK。CDN index 本次返回 403，已改读 GitHub 条目，实施必须验证下载与离线缓存。                        |
| [Claude ACP](https://github.com/agentclientprotocol/claude-agent-acp)，源码 LICENSE 为 Apache-2.0，但 registry 条目标 proprietary | TS，12-02 推送                                                | Claude 单一 adapter/外部进程，包含下游 Claude SDK 约束                                                                                            | wrapper 源码可按 Apache-2.0 候选复用；registry 标记与源码不同，不能据 wrapper 许可推导下游 SDK/CLI 可分发。推荐仍维持用户 CLI + 现有 SDK 原生路径，实施时核验依赖条款。 |
| [当前 Codex ACP](https://github.com/agentclientprotocol/codex-acp)，LICENSE 为 Apache-2.0（API NOASSERTION）                      | TS，12-02 推送                                                | Codex ACP 外部适配；旧 `zed-industries/codex-acp` 是 Rust，07-22 后无新推送                                                                       | 可作外部候选/协议样本，不误用旧 Rust 仓；原生 app-server 保真度更高，无须强制降为 ACP。                                                                                 |
| [AionUi](https://github.com/iOfficeAI/AionUi)，Apache-2.0                                                                         | TS，11-05 推送                                                | [readme](https://github.com/iOfficeAI/AionUi/blob/main/readme.md) 列八类目标及 Pi 等，外部走 ACP；含桌面 UI、内置 aionrs 和 leader/team 编排      | 覆盖广但不是独立 driver 依赖库；只能摘取核验后的适配代码。不选其内置 runtime/编排，避免重建已决定删除的执行权威。                                                       |
| [AgentAPI](https://github.com/coder/agentapi)，MIT                                                                                | Go，09-13 推送；README 已声明 deprecated/no longer maintained | Claude、Codex、Gemini、OpenCode、Goose、Copilot、Aider、Q/Amp/Cursor 等；Qoder/CodeBuddy 未列。HTTP 服务包装终端模拟/按屏幕差分拆消息             | 排除。另加服务及 TUI 私有解析会损失 item/审批语义；许可证宽松也不能抵消停止维护。                                                                                       |

官方 registry [12-01 protocol matrix](https://github.com/agentclientprotocol/registry/blob/main/.protocol-matrix/latest.md) 有 42 个 Agent，41 个 initialize 成功，26 个 new 返回 auth_required。此结果只证明握手/广告，不是已登录的端到端工具、审批或流式验收。为防止将“被列出”当成“已支持”，首批每个 Agent 都须单独通过 §5 的验收。

| 目标        | registry 条目、接入命令及本次版本                                                                                                                                                                                                    | 协议与许可边界                                                          |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| Codex       | [codex-acp](https://github.com/agentclientprotocol/registry/blob/main/codex-acp/agent.json)，`@agentclientprotocol/codex-acp@2.13.0`                                                                                                 | TS adapter Apache-2.0；推荐原生 app-server 维持特性                     |
| Claude Code | [claude-acp](https://github.com/agentclientprotocol/registry/blob/main/claude-acp/agent.json)，0.114.0                                                                                                                               | wrapper/SDK 分开审查，registry 标 proprietary；推荐原生 SDK             |
| Gemini CLI  | [gemini](https://github.com/agentclientprotocol/registry/blob/main/gemini/agent.json)，0.72.0，`--acp`                                                                                                                               | Apache-2.0；矩阵仅 loadSession，不能强制调用 session/resume             |
| OpenCode    | [opencode](https://github.com/agentclientprotocol/registry/blob/main/opencode/agent.json)，2.4.3，`opencode acp`                                                                                                                     | MIT；先 ACP，原生 HTTP 特性缺口须有用户需求才单独引入                   |
| Goose       | [goose](https://github.com/agentclientprotocol/registry/blob/main/goose/agent.json)，1.61.1，`goose acp`                                                                                                                             | Apache-2.0；按平台 binary，MCP transport 必须探测                       |
| Qoder       | [qoder](https://github.com/agentclientprotocol/registry/blob/main/qoder/agent.json)，1.1.104，`@qoder-ai/qodercli --acp`                                                                                                             | proprietary，仅用户安装进程；不入选源码复用                             |
| CodeBuddy   | [codebuddy-code](https://github.com/agentclientprotocol/registry/blob/main/codebuddy-code/agent.json)，2.188.1，`@tencent-ai/codebuddy-code --acp`                                                                                   | proprietary，同上；矩阵仅 loadSession                                   |
| Copilot     | [CLI](https://github.com/agentclientprotocol/registry/blob/main/github-copilot-cli/agent.json) 1.0.118 与 [language-server](https://github.com/agentclientprotocol/registry/blob/main/github-copilot/agent.json) 1.576.0，均 `--acp` | proprietary，两条产品路径须明确 instance 来源，不把同名当同一可执行文件 |

CLI 版本与 12-01 matrix 不完全相同，是拉取时间不同；上线使用固定已验版本，不用 latest 执行。新增 provider 需要 MCP HTTP Bearer 或可证实的 stdio 传输支持；stdio-only 可由不含领域逻辑的转发 shim 连接现有桥，仍只有一个 memoflow server，不产生第二套业务工具出口。若不能保持鉴权/撤销语义，该 provider 暂不开放业务操作。

### 3.2 T3 实际结构与取舍

读取上述最新 SHA 源码，而不是凭旧版本文件名推断：

- `apps/server/src/provider/builtInDrivers.ts:34` 注册 Codex、Claude、Cursor、Fx、OpenCode、Antigravity、Kiro、Pi、Muse、AcpRegistry 十个 driver；Gemini/Goose/Qoder 等主要从 registry 进入，不能声称各自都有原生 driver。
- `packages/provider-core/src/server/driver.ts:132` 定义 ProviderDriver；`apps/server/src/provider/ProviderInstanceRegistry.ts:262` buildEntry，把实例配置解码并生成 provider snapshot/orchestration adapter；`:424` 关联 retired 生命周期。ProviderRegistry 管健康、目录缓存、刷新，不是模型执行循环。
- ACP 分层为 `provider-acp-registry/src/server/driver.ts`（实例与发现）、`probe.ts`/`AcpRegistrySupport.ts`（注册表/安装/探测）、`adapter.ts`（组装 flavor），以及 `provider-acp/src/server/AcpSessionRuntime.ts:1123`（进程/握手/会话）与 `adapter.ts`（session/update → turn item/request）。底层用仓内 `effect-acp`，不是直接使用官方 TS SDK。
- `provider-acp/src/server/adapter.ts:253` 识别 message/thought/tool 更新，`:3723` 分配 item ordinal，`:3745` 输出 turn_item.updated；`sessionConfig.ts:66` 生成选项描述，`elicitationForm.ts` 映射提问。Codex/Claude adapter 在 `apps/server/src/orchestration-v2/Adapters/`，Pi/OpenCode 在各 provider 包中。

T3 为 MIT（克隆 LICENSE），但内部包依赖 Effect、T3 contracts、HostProcess、MCP sessions、orchestration-v2、Git workspace 等，不能把整个仓或 provider 包直接作为“轻量库”搬进来。逐文件复刻应保留原函数/状态机/测试对应关系；依赖替换留在边界，禁止把几个大文件揉成另一个全能 driver 后宣称一一对应。

### 3.3 路线选择表

| 维度                  | 纯库/协议复用                                          | T3 逐文件复刻                                                | 当前手写模式逐个扩展                    |
| --------------------- | ------------------------------------------------------ | ------------------------------------------------------------ | --------------------------------------- |
| 覆盖                  | registry 最广；支持条目不等于完整能力                  | 原生特性 + registry，广                                      | 每接一个才多一个                        |
| 单 Agent 成本（估算） | 共用 ACP 基础 5–10 日，之后每个 1–3 日；有私有扩展更高 | 首次端口化/差分 15–30 日起，之后标准 ACP 1–3 日，原生 3–7 日 | 原生每个 3–7 日；重复维护协议与生命周期 |
| 协议稳定性            | stable v1 好；v2/unstable 必须隔离                     | 对上游 SHA 可审计，但 T3 自身持续变动、Effect 端口化有漂移   | CLI/SDK 私有变化全部自担                |
| 流式/审批/提问        | SDK 只传协议，语义映射需自己写                         | 最贴近已复刻 UI，仍需旧 UI 基线对齐及 privacy 差分           | Codex 较全，其他已有匿名事件/能力缺口   |
| 许可/依赖             | SDK/registry Apache；Agent 自身另审                    | MIT notices、较大源码维护面，避免引入全 T3 runtime           | 依赖少，但每家 SDK 条款和测试矩阵自担   |
| MCP/UI 契合           | 适配 HTTP/stdio 与 capabilities；需补 UI 语义          | 保留事件结构；剥离 T3 MCP 产品逻辑接 LocalToolBridge         | 已接桥，扩展 enum/switch 持续增长       |

推荐混合而非纯手写：用 SDK 避免自己维护标准 JSON-RPC schema，用 T3 状态机/测试保留 timeline/审批语义，用现有平台 owner 与桥保留业务契约。现有实现只作为切换前行为基线；每个 provider 一次替换，不作为永久 fallback。上述时间不含跨系统登录和数据迁移，是范围估算而非排期承诺。

## 4. 逐文件复刻映射与旧代码退出

表中 T3 路径均相对克隆根，目标前缀 **`packages/ai/src/server/local-agent/`**。一行对应一个生产源文件；同名测试随源迁移为 `.spec.ts`，保持断言语义。并非要求把未选中的 T3 产品功能全部搬来。实施 Issue 必须补全每个入选文件的依赖闭包与内容 hash，闭包之外的新来源先更新映射再编码。

| T3 源文件                                                                    | MemoFlow 目标文件                       | 端口化边界/退出项                                                                     |
| ---------------------------------------------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------- |
| `packages/provider-core/src/server/driver.ts`                                | `provider-core/driver.ts`               | Promise/AsyncIterable 端口，复用现有实例 ID/存储；不新建 registry DB                  |
| `apps/server/src/provider/builtInDrivers.ts`                                 | `built-in-drivers.ts`                   | 注册已验收驱动；替换 runtime 的硬编码 factory                                         |
| `apps/server/src/provider/ProviderInstanceRegistry.ts`                       | `provider-instance-runtime.ts`          | 仅实例资源与 retired 生命周期；配置写权仍属现有 AgentInstanceRegistry                 |
| `packages/provider-acp-registry/src/server/driver.ts`                        | `acp-registry/driver.ts`                | 发现与 runtime factory，不带 T3 settings 持久层                                       |
| `packages/provider-acp-registry/src/server/adapter.ts`                       | `acp-registry/adapter.ts`               | provider flavor 接通用 adapter                                                        |
| `packages/provider-acp-registry/src/server/AcpRegistryRuntimeCoordinator.ts` | `acp-registry/runtime-coordinator.ts`   | 同一实例会话与探测协调，替换 Effect synchronization，不新建产品调度器                 |
| `packages/provider-acp-registry/src/server/probe.ts`                         | `acp-registry/probe.ts`                 | 受限 probe，不发推理 prompt                                                           |
| `packages/provider-acp-registry/src/server/AcpRegistrySupport.ts`            | `acp-registry/registry-support.ts`      | schema/命令解析、固定版本、平台选择；首版只用用户安装 CLI，自动下载部分暂不迁入       |
| `packages/provider-acp-registry/src/server/mcpTransport.ts`                  | `acp-registry/mcp-transport.ts`         | 只选择连接现有桥的 transport                                                          |
| `packages/provider-acp-registry/src/server/authenticationState.ts`           | `acp-registry/authentication-state.ts`  | 使用现有 nativeIdentity 与隔离 home                                                   |
| `packages/provider-acp-registry/src/server/auth.ts`                          | `acp-registry/auth.ts`                  | 用户显式登录，读取目录不触发 OAuth                                                    |
| `packages/provider-acp-registry/src/server/learnedModelOptions.ts`           | `acp-registry/learned-model-options.ts` | 使用现有 snapshot revision/账户隔离规则                                               |
| `packages/provider-acp-registry/src/server/copilotAcp.ts`                    | `acp-registry/copilot-acp.ts`           | Copilot 已验证差异，按 CLI 实例配置                                                   |
| `packages/provider-acp-registry/src/server/opencodeAcp.ts`                   | `acp-registry/opencode-acp.ts`          | OpenCode ACP 特性；不同时引入原生 HTTP                                                |
| `packages/provider-acp/src/server/AcpSessionRuntime.ts`                      | `acp/session-runtime.ts`                | Effect transport 换官方 SDK；保留会话/取消状态机；替换旧 ACP connect/lifecycle        |
| `packages/provider-acp/src/server/adapter.ts`                                | `acp/adapter.ts`                        | 一文件保留事件 reducer/identity；裁去 T3 Git/自委派/HTML 产品分支，输出经公共事件端口 |
| `packages/provider-acp/src/server/runtimeModel.ts`                           | `acp/runtime-model.ts`                  | 保留 tool state/内容归并，去 T3 presentation 依赖                                     |
| `packages/provider-acp/src/server/sessionConfig.ts`                          | `acp/session-config.ts`                 | 动态模型/effort/mode descriptors，不扩权                                              |
| `packages/provider-acp/src/server/elicitationForm.ts`                        | `acp/elicitation-form.ts`               | 问题/多选/取消映射，能力不足显式报错                                                  |
| `packages/provider-acp/src/server/clientPolicy.ts`                           | `acp/client-policy.ts`                  | 首版不宣告 fs/terminal；确需支持时先有专项边界验收                                    |
| `apps/server/src/provider/Drivers/CodexDriver.ts`                            | `codex/driver.ts`                       | provider factory/metadata；替换旧 Codex 类入口                                        |
| `apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts`                | `codex/adapter.ts`                      | 原生协议事件与审批；适配现有 NativeAgentEvent/AssistantRuntimeEvent                   |
| `packages/effect-codex-app-server/src/client.ts`                             | `codex/client.ts`                       | 保留 app-server 生命周期，接现有受限 stdio transport，不搬 Effect RPC 全家桶          |
| `apps/server/src/provider/Drivers/ClaudeDriver.ts`                           | `claude/driver.ts`                      | 复用用户 CLI，SDK 许可单独保留                                                        |
| `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts`               | `claude/adapter.ts`                     | 保留 streaming/permissions/session 状态机，去 T3 orchestration DB                     |
| `packages/provider-pi/src/server/driver.ts`                                  | `pi/driver.ts`                          | 替换 Pi 旧类入口                                                                      |
| `packages/provider-pi/src/server/adapter.ts`                                 | `pi/adapter.ts`                         | RPC 事件与请求映射                                                                    |
| `packages/provider-pi/src/server/rpc.ts`                                     | `pi/rpc.ts`                             | 接公共进程端口                                                                        |
| `packages/provider-pi/src/server/mcpInjection.ts`                            | `pi/mcp-injection.ts`                   | 单一 LocalToolBridge endpoint，临时配置                                               |
| `packages/provider-pi/src/server/mcpExtensionSource.ts`                      | `pi/mcp-extension-source.ts`            | 保留撤销/关闭行为，不修改用户全局 profile                                             |
| `packages/provider-pi/src/server/modelCapabilities.ts`                       | `pi/model-capabilities.ts`              | 选项以实际支持为准                                                                    |

**不迁入**：T3 Web/React UI（MemoFlow 已有 Vue 复刻）、orchestration-v2 整体事件库/执行引擎、Git/worktree/PR/checkpoint/delegation/goal 调度、MCP T3 产品工具、secrets vault 实现、provider 自动更新/托管安装 UI、遥测。`provider-acp` 的 clientTerminals、mcpOverAcpBridge、nativeLogging 暂不迁：首版未宣告 terminal/MCP-over-ACP，不需要第二套工具代理。`effect-acp/*` 不迁，明确由 SDK 替代，不能声称是这些文件的复刻。Cursor/Fx/Muse/Kiro/OpenCode 原生包不在首批，走 registry 已验路径或后续单独映射。Antigravity 的特殊协议与登录先保留既有模块，若改为 T3 复刻需单列其 `Antigravity*.ts` 映射与 v2 差分后原子替换，不能拿通用 ACP v1 掩盖行为退化。

DSH/Antigravity 迁入通用路径后删除旧 `acp-driver.ts`；Codex/Claude/Pi 分别替换后删除旧同名根文件，NativeAgentEvent 从 Codex 文件迁到公共契约边界，更新所有 import。`local-agent-runtime.ts` 保留平台编排/历史/桥授权，但不再内嵌协议转换；native-rpc-transport 若仍服务 Codex/Pi 就保留，完全无调用后删除 ACP 私有帧分支。不保留旧实现 feature flag、兼容 fallback 或同一 provider 的双路执行。测试参考实现仅在离线对照 harness 运行，不能收到真实业务 grant。

## 5. 差分验证与接入门槛

实施时在固定 T3 SHA 上保存 source hashes、映射和明确排除分支；MIT/Apache notices 随实际移植代码提交。每个目标函数标出对应 upstream symbol，改动归类为 import/type、异步机制、MemoFlow 端口、安全/产品语义差异。评审逐文件 diff，不能用总体行数证明等价。

同一份脱敏线协议 trace 分别喂给 T3 adapter 与移植 adapter，去除随机 ID、时钟、路径，只比较归一后的 turn/item/request 语义序列。覆盖：文本与工具交错、commentary/final、多个 reasoning summary、完成快照纠正 delta、重复/乱序事件、审批 allow/deny/cancel/once/always、单多选提问与自由文本、模型选项变化、resume/load 差异、进程退出/超时/断流/用户中止与 close 竞争。对 raw thought 丢弃、业务 scope 和未支持能力建立“有意差异”断言，不能无条件要求字节相等。

现有 `codex-driver.spec.ts`、`claude-driver.spec.ts`、`pi-driver.spec.ts`、`acp-driver.spec.ts`、`native-rpc-transport-acp.spec.ts`、`local-tool-bridge-audit.spec.ts`、`__fixtures__/t3-*.ndjson` 和 UI `t3-parity/*spec.ts` 是回归入口。验证新 trace 的 UI timeline 与固定 UI SHA 的 ordering/active-tools 一致；不重复实现事件真值。

每个 Agent 首次接入必须在隔离 home/临时数据库跑一轮 Desktop：probe → 模型选择 → start → memoflow 只读 → 明确授权写 → deny → ask-user（支持时）→ cancel → resume 或明确“不支持恢复”→ grant 撤销后请求拒绝。Web 增加 API/SSE/身份隔离验收；涉及 API/IPC 的合同同步测试。Windows/Linux/macOS 按支持平台记录结果，不能把 Linux 通过当成全部平台通过。

本机后续验证按最近测试串行、小于等于两 worker，heavy/integration 用共享 `flock -n "$XDG_RUNTIME_DIR/memoflow-heavy.lock"`，锁占用则延期不竞争；不启动真实用户 profile。本阶段只执行文档和治理检查，不消耗业务测试资源。

## 6. Mastra 六类职责的最终归宿

| 职责                                  | 推荐归宿                                                                                           | 删除/保留边界                                                                                                                                                                                                          |
| ------------------------------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Assistant 模型循环/流式/工具执行/审批 | 外部 Agent 执行，平台 runtime 仅适配事件、会话、取消和 grant                                       | 删除 Mastra Agent/controller/Memory 执行包装；不以自写 LLM loop 或 AionUi 内置引擎接替。标题用确定性截取或显式请求外部 Agent，不暗中调用模型。                                                                         |
| 三类规划工作流                        | 外部 Agent 经单一 MCP 读上下文、生成/修改草稿；各领域 owner 的确定性代码校验、review/apply/receipt | 删除 Mastra durable scheduler 和 planners；不搬去另一个“通用 workflow runtime”。必要的业务草稿/版本/租约/幂等状态归 Goal/Task/Knowledge 各自 owner。                                                                   |
| 会话历史                              | 平台 AI conversation/archive read/write port                                                       | BYOA 现有 history store 保留；内置历史按用户数据决定迁移/归档。原生 session 继续由外部 Agent 保存，不把 MemoFlow archive 当原生可恢复 session。                                                                        |
| snapshot/Goal workflow events         | 历史归档 + 领域业务 operation/draft 状态与事件                                                     | 不直接解释旧 snapshot 为新执行器 checkpoint；迁移只提取经 schema 验证的 draft、来源和 receipts，未完成执行必须终态或重建意图。                                                                                         |
| 产品工具/Ask User/权限                | 单一桥 + 原有权限模块/领域 application ports；提问 UI 与请求关联在平台                             | 对照已有 MCP 工具补齐有需求且缺失项后，删除 Mastra createTool wrappers；保留每请求授权、审计、幂等和 Ask User 恢复/取消语义。                                                                                          |
| Provider/SecretVault 与模型解析       | Agent 自己解析模型/凭证；平台只存 connection/instance 与协商 capability                            | 删除 MastraModelResolver 和仅供内置模型的 config/UI/探测/密钥引用；共享 secret/索引配置按真实调用方保留。清理知识 query/expand、analytics、标题等直接模型旁路，迁外部 Agent 或确定性实现，不留下 BYOA 以外的生成调用。 |

### 6.1 没有 durable runtime 后三条工作流怎么运行

可选形态：A）纯聊天，由 Agent 直接调用 CRUD，成本低但草稿/review/幂等恢复容易丢；B）**Agent 规划 + 领域确定性草稿/提交**，保留产品 review 和操作证据；C）把现有三条流程重写为平台通用 durable engine，成本最高且违背不自建运行时方向，排除。推荐 B。

Goal：已有 runtime 指令强制 Goal 原生表单（`local-agent-runtime.ts:310`）。Agent 经 goal_panel_open/snapshot/patch/submit；后台 direct write 只在明确要求时使用，尊重 GOAL_PANEL_REQUIRED。研究/规划由外部 Agent 完成，Goal owner 维护表单版本、确认/提交及 receipt，不恢复 Mastra 的 research/planning steps。

Task：外部 Agent 输出 Task plan 草稿，经 Task owner 校验依赖、版本和用户确认，再确定性 apply；接着使用现有 mutation ports、业务 ID 与 receipt，不能让 Agent 根据自然语言“已执行”反向改成功状态。必要的 MCP draft/review 工具是同一聚合 server 的增量能力。

Knowledge：复用现有 LocalKnowledgeDraftService 的 revision + deliver（`local-agent-tools.ts:337 / :594`），由外部 Agent生成内容，Knowledge owner 提交。旧 workflow 当前存在自动 applying 路径（`knowledge-capture.workflow.ts:170`）；若采用 reviewed deliver 会改变产品交互，需用户裁定是否保留显式授权后的自动提交。不能伪称迁移完全无行为变化。

中断恢复重开外部 session/意图并读取业务 draft 与 receipt；提交前核验 version/idempotency key。平台保存的是业务草稿/操作状态，而非模型 checkpoint 或可执行工具调用队列。不再承诺透明续跑任意 Mastra snapshot。

### 6.2 数据决策：必须由用户裁定

| 对象/选项                | 收益                           | 代价与边界                                                                                                                                                                              |
| ------------------------ | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 内置历史迁入平台 archive | 同一会话入口继续读、可搜索导出 | 一次性 converter；保留 identity/conversation/message ID、时间顺序、附件引用、来源；对内容/数量做校验和，tool/system parts 不能悄悄变普通回答。导入 archive 不意味着可恢复外部 session。 |
| 内置历史只读保留一版     | 快速退役执行器且可核对原始记录 | 保留独立只读 reader/导出格式，不能依赖 Mastra npm 才能阅读；明确“一版”的版本终点和导出提示。PG 同样适用，不能只处理桌面文件。                                                           |
| 内置历史直接弃置         | 清理最简单                     | 不可恢复历史，必须明确选择和备份/导出机会；本阶段不选、不触碰用户数据库。                                                                                                               |
| 未完成 snapshot 迁移     | 能保留可验证草稿、receipt      | 每类 schema 转换，无法承诺 continuation；applying 状态先按 receipt 对账，未确认不能重放写操作。                                                                                         |
| snapshot 只读保留一版    | 保留审计/人工重开意图          | 旧 run 标 retired/interrupted，不再接受 resume；不能用“只读保留”暗中维持 Mastra 执行依赖。                                                                                              |
| snapshot 弃置            | 无迁移实现                     | 用户丢失未完成规划，业务已提交部分仍须对账；不能删除领域实体/receipt。                                                                                                                  |

建议用户优先考虑“历史迁 archive；snapshot 归档并提取可用草稿，终止旧 run”，但未获数据裁定前，不安排破坏性清理。迁移离线在隔离副本验证；Desktop profile import/export（`apps/desktop/src/main/profile/profile-source-inventory.spec.ts:225`、`desktop-message-archive.spec.ts:20`）和 API PG 一并纳入，先备份、验证、再停写，不操作真实凭证和活跃 profile。

### 6.3 契约、治理与 Web

- `driver:'mastra'` 的执行实例先停止新建/选择，旧会话作为 archive provenance 保留；不要将旧值默默重映射成 codex。最终运行时枚举只含外部驱动；旧格式读取放一次性 migration/archive schema，不能成为第二执行路径。
- `runtimeMode:'mastra'` 是系统能力值，与 `approval-required/full-access` 权限模式不同。建议新能力模型描述 host execution availability 与外部 provider capabilities；API/IPC/客户端同切，若需跨版本兼容保留**一版只读解码**，禁止旧字段触发执行。无法约定客户端升级窗口则采用显式 API schema 版本与 unsupported 错误，不假兼容。
- ADR-120 实施时由新 ADR supersede，连同 ADR-050/096/097/099 的现行引用一起审查；不改写历史为“从未保留 Mastra”。`AI_MASTRA_RUNTIME_AUTHORITY` 在替代路径验收的同一切片换成可执行的 BYOA-only authority/单会话单执行器/MCP 授权/无旧 runtime 禁令；同步检查器和 fixture，不能只删 manifest 以放行。
- **Web 是删除前置门槛**：目前 API 只组装 Mastra、Web registry 拒外部实例。候选 W1：可信 host 用户自行配置外部 CLI，API host 跑相同 driver 并通过既有聚合 MCP 端口访问领域能力；W2：Web 连接用户 Desktop host；W3：首版 Web 保留手工功能与 archive 阅读，AI 不可用。推荐先确定部署边界再选 W1 或 W2，绝不向浏览器下发 CLI 凭证、打开无鉴权 loopback 或自造公网 MCP 出口。若现有桥无法服务该 host，先迁桥的组装/领域端口，仍是同一出口；Web 未通前不能宣称双活跃表面迁移完成。W3 属产品降级，须明确裁定。
- `EAG_ASSISTED_ENABLED` 要么改接 BYOA 支撑的领域草稿/apply 端口，要么退出 assisted 模式并显式返回能力不可用；不能设空 workflowRuntime 绕过启动错误。确定性 hosted 工具继续保留，任何生成只能由用户选定外部 Agent 执行。

## 7. 合并实施总序（均为后续阶段）

每片在 Issue 给验收、提交与回滚点，独立工作可并行设计但本机 heavyweight 检查串行。迁移期间保留旧 Mastra 仅作为尚未退役的现行能力，不新增旧运行时用途；每个 provider 的新旧实现不得同时参与生产路由。

| 顺序 | 实施切片                                                                                                                   | 退出门槛与可用 AI 路径                                                                                     |
| ---- | -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| 0    | 裁定路线、首批 Agent、Web、数据、hosted assisted、契约窗口；锁 T3/SDK 版本与映射闭包                                       | 不改执行，现有 Desktop 五驱动 + Mastra、Web Mastra 可用                                                    |
| 1    | 以现有 bridge/实例 owner 建公共 driver 端口，采集脱敏 trace，搭离线差分 harness                                            | 旧路径继续服务；不把 runtime 端口变成新模型循环                                                            |
| 2    | 通用 ACP stable v1 + registry metadata，先 Gemini/OpenCode/Goose，逐个验收；Antigravity v2 独立验证                        | 一个 provider 一次原子替换；失败不发布该替换；现有 Codex/Claude/Pi 仍可用                                  |
| 3    | Codex/Claude/Pi 按文件映射替换，完整 UI/审批/恢复差分；删除各自旧文件与 factory 分支                                       | 每次都有其他已验驱动；不保留双实现开关；Qoder/CodeBuddy/Copilot 后续逐项验收，不因 registry 列出就默认启用 |
| 4    | 外部规划 + Goal/Task/Knowledge owner draft/apply；迁移标题、knowledge query/expand、analytics 旁路；补齐同一 MCP 工具      | 三类业务路径从外部 Agent 到领域 receipt 端到端通过，旧 workflow 才能停新 run                               |
| 5    | 实现并验证裁定的 Web host/连接方式；hosted assisted 改接或正式退场；API/IPC capabilities 同步                              | Desktop 与 Web 各有已验 BYOA 路径，或用户明确批准 Web AI 降级；禁止静默断档                                |
| 6    | Mastra 停接新会话/新 run、执行中任务排空；按裁定备份、对账、迁历史/snapshot、禁旧 resume                                   | 新 BYOA 可用；旧数据校验通过；未完成 applying receipt 无悬账；暂留数据读取，无模型 fallback                |
| 7    | 原子删除 Mastra runtime/agents/workflows/SDK wrappers/resolver 及四依赖和锁文件边；组装、契约、治理与 superseding ADR 同切 | `rg @mastra` 仅允许历史说明/迁移识别；执行源码与依赖无残留，Web/Desktop 主流程通过；旧代码退出             |
| 8    | 一版兼容窗口到期，清只读解码/迁移 reader（按裁定），修 profile import/export 和运维清理说明                                | 不因清理删除未获许可的数据；archive 可读/可导出，所有执行仍走 BYOA                                         |

切片 7 回滚不得把新平台 archive 当成旧 Mastra 可写库；发布前准备原版本与迁移前副本恢复步骤。删执行之后出现驱动故障，应修复外部路径或回滚整片发布，不能在运行中偷偷激活内置模型。

## 8. 待用户裁定清单与验收定义

1. 是否采纳推荐混合路线及按文件端口化规则；是否接受其首轮成本高于简单新增几个 ACP 分支。若不采纳，纯 SDK 路线仍要补齐事件/审批差分，不可省略。
2. 首批顺序是否为现有五类稳定迁移 + Gemini/OpenCode/Goose，然后 Qoder/CodeBuddy/Copilot；闭源 Agent 仅支持用户安装，首版是否只做本地命令而不自动下载安装。
3. Web 采用 host CLI、连接 Desktop，还是明确接受首版 AI 降级；单用户/多租户 host 的执行与凭证隔离范围。此项阻塞删除 API Mastra。
4. Goal/Task 是否采用领域草稿/确认/apply；Knowledge 是否从当前自动 applying 改 reviewed deliver，或保留显式授权后的自动提交。透明 durable continuation 不再保留。
5. 内置历史：迁 archive、只读一版还是弃置；未完成 snapshot 单独选择迁草稿/只读归档/弃置；两项均不得由实施者代裁定。
6. hosted assisted workflow 是改接 BYOA 领域端口还是下线 assisted 模式，涉及现有 EAG 客户端行为。
7. 旧 contract 的只读兼容窗口是否一版、支持哪些 API/Desktop 客户端版本；archive reader 保留终点与用户导出安排。
8. 旁路能力（knowledge query/expand、analytics、自动标题）全部迁外部 Agent还是部分降为确定性/退出；任何保留直接生成调用都不符合 BYOA-only 定案。共享 embedding/index 的非 Agent 数据处理范围需明确，不能借此保留助手运行时。

完成实施的验收口径：Desktop/Web 按裁定可用；每个宣布支持的 Agent 都有真实 MCP/审批/问答能力证据；单一 MCP 出口与领域 receipt 一致；T3 映射可逐文件追溯并有事件差分；历史与未完流程按数据裁定处置；生产代码/依赖/路由无 Mastra、无旧新驱动双轨、无平台自建模型循环。本设计本身不代表这些实现验收已经完成。
