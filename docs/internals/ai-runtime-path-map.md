---
tags:
  - architecture
  - ai
  - path-map
  - mastra
description: MemoFlow AI 运行路径（历史与现状）：ADR-127 后唯一 AI 服务路径是 BYOA/T3，Mastra 与 LocalAgentToolBridge 已退役
created: 2026-07-26T00:00:00
updated: 2026-12-22T00:00:00+08:00
---

# AI 运行路径地图

> **现状（2026-12，ADR-127 / #1775）：** 本文的“当前权威路径”表与第 1–5 节是 **Mastra 时代**的运行路径记录，**已整体退役**。ADR-127 移除了内置 Mastra runtime/agents/workflows/model resolver 与旧对话读写；`packages/ai/src/server/mastra/`、`packages/ai/src/server/t3-engine/`、`LocalAgentToolBridge`（`local-tool-bridge.ts`、`adapters/mcp/local-agent-tool-bridge.ts`）与旧 `local-agent-tools.ts` 均已在 #1775 `ae0b6e813` 删除。Desktop 当前以原生 T3 Code 为唯一聊天/Provider 运行时（`apps/desktop/src/main/runtime/t3-profile.ts`、`t3-business-tools.ts`），业务工具经 T3 子进程继承 IPC 提供；`Local client` 外部持久 MCP 客户端宿主不存在。凡本文提到 `MastraAIRuntime`、`WorkflowRuntimeClient`、`LocalAgentToolBridge`、`LocalAgentRuntime` 的段落都按历史记录阅读；现状以 [ADR-127](./decisions/ADR-127-byoa-only-runtime-authority.md) 与 `apps/desktop/src/main/runtime/` 为准。
>
> Python `apps/ai-service`、Agent Host、LangGraph bridge、TurnEngine、ProposalKernel、AgentRun checkpoint 双轨早已退役；Mastra 运行时的退役见上。

## 当前权威路径

> **现状：** 下表四行均为已退役的 Mastra 路径（内置 Open chat、Goal/Task/Knowledge workflow、RuntimeUsageClient、eval replay）。当前唯一 AI 服务路径是 BYOA/T3：Desktop 由 `DesktopProfileRuntimeManager.openT3Session` 启动原生 T3 子进程，业务工具经 `createT3BusinessTools` 的继承 IPC 提供。下表保留为历史对照，不再代表当前能力。

| 路径                             | Client / Transport                                                              | Runtime authority                                    | Product authority                          |
| -------------------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------- | ------------------------------------------ |
| 内置 Open chat                   | `AssistantRuntimeClient` → `/ai/runtime/assistant/*` / `ai:runtime:assistant:*` | `MastraAIRuntime` + Mastra thread/memory             | Conversation shell + provider config       |
| Goal / Task / Knowledge workflow | `WorkflowRuntimeClient` → `/ai/runtime/workflow/*` / `ai:runtime:workflow:*`    | `MastraAIRuntime` + durable Mastra workflow snapshot | Goal / Task / Repository application ports |
| Usage / cost                     | `RuntimeUsageClient` → `/ai/runtime/usage` / `ai:runtime:usage:get`             | indexed `ai_execution_records` bounded projection    | Host-injected identity boundary            |
| Eval / release gate              | `ai:eval:replay` + canonical report adapter                                     | TypeScript eval runner                               | `reports/apps/ai/evals`                    |

## Desktop 本地 Agent

```text
AIChatView → AssistantRuntimeIpcClient
  → runtimeKind + 当前 Profile 会话校验
    → LocalAgentRuntime
      → Codex app-server / Claude Agent SDK / Pi RPC
      → 原生 thread/session 恢复
      → assistant.* 展示事件
      → Profile localOnly 会话、绑定、消息/工具展示快照
```

> **现状（#1775）：** 上图描述的 `AIChatView` / `AssistantRuntimeIpcClient` / `LocalAgentRuntime` 路径已随 Mastra 与旧引擎退役删除。当前 Desktop 聊天由原生 T3 页面承载，主进程只负责 Profile 隔离的 T3 子进程与业务工具 IPC（`t3-profile.ts`、`t3-business-tools.ts`）。

`LocalAgentToolBridge` 的 loopback listener 随 Profile 模块启动；内置 Agent 的 per-run grant 与外部客户端持久凭据共用该 listener。确定性的本地业务工具不要求模型配置、原生 CLI 安装或先创建 AI 会话。端口与发现文件随 [ADR-124](./decisions/ADR-124-local-mcp-host-credentials-and-cloud-boundary.md) 管理。Goal/Task 读取复用 Gateway descriptors 和 owner queries；写入经 owner use case、外层事务、expectedVersion、持久 receipt 与事务内授权。Knowledge 读取现有 Vault source port；保存通过用户确认的 Repository 编辑面，不开放任意文件写入。

