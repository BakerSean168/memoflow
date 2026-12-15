---
tags:
  - architecture
  - ai
  - provider
  - port-map
  - t3code
description: T3 Code Agent Provider 体系的逐文件映射（类型、注册表、凭证、模型发现）与 MemoFlow 落点
created: 2026-12-10T00:00:00+08:00
updated: 2026-12-15T00:00:00+08:00
---

# Agent Provider × T3 Code 映射

> 本页为 #1325 的 Provider 调研与落点记录：第 1 片（注册表骨架）、第 2 片（Provider 设置 UI）与第 3 片（会话内切换 + 自定义 ACP Agent 后端）的对应关系都记在这里。它记录 T3 Code 的实际实现与 MemoFlow 的对应位置，不是实施计划；实施批次由 GitHub Issue 持有。
>
> 审查基准：T3 Code `7faf301d`（`/home/baker/projects/t3code`，2026-12-10 拉取）；MemoFlow 主干 `f0239ac2`。只读 TypeScript 源码，不含构建产物。
>
> 口径：**对应** 表示 MemoFlow 已有承担同一职责的代码；**新建** 表示本片新增；**未移植** 表示 MemoFlow 当前没有对应代码（并给出原因或归属切片的判断依据）。不把 T3 没有的机制写成 T3 有。

## BYOA：实例与 CLI 的职责边界