> **现状（#1775）：** `LocalAgentToolBridge` 的 loopback listener 已删除，Desktop 不再自建本地 MCP 端口，也没有 per-run grant / 外部持久凭据；这些句子只作历史记录。业务工具仍复用 Gateway descriptors 与 owner queries，写入仍经 owner mutation、expectedVersion、持久 receipt 与事务内授权（`createT3BusinessTools`）。

> **现状（#1812）：** 外部入口复用 T3 自己的 `/mcp` 与 OAuth，不新增第二个 server。端点按 Profile 固定端口（`<t3Home>/mcp-endpoint.json`），外部客户端没有线程与运行，由 `business-layer.mjs` 把 client session 经继承 IPC 交给 `createT3BusinessTools`；读取按批准访问级别放行，写入按该级别预授权，高风险操作仍 fail closed，`workspace_*` 标签工具不对外。

Profile teardown 先撤销工具权限、关闭原生资源，再等待正在使用 owner DB 的调用完成。删除 MemoFlow 关联不会清理原生 home。原生历史恢复不进入 Mastra hydration，不上传或 V3 导出；Profile 本地账户复制遇到未支持的本地记录会阻止源清理。

模型由各 Agent 原生目录提供，不通过推理探活。每轮使用的模型保存为展示快照；原生用量缺失显示未知。仅在用户选择本地连接时启动 driver。账号、原生目录或关键配置变化导致旧绑定失效，不自动换账号恢复。

## 1. 内置 Open chat

```text
AIChatView / useAIChatSession
  → AI_ASSISTANT_RUNTIME_KEY
    → Web: AssistantRuntimeHttpClient
       → POST /ai/runtime/assistant/history
       → POST /ai/runtime/assistant/delete
       → POST /ai/runtime/assistant/sse
       → POST /ai/runtime/assistant/cancel
    → Desktop: AssistantRuntimeIpcClient
      → MastraAIRuntime.dispatchMessage()
        → Mastra Assistant
        → provider/model resolved from ProviderDefinition + Connection + SecretVault + capability evidence
        → canonical assistant.* events
        → Mastra thread/memory persistence
        → AIExecutionRecord (request/trace/provider/model/token/cost)
```

### Contract rules

- Client command 永不携带 `identityId`；HTTP auth / authenticated IPC 在 host boundary 注入。
- `identityId` 映射 Mastra resource，`conversationId` 映射 thread。
- BYOK credential 只存在于 server-side model resolver；transport/event/log 不返回 API key。
- UI 只消费 canonical `assistant.*` event，不消费 provider/Mastra 私有 event。
- cancel 使用 runtime 生成的 `runId` 并进行 owner check。
- stream 中可显示即时 usage；terminal/history restore 后通过 `RuntimeUsageClient` 读取 durable conversation 累计 usage。
- history authority 是 Mastra thread；Conversation shell 只保存产品 metadata。生产路径没有 `AiMessage`/`ai_messages` transcript fallback 或双写。
- 禁止默认聊天回退 `AIClientService.dispatchAssistant` / `AssistantFacade`；不存在 legacy open-chat fallback。

## 2. Durable workflows

```text
Goal / Task / Knowledge panel
  → WorkflowRuntimeClient
    → start / resume / get / list / cancel
      → MastraAIRuntime
        → goal.create / task.create / knowledge.capture workflow
          → typed PlannerWorker
          → optional clarification/revise/reject
          → explicit approve/confirm
          → product mutation port
             ├─ GoalApplicationPort
             ├─ TaskApplicationPort
             └─ Repository knowledge persistence
```

Mastra 只拥有 workflow execution/snapshot。业务事实仍由 MemoFlow domain/application module 拥有；Mastra tool/workflow 不允许直写 Prisma/PowerSync repository。

`AIWorkflowRunView` 是 Web/Desktop 的唯一 workflow view contract。UI 不维护 AgentAction DAG、`pendingActions`、`approvedActions`、`dependsOn` 或第二套 approval lifecycle。

## 3. Usage / tracing / cost

Assistant turn 与 Goal/Task/Knowledge planner 调用都写入统一 execution log：

- 一等索引：`identity_id`, `conversation_id`, `run_id`, `request_id`, `trace_id`, `provider_id`, `model`；
- usage：prompt/completion/total token；
- cost：静态 pricing catalog 的 `estimated_cost_usd`；
- input 只记录安全元数据（例如 `contentLength` / planner `mode`），不记录 raw prompt；
- failure/cancel 使用稳定公开分类，不持久化 raw provider exception；HTTP/SSE/IPC 使用同一 redacted mapping。

`IAIUsageReadPort` 必须把 authenticated identity 放进数据库查询条件，再按 conversation/run 聚合；禁止从 JSON payload 全表扫描后在内存做 owner filtering。

## 4. Evaluation / release gate

Canonical report root：`reports/apps/ai/evals`。

`pnpm nx run ai:eval:replay` 使用同一 TypeScript runner 比较完整 configuration bundle（runtime/provider/model/prompt/tool-policy），覆盖：

- open chat；
- goal planning；
- knowledge answer；
- quality / case regression；
- estimated cost；
- p95 latency。

当前 `recorded_replay` 是离线、可复现的 CI 证据，不冒充 live model evaluation。未来 live executor 复用同一 dataset、comparison policy 与 report schema。

旧 `reports/apps/ai-service/evals` 只保留为版本历史证据；当前 runtime adapter 不读取该目录，也不存在 legacy report fallback。

## 5. Host composition

API 与 Desktop 的内置路径均创建一个 `MastraAIRuntime`，并将同一对象同时作为：

- `mastraRuntime`（Assistant）；
- `workflowRuntime`（durable Workflow）；
- execution-log producer；
- durable usage read consumer。

API 使用 PostgreSQL-backed Mastra storage；Desktop 使用 profile-local LibSQL storage。两端共享 contracts/client 语义，不共享 framework private types。Desktop 额外组合 Profile 所有的 `LocalAgentRuntime`；HTTP 明确拒绝 `local_agent`，Web 不加载 native driver。Mastra/provider 的能力不可用不会阻断 Local MCP 的确定性业务工具；云会话恢复不作为 Desktop 本地启动前置条件。

## 6. 反回退锁

> **现状（2026-12）：** 本节列出的 `ai-vnext-no-legacy.surface.spec.ts` 已不在仓库；`AI_BYOA_RUNTIME_AUTHORITY` 仍在 `tools/governance/architecture-surface-manifest.json`，但锁定的文件已改为 `apps/desktop/src/main/profile/desktop-profile-runtime-manager.ts`（`openT3Session`/`deactivateProfileNow`）、`compose-ai.ts`、`compose-ai-service.ts`、`t3-profile.ts`（`adapter.openProfile({`、`profileBusinessTools.get(db)`），并禁止 `compose-ai.ts` 与 `compose-ai-service.ts` 出现 `LocalAgentRuntime`/`createAIModule(`。以下条目保留为当时记录。

- `ai-vnext-no-legacy.surface.spec.ts`：旧 Python/AgentHost/重复 checkpoint 文件、transport token、AgentAction DAG、deploy env 不得回归；已采纳的本地会话 adapter 不属于历史双写引擎。
- `architecture-surface-audit.mjs` 的 `AI_BYOA_RUNTIME_AUTHORITY`：锁 `LocalAgentRuntime`、API/Desktop composition root 与 retired files。
- package/public-surface audits：禁止重新把 concrete legacy runtime adapter 暴露到 public root。
- HTTP/IPC parity tests：锁 host-owned identity、runtime usage、Assistant/Workflow transport。

## 相关

- [ADR-127 — BYOA-only Runtime Authority](./decisions/ADR-127-byoa-only-runtime-authority.md)（当前唯一运行权威）
- [ADR-121 — Desktop Local Agent Host and Tool Bridge](./decisions/ADR-121-desktop-local-agent-host-and-tool-bridge.md)（历史宿主与工具桥）
- [ADR-050 — Mastra Native AI Runtime](./decisions/ADR-050-mastra-native-ai-runtime.md)（历史）
- [ADR-051 — AI Primitive Taxonomy](./decisions/ADR-051-ai-primitive-taxonomy.md)
- [ADR-052 — Goal Create Reference Workflow](./decisions/ADR-052-goal-create-reference-workflow.md)
- [AI vNext archived implementation plan](https://github.com/BakerSean168/memoflow/blob/7a45112e1840950ead1ba98b748fc70fa1b38344/docs/plan/archive/2026-08-20-mastra-native-ai-vnext-refactor.md)