本节和[会话交接映射](./ai-chat-t3-port-map.md)比较 [T3 Code `b17391f`](https://github.com/pingdotgg/t3code/tree/b17391fba7d08dd349073d84ef5a8473b03464de) 与 [MemoFlow `853c255`](https://github.com/BakerSean168/memoflow/tree/853c255014e0dde6d85294e5c314074af59f1c3b)。以下“基线”均指此对；后文 #1325 分片记录仍按原提交解读。**对应职责不是逐行相同，也不能据此断言在 Windows 上可用。**

### 从用户动作定位代码

[来源清单](../../packages/ai-ui/tests/t3-parity/byoa-sources.json)逐文件绑定上游路径、符号、Git blob ID、MemoFlow 落点和测试。表内用相同符号检索。产品差异行的落点和测试只证明本地边界，不证明上游功能已移植。

| 动作               | T3 入口 → 约束                                                                                                                 | MemoFlow 基线与验证                                                                                                                                                                                                                                                                         |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 添加、命名、编辑   | `AddProviderInstanceDialog` → `ProviderInstanceConfig` → `ProviderSettingsPanel`                                               | **适配**：`AgentInstanceWizard.vue`、`AISettings.vue` → `AgentInstanceRegistry.execute`。配置按 owner 和修订号管理，实例标识不等于驱动。#1509 的 `parseAgentImport` 只接受单个受限对象，默认禁用、无业务写权限，不负责发现或安装。见 `AISettings.spec.ts`。                                 |
| 驱动注册、实例移除 | `BUILT_IN_DRIVERS` → `makeProviderInstanceRegistry`；删除配置和卸载程序是两次不同操作                                          | **适配**：`builtInAgentProviderDefinitions` 注册能力，`AgentInstanceRegistry.list` 在基线仍合成默认槽；`remove` 对默认槽和已绑定聊天拒绝。普通删除不移除 CLI 或 Home。见 `provider-registry.spec.ts`、`agent-instance.registry.spec.ts`。                                                   |
| 看状态、复查       | `ProviderInstanceCard`、`localBinaryFingerprint`                                                                               | **适配**：`AISettings.vue` 先读缓存，显式复查经 Electron `handlers/conversation.ts` 进入 `probeDefaultDriver` 或 `probeConnection`。命令、探测版本、登录状态、模型目录和成功执行是不同证据；未知状态不能代替登出。见 `local-agent-runtime.spec.ts`。                                        |
| 安装或修复         | `ProviderSetupSection` → `providerInstallStart` → `ProviderInstallation` → `VendorCliInstallation.ts` 的 `resolveSpawnCommand` | **未移植通用链路**：T3 区分 Codex 私有托管与厂商脚本，Claude 走厂商脚本，Antigravity 可回退托管。MemoFlow `AntigravityAcpDownload.vue` 仅打开下载地址；`AntigravityAcpDownload.spec.ts` 不是安装验证。                                                                                      |
| 更新或卸载         | `ServerProviderUpdateInput` → `installationTargetKey`；`providerInstallRemove`、`uninstallManagedBinary`                       | **能力缺口**：T3 更新按能力和安装目标协调；对自定义路径或非托管程序不提供通用卸载。删除非 local ACP 实例后，服务端复核引用和预留，再清理托管平台二进制。MemoFlow `registry-support.ts` 是用户自装 Gemini、OpenCode、Goose 的固定元数据，`custom-acp` 是手动配置，不等于在线市场或原生驱动。 |
| 选择运行位置       | `DesktopWslBackend` 可维护独立后端                                                                                             | **产品差异**：`apps/desktop/src/main/runtime/compose-ai.ts` 挂接本机运行时。MemoFlow 只用一个服务，不复制远程后端池。本批不含 #1524，不提供 WSL 启动或 WSL 软件管理。                                                                                                                       |

### 基线之后的实例生命周期

- #1528（`2d8334ee`，已合并）：与 T3 `ProviderInstanceRegistryHydration.ts` 的 `deriveProviderInstanceConfigMap` 不同，`desktop-profile-runtime-manager.ts` 仅在新 Profile 处于 pending、标记 ready 之前调用 `LocalAgentRepository.initializeNewProfile`，以单事务预置监督模式、业务写权限为空的 Codex 和 DSH。已存在配置或聊天则跳过。读取不再合成默认槽，已就绪的空 Profile 不补回。删除配置不卸载 CLI、不碰 Home；仍被聊天引用时拒绝删除，可禁用。见 `DesktopProfileRuntimeManager.spec.ts` 和 `agent-instance.registry.spec.ts`。
- #1531（`8a6902d0`，已合并）：`ManagedProviderCli.vue` → `provider-installation-gate.ts` 的 `registerManagedProviderCli` → `provider-maintenance-runner.ts` 的 `maintain` → `vendor-cli-installation.ts` 的 `download` / `verify`。仅 Windows、Linux x64 原生 Codex 固定版本，经确认后校验摘要和版本，不运行通用厂商安装脚本。仅能移除未被引用的受管版本，不能卸载用户自装程序或其他驱动。见 `provider-maintenance-runner.spec.ts`，不代表实机验证。
- #1568：同一维护入口新增 OpenCode **Windows x64 标准版**，不包含 baseline、ARM64、Linux 或 WSL。来源为 [v2.4.3 asset 809619407](https://api.github.com/repos/anomalyco/opencode/releases/assets/809619407)，与 [固定 ACP 条目](https://github.com/agentclientprotocol/registry/blob/d568e535f7dc20b9b85a39e541b7dcc194d0183d/opencode/agent.json) 交叉核对。原始 `opencode-windows-x64.zip` 实测 132301057 字节、SHA-256 `4b78df40b66b70bb1f7c02690294d4a0467c38f4563b2f35309b402bc77ad92d`；仅一个 DEFLATE 条目 `opencode.exe`（132300935 → 278918024 字节），实测 SHA-256 `fe1f4ea81aae4936aa0c0a8f83c921fe8284aedc50ab23e64c987e2c65b00f1a`。执行文件不参与探测，维护只核对文件，不自动登录、授权或保存设置。只有一个版本，不开放升级；没有验证实机启动或 CPU 指令集，依赖 baseline 的机器应手动安装。

### 离线复核上游变化

在 MemoFlow 根目录执行，参数为**已有 T3 checkout 的根目录**及本地已存在的完整提交、分支或标签。第一次用基线，之后可替换最后一个参数。需 Node 22+ 与 Git。

```sh
node packages/ai-ui/tests/t3-parity/adapters/byoa-drift.mjs /path/to/t3code b17391fba7d08dd349073d84ef5a8473b03464de
```

只读提交树，不取远端、不切分支、不读取工作区修改、不运行 T3 代码。输出目标提交及逐文件漂移（含本地复核路径和测试）；退出码 0 为清单内一致，1 为内容、类型或路径变化，2 为参数或 Git 失败。改名按旧路径缺失处理。清单外新增文件、符号语义和执行效果仍需人工确认。升级时先核对上游变更与本地测试，再一起更新清单和映射；不要用重新生成哈希替代审查。运行 `node tools/test-system-v2/run-t3-parity.mjs` 可在没有 T3 checkout 时检查映射路径、比较器负例和原有离线样本；这与实际比较上游提交不同。

## 一、T3 Provider 的五个层次

| 层               | 位置                                                                                                         | 职责                                                                                      |
| ---------------- | ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| 契约             | `packages/contracts/src/`                                                                                    | Provider kind/instance 标识、实例配置、secret 引用、模型与选项形状、ACP registry 输入输出 |
| 驱动接口         | `packages/provider-core/src/`                                                                                | `ProviderDriver` 契约、ProviderHost 服务、快照与模型目录、编排适配器接口                  |
| 各 Provider 实现 | `packages/provider-{acp,acp-registry,cursor,fx,kiro,muse,opencode,pi}/`、`apps/server/src/provider/Drivers/` | 每种 Agent CLI 的驱动、认证、探针、用量与安装                                             |
| 运行与注册表     | `apps/server/src/provider/`                                                                                  | 实例注册表（配置→活实例）、凭据存储、认证服务、快照缓存、模型清单、安装门禁               |
| 会话消费         | `apps/server/src/orchestration-v2/`                                                                          | 按 instanceId 取编排适配器，把 Provider 会话投影成 Thread/Turn                            |
| 密钥提供方       | `packages/secret-provider-{core,definitions,onepassword}/`                                                   | 把 `SecretReference` 解析成值（1Password 等），本身不存明文于设置                         |

“Provider” 有两层含义，代码里始终分开：**driver kind** 是驱动类型（`codex`、`claudeAgent`…），**instance** 是用户配置的一个实例（同一 kind 可有多个实例，例如两个 Codex 账号）。

## 二、Provider 类型划分（事实）

- `ProviderDriverKind`（`packages/contracts/src/providerInstance.ts:17`）是**开放的 slug**（`^[a-zA-Z][a-zA-Z0-9_-]*$`，≤64 字符）并带 brand。T3 不要求 kind 必须是内置枚举，这是新增驱动的前提；`PROVIDER_DISPLAY_NAMES`（`packages/contracts/src/model.ts:207`）只给内置 kind 提供展示名。
- `ProviderInstanceId` 同为 slug；`defaultInstanceIdForDriver()` 让默认实例 id 等于 driver kind。
- `ProviderInstanceConfig`（`providerInstance.ts:92`）只有 `driver`、`displayName`、`accentColor`、`environment`、`enabled`、`usageAccess`、`config`。`config` 由驱动自己的 schema 解码；未知驱动的信封原样往返。
- `environment` 的每项是 `{ name, value, sensitive }`，`value` 可以是 `SecretReference`；存储编码为 `{ value: "", secret }`，读旧客户端时降级为空值（`providerInstance.ts:47-72`）。
- **内置**由 `apps/server/src/provider/builtInDrivers.ts` 的 `BUILT_IN_DRIVERS` 常量给出：`CodexDriver`、`ClaudeDriver`、`CursorDriver`、`FxDriver`、`OpenCodeDriver`、`AntigravityDriver`、`KiroDriver`、`PiDriver`、`MuseDriver`、`AcpRegistryDriver`。
- **自定义**不是新的 driver kind，而是 `acpRegistry` 驱动力下的 ACP Registry 条目：用户从官方 registry 搜索 Agent，`AcpRegistrySetProviderInput`（`packages/contracts/src/acpRegistry.ts:245`）按 instance + project 写入 `providerId/apiType/baseUrl/headers`，`headers` 是 write-only（列表响应不返回）。因此 T3 的“自定义 Provider”= 自定义 ACP Agent，而不是用户自定义 base URL 的 OpenAI 兼容服务。
- 一个实例的 `ProviderInstance`（`provider-core/src/server/driver.ts:41`）持有 `instanceId`、`driverKind`、`continuationIdentity`、`enabled`、`snapshot` 与 `orchestrationAdapter`；`defaultProviderContinuationIdentity()` 用 `kind:instance:<id>` 作为恢复键。`supportsMultipleInstances: false` 的驱动拒绝多实例。

## 三、逐文件映射

### 3.1 契约层

| T3 文件                                      | 作用                                                                                                                                       | MemoFlow                                                                                                                                                                                                               |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/contracts/src/providerInstance.ts` | kind/instance 标识、实例配置、environment/secret 槽、变更命令                                                                              | 对应 `packages/ai-contracts/src/api/agent-instance.dto.ts`（`AgentDriverKind = LocalAgentDriver`、`AgentInstance`、CAS 命令）；kind 的开放 slug 规则 → 新建 `provider-core/provider-registry.ts`                       |
| `packages/contracts/src/secretReference.ts`  | `SecretReference = { provider, reference }`，注释明确“secret 本身从不存储”                                                                 | 对应 `AIProviderCredentialRef`（`packages/ai-contracts/src/ids.ts:8`）+ 新建 `provider-core/provider-credential.ts`                                                                                                    |
| `packages/contracts/src/model.ts`            | `PROVIDER_DISPLAY_NAMES`、`DEFAULT_MODEL_BY_PROVIDER`、`MODEL_SLUG_ALIASES_BY_PROVIDER`、`ServerProviderModel`、`ProviderOptionDescriptor` | 对应 `LocalAgentModelSchema`、`LocalAgentDriverSchema`、`LOCAL_AGENT_DEFAULT_EXECUTABLES`（`packages/ai-contracts/src/api/local-agent.dto.ts:32,44`）；展示名在 `agent-instance.registry.ts` 的 `names` 与各驱动元数据 |
| `packages/contracts/src/acpRegistry.ts`      | ACP Registry 搜索/安装结果、`AcpRegistrySetProviderInput`（write-only headers）、会话列表                                                  | 对应 `packages/ai/src/server/local-agent/acp-registry/registry-support.ts`（收敛为已验证的固定列表，不是在线 registry）                                                                                                |
| `packages/contracts/src/settings.ts:1689`    | `providerInstances` 与 `secretProviders` 持久化在 `ServerSettings`                                                                         | 对应 `IAIProviderConfigRepository`（HTTP Provider 连接）与 `AgentInstance` 仓储；本片不动持久化                                                                                                                        |

### 3.2 `packages/provider-core`（驱动接口与宿主服务）

| T3 文件                                                                                                                                                                                       | 作用                                                                                                                                       | MemoFlow                                                                                                         |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `src/server/driver.ts`                                                                                                                                                                        | `ProviderDriver<Config>`：`driverKind`、`metadata`、`configSchema`、`defaultConfig`、`create`；`ProviderInstance` 与 continuation identity | 对应 `provider-core/driver.ts`（`Driver.run/respond/close`）+ 新建 `provider-registry.ts`（definition/registry） |
| `src/server/ProviderHost.ts`                                                                                                                                                                  | 宿主给驱动的路径、设置快照、附件、`credentials(namespace, bindingId)`                                                                      | 未移植：MemoFlow 由 `LocalAgentRuntime` 构造驱动，没有 Effect 服务上下文；凭据边界见 `IAIProviderSecretVault`    |
| `src/server/auth.ts`                                                                                                                                                                          | `ProviderAuthController`：登录/完成/取消/登出/刷新方法                                                                                     | 部分对应：`antigravity-login.ts`（Antigravity 登录流程）；其余 Agent 走各自 CLI 原生登录                         |
| `src/server/snapshot.ts`                                                                                                                                                                      | `ManagedServerProvider`：快照、刷新、变更流、用量窗口                                                                                      | 对应 `LocalAgentStatus` + `probeConnection/probeDefaultDriver` 的内存缓存（`local-agent-runtime.ts:665,1153`）   |
| `src/server/snapshotProbe.ts`                                                                                                                                                                 | 启动 Provider CLI 探测版本/模型/认证/skills/slash commands                                                                                 | 对应各驱动的 `probe()`（`codex/driver.ts:80` 等）与 `acp-registry/probe.ts`                                      |
| `src/server/managedProvider.ts`                                                                                                                                                               | 单实例快照状态机：首次检查占位、后台刷新、发布合并                                                                                         | 未移植：MemoFlow 按请求探测并缓存，不维持长驻快照机                                                              |
| `src/server/ModelCatalog.ts`                                                                                                                                                                  | `ProviderCatalog` 与 `applyModelCatalog`：按 slug/family 归类 legacy、应用默认模型、迁移别名                                               | 未移植：MemoFlow 直接采用驱动探测出的 `models` 列表与 `AgentInstanceModelBinding`                                |
| `src/server/ProviderAdapter.ts`                                                                                                                                                               | 编排适配器 V2 契约（Thread/Turn/Item/审批/交互模式）                                                                                       | 对应 `NativeAgentEvent` 流契约（`local-agent/native-events.ts`）与 `local-agent-runtime` 的投影                  |
| `src/server/adapterDriver.ts`                                                                                                                                                                 | 从 `ProviderDriver.create` 构造编排适配器，失败包装为 `ProviderAdapterDriverCreateError`                                                   | 未移植：`local-agent-runtime.driver()` 直接按 kind 分支创建驱动（`local-agent-runtime.ts:564-574`）              |
| `src/server/instanceIdentity.ts`                                                                                                                                                              | 把 instanceId/driver/展示名/continuation group 合并进快照                                                                                  | 对应 `AgentInstance.instanceId/driver/name`；无独立快照概念                                                      |
| `src/server/compatibility.ts`、`ProviderLatestVersions.ts`、`maintenance*.ts`                                                                                                                 | 最低版本策略、最新版本查询、升级/维护能力                                                                                                  | 未移植（MemoFlow 不托管 Agent CLI 版本）                                                                         |
| `src/server/usage.ts`、`usageLimits.ts`                                                                                                                                                       | 读取各 Provider 用量并合并额度窗口                                                                                                         | 未移植；MemoFlow 只有 `LocalAgentExecutionFailure`（限流/额度耗尽的上次观测）                                    |
| `src/server/textGeneration.ts`                                                                                                                                                                | 用 Provider 执行标题等文本生成                                                                                                             | 未移植                                                                                                           |
| `src/server/mcpSession.ts`、`McpProviderSessions.ts`                                                                                                                                          | Provider 会话内 MCP 连接托管                                                                                                               | 对应 `local-tool-bridge.ts`（单一聚合 MCP server，BYOA 方向）                                                    |
| `src/server/handoffBudget.ts`、`runtimeInstructions.ts`、`orchestrationInstructions.ts`、`attachmentPrompt.ts`、`subagentProjection.ts`、`threadTitleContext.ts`                              | 上下文预算与提示装配（Provider 无关的横切）                                                                                                | 对应 `native-context.ts`、`native-attachments.ts`、`native-identity.ts`                                          |
| `src/server/processGroup.ts`、`pathExpansion.ts`、`collectStreamText.ts`、`nativeProtocolLogging.ts`、`ProviderEventLoggers.ts`、`randomUuid.ts`、`IdAllocator.ts`、`errors.ts`、`failure.ts` | 进程组、路径展开、流聚合、协议日志、id 与错误工具                                                                                          | 对应 `native-executable.ts`、`native-rpc-transport.ts`、`native-failure.ts`、`native-event-queue.ts`             |
| `src/client.ts`                                                                                                                                                                               | `ProviderClientDefinition`：UI 用的 label/icon/settings schema/environment 字段/featured                                                   | 未移植；UI 属后续片（现入口 `packages/setting-ui/src/components/AISettings.vue`、`LocalAgentSettings.vue`）      |

### 3.3 各 Provider 实现包

| T3 包                                                                                                        | 内容                                                                   | MemoFlow                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `provider-acp/`                                                                                              | 官方 ACP SDK 运行时：session runtime、模型/模式配置、审批、elicitation | 对应 `local-agent/acp/`（`session-runtime.ts`、`session-config.ts`、`elicitation-form.ts`、`adapter.ts`）与 `acp-driver.ts`             |
| `provider-acp-registry/`                                                                                     | 自定义 ACP Agent：registry 支持、安装、探针、认证、会话分页            | 对应 `local-agent/acp-registry/`（`registry-support.ts`、`driver.ts`、`probe.ts`，仅已验证的 Gemini/OpenCode/Goose）                    |
| `provider-cursor/`、`provider-muse/`、`provider-kiro/`、`provider-pi/`、`provider-opencode/`、`provider-fx/` | 各 Agent 的驱动与服务端入口                                            | `pi` 对应 `local-agent/pi/`；`gemini`、`opencode`、`goose` 以 ACP 形式在 `acp-registry/registry-support.ts` 登记；Cursor/Fx/Kiro 未移植 |
| `provider-testing/`                                                                                          | 驱动测试替身                                                           | 对应 `local-agent/__testing__/acp-replay.ts`                                                                                            |

### 3.4 `apps/server/src/provider`（运行与注册表）

按前缀聚类，共 68 个非测试文件；下表每行覆盖同前缀的全部文件。

| T3 文件（组）                                                                                                                                                                                                                                                                                                                                                           | 作用                                                                                                                    | MemoFlow                                                                                                                                  |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `ProviderInstanceRegistry.ts`、`ProviderInstanceRegistryHydration.ts`、`ProviderInstanceRegistryMutator.ts`、`unavailableProviderSnapshot.ts`                                                                                                                                                                                                                           | 设置→活实例的协调：按 kind 建驱动、读 secret 引用、重建不可用实例、变更流                                               | 对应 `application/agent-instance/agent-instance.registry.ts` + `agent-instance.repository.ts`（身份/配置权威）；驱动创建仍由 runtime 分支 |
| `ProviderRegistry.ts`、`providerStatusCache.ts`、`builtInProviderCatalog.ts`、`ProviderOrchestrationAdapterInfrastructure.ts`                                                                                                                                                                                                                                           | 机器级 Provider 列表/刷新、快照落盘缓存、内置目录源、编排基础设施                                                       | 对应 runtime 的 `probeDefaultDriver` 与连接仓储；无磁盘快照缓存                                                                           |
| `builtInDrivers.ts`                                                                                                                                                                                                                                                                                                                                                     | 内置驱动常量数组与用量驱动顺序                                                                                          | 对应 `local-agent/built-in-drivers.ts`（仅 ACP 驱动）+ 新建 `local-agent/agent-provider-registry.ts`（Codex 注册示例）                    |
| `ProviderCredentialStore.ts`、`ProviderHostLive.ts`                                                                                                                                                                                                                                                                                                                     | 凭据存储：`sha256("${driver.length}:${driver}${bindingId}")` 作 key 写入 `ServerSecretStore`；Host 提供 `credentials()` | 对应 `IAIProviderSecretVault` 与 `AISecretCipher`（`enc_v3`，AES-256-GCM）；本片只存引用                                                  |
| `ProviderAuthService.ts`                                                                                                                                                                                                                                                                                                                                                | 认证流程的 RPC 编排                                                                                                     | 对应 `antigravity-login.ts` 与 transport 的登录端点                                                                                       |
| `providerInstallation.ts`、`VendorCliInstallation.ts`、`ProviderInstallationGate.ts`、`localBinaryProbe.ts`、`managedRelease.ts`、`ProviderHostPathWatcher.ts`                                                                                                                                                                                                          | CLI 安装/升级门禁与二进制探测                                                                                           | 未移植（用户自行安装 Agent）                                                                                                              |
| `providerMaintenanceRunner.ts`、`providerMaintenanceCommandCoordinator.ts`、`providerCompatibility.ts`、`ModelManifest.ts`、`model-manifest.json`、`ClaudeModelManifest.ts`、`ClaudeModelCatalog.ts`、`ClaudeCodeModelRoutes.ts`、`CodexChatGptModels.ts`、`codexModelCatalog.ts`                                                                                       | 模型清单（远程 + 内置）、模型目录与兼容性/升级提示                                                                      | 未移植；MemoFlow 模型来自实时探测                                                                                                         |
| `Codex*`（`CodexProvider`、`CodexChatGptAuth`、`CodexChatGptHandoff`、`CodexChatGptSessionLock`、`CodexCliAuth`、`CodexManaged*`、`CodexMcpElicitation`、`CodexToolPresentation`、`CodexThreadRevert`、`CodexTurnTokenUsage`、`codexUsageLimits`、`codexLaunchArgs`、`CodexDeveloperInstructions`、`CodexInstallation`、`CodexAuthCallbackPage`、`CodexManagedErrors`） | Codex 驱动、ChatGPT 登录、托管运行时、token broker、工具呈现、回退、用量                                                | 对应 `local-agent/codex/`（`driver.ts`、`client.ts`、`adapter.ts`）；ChatGPT OAuth 由 Codex CLI 自己持有，MemoFlow 不接管                 |
| `Claude*`（`ClaudeProvider`、`ClaudeAuth`、`ClaudeTurnTokenUsage`、`claudeUsageLimits`、`claudeResetCredits`）                                                                                                                                                                                                                                                          | Claude 驱动、认证、token/额度                                                                                           | 对应 `local-agent/claude/`                                                                                                                |
| `Antigravity*`、`antigravity*`（`AntigravityProvider`、`AntigravityInstallation`、`AntigravityAuth`、`antigravityAuthSupport`、`antigravityCallback`、`antigravityCliRelease`、`antigravityUsageLimits`）                                                                                                                                                               | Antigravity 驱动、安装、Google 登录、回调、用量                                                                         | 对应 `antigravity-driver.ts`、`antigravity-login.ts`、`antigravity-native.ts`、`antigravity-login-process.ts`                             |
| `Kiro`、`Errors.ts`、`EventNdjsonLogger.ts`、`DocumentText.ts`、`documentTextWorker.ts`、`userInputAttachments.ts`、`resetCreditCoordinator.ts`、`ProjectSettingsOverrideSweep.ts`、`AcpRegistrySessions.ts`、`ProviderUsageLimitsIngestion.ts`                                                                                                                         | 其余驱动/日志/附件/会话辅助                                                                                             | 附件对应 `native-attachments.ts`；日志与 ACP 会话管理未移植                                                                               |
| `Drivers/CodexDriver.ts`、`Drivers/ClaudeDriver.ts`、`Drivers/AntigravityDriver.ts` 及其 `*Usage`/`*Home`/`*Skills`/`*Maintenance`                                                                                                                                                                                                                                      | 三个原生驱动的实现与周边                                                                                                | 同上，对应 `local-agent/{codex,claude}/`、`antigravity-*`                                                                                 |

### 3.5 会话消费（orchestration-v2）

| T3 文件                                                           | 作用                                                                            | MemoFlow                                                                                    |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `ProviderAdapterRegistry.ts`                                      | 按 `instanceId` 取编排适配器；无适配器时报 `ProviderAdapterRegistryLookupError` | 未移植：会话直接持有 `LocalAgentRuntime` 连接（`AgentInstanceModelBinding` + conversation） |
| `ProviderEventIngestor.ts`、`RuntimePolicy.ts`、`runtimeLayer.ts` | 消费 Provider 事件、运行时策略、组装层                                          | 对应 `local-agent-runtime.ts` 的事件归并与 `permission-policy.ts`                           |
| `ws.ts`、`textGeneration/TextGeneration.ts`（`apps/server/src`）  | 暴露 Provider 状态与文本生成                                                    | 对应 transport 控制器（`agent-instance.controller.ts` 等）                                  |

### 3.6 Secret Provider

| T3 文件                                                                       | 作用                                                                            | MemoFlow                                                                                           |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `secret-provider-core/src/shared/definition.ts`                               | `SecretProviderDefinition`（kind/label/configSchema/`isReference`）与去重注册表 | 新建的 `AgentProviderRegistry` 采用同样的去重策略（T3 的 provider 驱动列表本身是常量，无注册 API） |
| `secret-provider-core/src/server/SecretResolver.ts`、`driver.ts`              | 按 `SecretReference` 解析并缓存值                                               | 对应 `IAIProviderSecretVault.resolve()`                                                            |
| `secret-provider-definitions/src/registry.ts`、`secret-provider-onepassword/` | 内置 secret provider 列表（当前仅 1Password）                                   | 未移植（MemoFlow 用环境密钥 + `AISecretCipher` 落库，不接 1Password）                              |

### 3.7 Web/UI

| T3 文件                                                                                                                  | 作用                                   | MemoFlow                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------ | -------------------------------------- | -------------------------------------------------------------------------------------------- |
| `apps/web/src/components/settings/AddProviderInstanceDialog.tsx`、`ProviderSettingsForm.tsx`、`ProviderInstanceCard.tsx` | Provider 实例的新增/设置/卡片          | 后续片；现入口 `packages/setting-ui/src/components/AISettings.vue`、`LocalAgentSettings.vue` |
| `apps/server/src/policy/managedProviders.ts`                                                                             | 管理员策略允许的 driver 列表与固定配置 | 未移植（无托管策略）                                                                         |

## 四、凭证存储（T3 的两条路径）

1. **设置内引用**：`SecretReference = { provider, reference }` 存在 `ServerSettings.secretProviders` 与实例 `environment` 里，设置文件从不含明文；`SecretResolver` 在构建实例时解析，失败标记为不可读并保留旧值。
2. **宿主托管凭据**：`ProviderHost.credentials(namespace, bindingId)` → `ProviderCredentialStore.make` 把 `driver + bindingId` 做 sha256 得到 `provider-auth-<hex>`，写入 `ServerSecretStore`（`apps/server/src/auth/ServerSecretStore.ts`）。驱动的 OAuth token 走这条路径，不进设置文件。
3. ACP Registry 自定义 Agent 的 `headers` 是 write-only：`AcpRegistrySetProviderInput` 接收，列表响应刻意不返回。

MemoFlow 现状：HTTP AI Provider 用 `AIProviderCredentialRef` + `IAIProviderSecretVault`（Prisma/PowerSync 两套适配器），明文只在执行边缘解析；本地 Agent 使用各 CLI 自己的登录（例如 Codex `~/.codex`），MemoFlow 不复制其 token。因此本片新增的 `ProviderCredentialReference` 只包装 vault 句柄与展示名，没有值字段；设置结构与既有 vault 均不改。

## 五、模型发现

T3 的模型列表有四个来源，按优先级叠加：

1. **驱动探测**：`snapshotProbe.ts` / 各驱动 `create` 内启动或查询 CLI，得到 `ServerProviderModel[]`（随版本、账号变化）。
2. **内置/远程清单**：`ModelManifest.ts` 拉取 `model-manifest.json`（1 小时 TTL，失败 5 分钟退避，离线用打包版本），给出 slug、名称、别名、capabilities、`releasedAt`、`minVersion`。
3. **目录归类**：`ModelCatalog.applyModelCatalog` 把清单与探测结果合并：legacy 标记、`defaultChatModel`、别名迁移、`updateRequiredModels`（Codex 装了旧 CLI 时提示升级）。
4. **用户自定义**：`CustomModelSetting` 允许实例在 `config.models` 里追加自定义模型（`customModelEntries`，`packages/shared/model`）。

选择时 `DEFAULT_MODEL_BY_PROVIDER` 和 `MODEL_SLUG_ALIASES_BY_PROVIDER` 提供每种驱动的默认与别名。

MemoFlow 现状：模型只来自驱动 `probe()`（Codex `model/list`、Claude 原生列表、ACP `session/new` 的 `availableModels`），由 `LocalAgentStatus.models` 返回；用户选择存在 `AgentInstanceModelBinding`（instanceId + connectionId + modelId）。没有远程清单、别名表或 legacy 归类，本片不引入。

## 六、本片新增骨架

| 新文件                                                                       | 内容                                                                                                                                                                                                                                                                                        |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/ai/src/server/local-agent/provider-core/provider-registry.ts`      | `AgentProviderKind`（开放 slug）、`BUILT_IN_AGENT_PROVIDER_KINDS`（取自 `LocalAgentDriverSchema`）、`AgentProviderDefinition { kind, displayName, origin: 'built-in' \| 'custom', credential?, createDriver }`、`AgentProviderRegistry`（register/unregister/get/has/list，重复 kind 拒绝） |
| `packages/ai/src/server/local-agent/provider-core/provider-credential.ts`    | `ProviderCredentialReference { credentialRef, label? }`（strict，只接受 vault 句柄）与校验构造器                                                                                                                                                                                            |
| `packages/ai/src/server/local-agent/agent-provider-registry.ts`              | 内置注册示例：Codex（`createCodexDriver` 原样接线，不改调用路径）与 `createDefaultAgentProviderRegistry()`                                                                                                                                                                                  |
| `packages/ai/src/server/local-agent/provider-core/provider-registry.spec.ts` | 注册/注销/取用/列出、重复与伪造拒绝、自定义 kind 规则、凭证引用形状、Codex 默认注册                                                                                                                                                                                                         |

边界：`AgentInstanceRegistry` 仍是实例与对话绑定的配置权威；新注册表只回答“有哪些 Provider kind、如何构造其驱动”，不探测、不持久化、不启动进程、不读写凭据值。

## 七、第 3 片：注册表接线、会话内切换与自定义 ACP Agent

第 1 片的注册表只有 Codex 一条，未在执行路径上（第 2 片欠账）。第 3 片补齐三件事，均以 T3 为 oracle。

### 7.1 注册表真正接线

| T3                                                                          | MemoFlow                                                                                                                                                                                                   |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/server/src/provider/builtInDrivers.ts`（`BUILT_IN_DRIVERS` 常量数组） | `agent-provider-registry.ts` 的 `builtInAgentProviderDefinitions()` 注册全部 kind（Codex/Claude/Pi/DSH/Antigravity/Gemini/OpenCode/Goose/`custom-acp`），`createDefaultAgentProviderRegistry()` 供宿主使用 |
| `ProviderInstanceRegistry` 按 kind 建驱动                                   | `LocalAgentRuntime.driver()` 改为 `createRegisteredAgentDriver(registry, input)`；未注册的 kind 报 `LOCAL_AGENT_UNAVAILABLE`，不再有硬编码分支                                                             |
| `adapterDriver.ts` 从 `ProviderDriver.create` 构造                          | `agent-driver-catalog.ts` 是每 kind 的实现（T3 `Drivers/`），注册表决定“有哪些 kind”；`built-in-drivers.ts` 双轨已删除                                                                                     |

宿主可用 `LocalAgentRuntimeOptions.providers` 注入更窄的注册表，测试与受限宿主因此能证明“未注册即不可执行”。

### 7.2 会话内切换（T3 `provider.switch`）

| T3                                                                                                                                  | MemoFlow                                                                                                                                                                                                           |
| ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `OrchestrationV2Command` 的 `provider.switch`（`packages/contracts/src/orchestrationV2.ts:4236`）与 `thread.provider-switched` 事件 | `LocalAgentClientCommandSchema.switch_conversation`；`LocalAgentRuntime.switchConversation()`                                                                                                                      |
| Thread 身份、历史、条目顺序不变，只换 provider session                                                                              | 同一 conversation id 与全部 items 不变；`LocalAgentRepository.switchConversation()` 原子改写 connection/model，清空 `nativeSessionId` 与 `accountFingerprint`                                                      |
| 切换中 provider 拿到“上次之后”的历史（`handoffBudget.ts`、`handoffCoverage()`）                                                     | `native-handoff.ts` 的 `buildContextHandoff()`：使用共享预算剩余字节、逐条标注 role/id/时间、保留最早 user 与最新消息、报告覆盖与省略数；作为 `memoflow_thread_handoff` application context 注入，纳入且成功后清除 |
| 活跃 turn 拒绝切换（`providerSwitchWaitsForTurn`）                                                                                  | `switchConversation()` 在存在同会话 run 或待答 ask-user 时抛 `CONFLICT`                                                                                                                                            |
| 切换后旧 provider 的 session 不复用                                                                                                 | `dispatchMessage` 在 handoff 生效时传 `nativeSessionId: null`，且 `bindSession` 只接受本 Agent 的 session                                                                                                          |

UI：`useComposerModelSelection.composerSwitchBlockedReason()` 不再把“会话已打开时的其它 Agent”判为 `incompatible`；`selectComposerModel()` 在有会话时调用 `switchConversation()`，宿主确认后才移动本地选择（失败保留原选择并提示）。

### 7.3 自定义 ACP Agent（T3 `acpRegistry`）

| T3                                                                                          | MemoFlow                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ProviderDriverKind` 开放 slug；自定义 Agent 是 `acpRegistry` 驱动下的实例                  | 新增 `LocalAgentDriverSchema` 的 `custom-acp` kind；一个 kind 承载任意用户 Agent，实例各自携带启动配置                                                                                                |
| `AcpRegistrySetProviderInput` 的 `providerId/apiType/baseUrl/headers`，`headers` write-only | `LocalAgentAcpLaunchSchema { args, credentialEnvName, credential? }`：`args` 是固定 ACP 入口参数（字符受限，拒绝 shell 注入）；`credentialEnvName` 是注入用的环境变量名；`credential` 只存 vault 句柄 |
| 设置内不含明文；`ServerSecretStore` 保存                                                    | `AgentRegistryCommandSchema.credentialValue`（write-only）→ `AgentInstanceRegistry.mintCredential()` → `IAIProviderSecretVault.store()`；客户端自带的句柄被丢弃；替换/删除时 revoke 旧句柄            |
| 驱动启动时合并 environment                                                                  | `customAcpLaunch().environment()` 在 spawn 前解析一次；缺失即 `LOCAL_AGENT_LOGIN_REQUIRED`；`AcpSessionRuntime` 只把值合入该子进程 env                                                                |
| `AcpRegistryProbeResult` 用一次性 `session/new` 探针                                        | `AcpRegistryDriver.probe()` 走同一 `probeAcpProvider`，无 prompt                                                                                                                                      |

设置 UI：`AgentInstanceWizard` 新增 “Custom ACP Agent” 卡片与 ACP 参数 / 凭据变量名 / API Key 三个字段；API Key 为 `type=password`、不显示既有值、保存后只留句柄。

未移植（与第 1 片判断一致）：在线 registry 搜索/下载、T3 的 `model-manifest.json`、usage/maintenance、1Password secret provider、记忆系统。
