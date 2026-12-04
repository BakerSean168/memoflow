# 桌面端对云端 API 的依赖审计

| 事项                                        | 分类     | 离线影响                                                          | 状态                               |
| ------------------------------------------- | -------- | ----------------------------------------------------------------- | ---------------------------------- |
| A1 邮箱注册、登录、会话检查与退出           | 认证     | 云端登录/校验不可用；已有本地 Profile 可继续使用，退出有本地清理  | 现行活代码                         |
| A2 Device Code 授权连接                     | 认证     | 新建连接及重新授权不可用                                          | 现行活代码                         |
| A3 GitHub 桌面登录中继                      | 认证     | GitHub 云端登录不可用                                             | 现行活代码                         |
| A4 账户安全与会话管理                       | 认证     | 修改密码/邮箱、验证及远端会话撤销不可用                           | 现行活代码                         |
| A5 外部 Agent PAT/OAuth 授权管理            | 认证     | 读取、创建、撤销云端凭据/授权不可用                               | 现行活代码；OAuth 按服务端开关     |
| S1 PowerSync 令牌、下载流及 CRUD 上行       | 数据同步 | 跨端同步不可用；本地读写继续，写入待上传                          | 现行活代码                         |
| S2 Profile SQLite 快照与重建                | 数据同步 | 首次拉取云数据降级/不可用；已有本地库无影响                       | 现行活代码；快照生成按配置启用     |
| S3 账户资料和头像传输                       | 数据同步 | 云端更新/未缓存头像不可用；本地资料保存与缓存可用                 | 现行活代码                         |
| O1 Task 提醒投影、修复与到点触发            | 其他     | 云账户的新提醒不能离线到点生成；已有任务管理可用（降级）          | 现行活代码                         |
| O2 Goal 提醒投影、修复与到点触发            | 其他     | 云账户的新提醒不能离线到点生成；已有目标管理可用（降级）          | 现行活代码                         |
| O3 云端通知 Fact、DeliveryPlan 与投递行生成 | 其他     | 云端新通知不能离线出现；既有收件箱/本地通知运行时可用（降级）     | 现行活代码                         |
| O4 Routine 排程与通知生成                   | 其他     | 云端负责的排程/通知离线降级；本地化进行中                         | 现行活代码；整改中（#1209/#1219）  |
| O5 云账户关闭及永久删除                     | 其他     | 这两项云账户生命周期操作不可用；普通本地退出仍可用                | 现行活代码                         |
| O6 本地 Profile 导入云账户及空账户判定      | 其他     | 导入预检/提交/远端核验不可用；自动邀请降级                        | 现行活代码                         |
| O7 可选云端 MCP 业务服务                    | 其他     | 选择该远端服务的外部 Agent 不可用；桌面自带本地 MCP/AI 不因此停用 | 现行活代码；可选扩展，按服务端开关 |

## 审计边界、基线与计数

审计日期：2026-12-04。工作树 `/home/baker/.t3/worktrees/memoflow/memoflow-cloud-audit`；分支 `review/cloud-api-dependency-audit`；开始时 HEAD 与 `origin/main` 均为 `f30df9c5f81ba3d9903dfa735fd2cbe479459a16`，工作树干净。结论针对这一代码快照，不声称验证了线上部署开关、生产运行状态或实际断网行为。

按功能事项计数，非按 URL 或 worker 数量计数：**认证 5 项，数据同步 3 项，其他 7 项**。其中 O7 是桌面账户设置暴露的可选云端扩展，桌面应用自身没有默认向 `/mcp` 调用的证据；若只统计桌面自身功能，排除 O7 后为 **6 项其他依赖**。同一提醒的投影、repair、执行归在一个事项，O3 单列通用通知计算边界，不能将三者的离线损失相加为三个独立故障。

只读检索 Electron main、renderer 入口与实际 DI、所用共享模块、API 组合根、服务端执行器、同步规则及相关测试。没有执行产品、访问生产或修改产品代码；只交付本报告。Routine 按已知线索引用，不重新审查其排程细节。下面的文件路径均相对于工作树根，行号指审计基线；无法仅由静态代码证明的行为已标明推断。

## 一、主动 HTTP 调用与传输入口

### API 地址和 renderer 的实际装配

- `apps/desktop/src/main/utils/api-config.ts:102` 的 `getApiBaseUrl()`：依次读取 `MEMOFLOW_API_URL`/`API_BASE_URL`、本地 runtime config、`VITE_API_BASE_URL`、`VITE_API_URL`、`PROXY_TARGET_URL`、`API_DOMAIN`；打包默认 `https://memoflow.bakersean.top/api/v1`。`getWebAppUrl()` 读取 Web URL/CORS 配置并回退 API origin。此处 runtime config 是本地读取，不是远程配置服务。
- `apps/desktop/src/renderer/bootstrap/app.ts` → `apps/desktop/src/renderer/platform/di-app.ts:120`：Account、Goal、Task、Schedule、Repository、Routine、Notification、Setting、AI、DataPortability 等实际装配 IPC client。共享 packages 存在 HTTP adapter，并不等于桌面使用该 adapter；没有把 Web 的 `/tasks`、`/goals`、`/ai/runtime/*` 等路由误计为桌面 HTTP 请求。
- 云端调用集中在 main 的 `main.ts`、`database/powersync.ts`、`profile/`。`external-agent-ipc.ts` 经共享 bearer client 发请求；SDK 的 PowerSync 流和自动更新的 HTTP 另行核对。

### A1 邮箱注册、登录和云端会话（认证；活代码）

用途：获取/恢复云端身份，会话凭据留在 main。

| 方法与端点（相对 API origin）   | 调用方证据                                                                                                 |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| POST `/api/auth/sign-in/email`  | `apps/desktop/src/main/profile/desktop-cloud-sign-in-service.ts:71`                                        |
| POST `/api/auth/sign-up/email`  | 同文件 `signUp()`，约 81 行                                                                                |
| GET `/api/auth/get-session`     | 同文件 `readSession():297`；`desktop-cloud-connection-manager.ts:270`；Device Code 连接后也读取（见 A2）   |
| POST `/api/auth/sign-out`       | `desktop-cloud-sign-in-service.ts:328`、`desktop-cloud-connection-service.ts:153`、`cloud-auth-ipc.ts:157` |
| 浏览器打开 `/auth?scene=forgot` | `desktop-cloud-sign-in-service.ts` 的 `openPasswordRecovery()`；桌面不直接提交找回表单                     |

服务端：`packages/cloud-auth/src/server/cloud-auth.ts`（Better Auth），API 入口 `apps/api/src/server.ts` 创建并挂载 cloud auth。`cloud-session-store.ts` 的本地 token 读取不是额外刷新端点；未发现桌面单独调用 refresh-token URL。

离线：新登录、注册、远端检查不可用；这不等于整个桌面不可启动。`cloud-auth-ipc.ts` 的 `disconnectCloudSession()` 先清本地会话，再限时 fire-and-forget 退出远端；远端断线不阻塞本地退出。

### A2 Device Code 授权（认证；活代码）

用途：通过浏览器批准桌面云连接/重认证。

`apps/desktop/src/main/profile/device-auth-coordinator.ts:145` POST `/api/auth/device/code`，`:297` POST `/api/auth/device/token`（轮询），`:411` GET `/api/auth/get-session`；浏览器打开返回的 `verification_uri_complete`。`main.ts` 创建 coordinator 并接入 cloud auth IPC。服务端由 `packages/cloud-auth/src/server/cloud-auth.ts` 的 device authorization 配置承接。

离线：新连接、重认证不可用；已有本地数据不因此消失。

### A3 GitHub 登录中继（认证；活代码）

用途：将浏览器 GitHub 登录安全地交回 Electron。

`apps/desktop/src/main/profile/github-sign-in-coordinator.ts:72` 浏览器 GET `/api/auth/desktop-sign-in/github`，本地监听 `127.0.0.1:<随机端口>/auth/callback`，`:221` POST `/api/auth/desktop-sign-in/exchange`。服务端 `packages/cloud-auth/src/server/desktop-sign-in.ts`；`main.ts:918` 实际创建。回环 HTTP 是本地回调，云端 exchange 才是云依赖。

离线：该登录方式不可用。未发现这条中继被用于非登录业务。

### A4 安全设置（认证；活代码，永久删除另见 O5）

用途：密码、邮箱验证、云会话查看与撤销。

`apps/desktop/src/main/profile/cloud-auth-ipc.ts:66` 的 `ACCOUNT_SECURITY` 根据 action 转发到 `/api/auth/account-security/<action>`：`sessions` 用 GET；`request-verification`、`verify-email-code`、`change-password`、`verify-password`、`change-email`、`revoke-session` 均用 POST。枚举来自 `packages/cloud-auth-contracts/src/index.ts:244` 起；服务端 `packages/cloud-auth/src/server/account-security.ts`、`account-email-verification.ts`。

离线：上述安全操作不可用。`delete-account` 虽然共享该前缀，但执行业务数据删除，依照命题归 O5，不归认证。

### A5 PAT/OAuth 凭据管理（认证；活代码）

用途：查看、授予和撤销外部 Agent 访问授权，符合本次允许的 PAT/OAuth 授权定义。

`apps/desktop/src/main/profile/external-agent-ipc.ts:60` 实际创建 `createExternalAgentBearerClient()`；`packages/cloud-auth/src/client/external-agent-client.ts:19`、`:88` 起生成：

| 方法      | 路径（相对 API origin）                  |
| --------- | ---------------------------------------- |
| GET       | `/api/v1/agent-connections/capabilities` |
| GET、POST | `/api/v1/agent-connections/pats`         |
| DELETE    | `/api/v1/agent-connections/pats/:id`     |
| GET       | `/api/v1/agent-connections/oauth`        |
| DELETE    | `/api/v1/agent-connections/oauth/:id`    |

服务端 `apps/api/src/modules/agent-gateway/`，`packages/cloud-auth/src/server/scoped-pat.ts`、`external-agent-oauth.ts`。共享 client 另有 `/api/auth/external-agent/consent-request` 和 `/api/auth/oauth2/consent`，但桌面 IPC client 的 `consentRequest`/`decideConsent` 明确 unsupported，不能当作桌面直接请求。

renderer `di-app.ts:129` 注入服务，`packages/account-ui/src/account/components/ExternalAgentConnectionsSection.vue:140` 实际读取 capabilities、PAT 和 OAuth 列表。离线：管理界面请求失败；本地 MCP 的凭据管理是另一条本地路径。云端 MCP 执行业务见 O7。

### S1 PowerSync 通道（数据同步；活代码）

用途：搬运云账户行数据、执行上传 CRUD。

- `apps/desktop/src/main/database/powersync.ts:223` GET `/powersync/token`，`:302` PUT `/powersync/crud`（相对 `getApiBaseUrl()`）；token 响应给 SDK 配置 PowerSync endpoint 和 JWT。SDK 使用该 endpoint 的同步流，`powersync-http-transport.ts` 是自定义 HTTP 传输，不能只搜索字面 fetch URL 就漏掉这条通道。
- `apps/api/src/modules/powersync/module.ts:95`、`:225` 路由；`crud-executor.ts` 的 `executeCrudBatch()` 做授权、版本/自然键冲突处理、规范化和数据库写入。`docker/powersync/sync-config.yaml` 明确哪些行同步到桌面。
- 服务端还提供 GET `/powersync/schema`，没有发现桌面调用，不纳入主动调用清单。

离线：下载流和上传不可用，本地 SQLite 继续读写，上传队列积压。校验与冲突控制按数据同步归类；CRUD 并非所有行为都可因此免责：`crud-executor.ts:474` 后的 Routine schedule hook 是业务触发，归 O4；Task/Goal 提醒投影及执行归 O1/O2，而非把这些计算隐藏在“同步”名下。

### S2 Profile 快照（数据同步；活代码）

用途：用已同步数据的 SQLite 快照加速云 Profile 初次落地，不生成领域业务事实。

`apps/desktop/src/main/profile/profile-snapshot-service.ts:130` GET `/powersync/profile-snapshot`，`:179` GET manifest 给出的 download URL；API `apps/api/src/modules/powersync/module.ts:175` 对应 `/powersync/profile-snapshot/download/:snapshotKey/:version`。`:212` 将相对下载路径按 API base 解析。`desktop-profile-runtime-manager.ts:807` 实际调用 `hydrateIfNeeded()`。

云端生成：`apps/api/src/shared/infrastructure/cron/register-cron-jobs.ts` 注册 `powersync:snapshot-rebuild`；`jobs/snapshot-rebuild.job.ts`、`modules/powersync/snapshot-builder.ts` 复制 PowerSync 数据并发布快照。目录/开关未配置时可以不生成。属于同步基础设施，不是云端业务排程。

离线：已有本地库在 `hydrateIfNeeded():45` 直接跳过；首次获取云数据不可用。下载/验证失败有回退空本地库分支；不能承诺断网时能首次看到云端数据。

### S3 账户资料和头像（数据同步；活代码）

用途：将用户已编辑资料、PNG 头像存到云账户，并读取头像元信息/内容。

`apps/desktop/src/main/main.ts:551` 的 `cloudAvatarRequest()` 与实际注入：GET `/accounts/me/avatar/meta`、GET `/accounts/me/avatar`、PUT `/accounts/me/avatar`（`:595–599`）；`:622` PUT `/accounts/me`。服务端 `packages/account/src/api/routes.ts:129` 起、`server/application/use-cases/commands/update-account-avatar.use-case.ts`；头像检查 PNG/大小并存 bytes 和更新时间，没有云端裁剪/AI 生成证据，所以按数据传输归类。

`packages/account/src/electron/desktop-account-profile-sync.ts` 的 `commitLocalProfileUpdate()` 先事务保存本地资料和同步意图，`flush()` 再调用 `pushCloudProfile()`，失败保留 pending。离线：资料本地保存可用，云端同步和未缓存头像读取不可用；已有头像缓存可用。共享 HTTP adapter 的 GET `/accounts/me` 在桌面被本地 IPC 读代替，没有计为桌面主动 HTTP。

## 二、云端生成、桌面消费的业务依赖

### O1 Task 提醒（其他；活代码）

用途：从 Task occurrence 和 reminder config 计算触发时间，到点写入通知请求。

证据链：

1. `apps/api/src/server.ts:306` 装配 Task Prisma projection source，`:340` 将 projection runtime 交给 Task；`:366` 注册 `createTaskReminderScheduledHandlerRegistration()`。
2. `packages/task/src/server/infrastructure/schedule-projection-source.ts:246` 的 `buildPlanProjection()` 遍历 occurrence、计算 reminderAt，`:284` 形成 `task.reminder.fire` intent，未指定 local execution domain。
3. `packages/schedule-orchestration/src/infrastructure-server/schedule-orchestration.module.ts:50` 订阅 Task 事件，`:63` 建立 Task repair lane，重建/清理期望 invocation 集合。`runtime/projection-repair-runtime.ts` 启动时执行修复，不应误称为独立的云端 Task cron。
4. `packages/scheduler/src/scheduling/execution-domain.ts:23` 默认执行域是 cloud；`server/application/scheduler/scheduled-invocation-queue.ts:134` 拒绝非本宿主域，只有 local host 没有 cloud peer 时才接管。
5. 桌面同样组装投影与 handler（`apps/desktop/src/main/main.ts:382`、`:437`），但 `:410` 的 `hasCloudExecutor()` 根据 Profile kind 判定，**云账户即使断网/刷新认证仍视为有 cloud executor**。`runtime/compose-schedule.ts:65` 固定本宿主执行域 local。

离线：云账户本地可以创建/编辑任务及 invocation，但不会离线接管 cloud 提醒；云端新增通知也无法下载，故提醒功能降级。纯 local Profile 因无 cloud peer 可以在本地执行，不能把这个问题扩展成“所有桌面任务离线不可用”。普通 occurrence 生成另见下文排除项。

### O2 Goal 提醒（其他；活代码）

用途：按目标时间框、剩余天数/时间进度/绝对时刻生成提醒，再写通知请求。

`packages/goal/src/server/infrastructure/schedule-projection-source.ts:64` 计算触发时间，`:201` 创建 `goal.reminder.fire` intent；`packages/schedule-orchestration/src/infrastructure-server/schedule-orchestration.module.ts:56` 增量事件和 `:80` Goal repair lane；`apps/api/src/server.ts:330` 注册 Prisma fire handler。桌面 `main.ts:404` 也注册 PowerSync handler，但同受 O1 的默认 cloud 域和云账户不接管规则约束。

离线：已有 Goal 本地查看、编辑和记录可用，云账户到点的新提醒生成/可见性降级；纯 local Profile 不受该云端归属限制。此项不是 Goal 全部业务的云端依赖。

### O3 Notification 物化和投递决策（其他；活代码）

用途：消费业务生成的 `notification.requested`，按 workflow、偏好、免打扰和通道能力生成通知 Fact、DeliveryPlan/decision 与 durable dispatch rows，再投递/重试。

- API `apps/api/src/runtime/compose-notification.ts:130` 创建 Prisma durable runtime；`apps/api/src/server.ts:268` 实际装配，明确只声明 `InApp` available。
- `packages/notification/src/server/infrastructure/runtime/notification.runtime.ts:293` 组装物化 use case；`notification-dispatch-loop.ts:289` 的 `processNotificationRequested()` 调用它，`:359` 从 shared outbox 认领请求。`server/domain/services/notification-policy.ts:35` 判定 supported/enabled/quiet hours，属于业务计算而不是搬运行。
- `docker/powersync/sync-config.yaml:38` 同步 `notifications`、`notification_delivery_decisions`、`notification_dispatch_outbox` 等；桌面收件箱通过本地 IPC 消费这些结果。
- 桌面 `apps/desktop/src/main/runtime/compose-notification.ts:143` **也创建完整本地 durable runtime**，主组合根声明 InApp/Desktop，`power-sync-notification-reliable.adapter.ts:769` 消费本地 shared outbox。不能说“通知物化只能在云端发生”。

离线：已经在云端生成但尚未同步、或未来才由云端触发的通知不能出现；已有收件箱、已落本地的工作和本地生成通知可继续。API 的通道能力只有 InApp，因此不能据此推断云端还生成可用的 Desktop/Email/短信投递或负责操作系统弹窗；本地 Desktop transport 才负责展示。这是云来源通知链条的条件依赖，并非全局通知引擎云端独占。

### O4 Routine（其他；活代码，整改中）

用途：云端负责的例程排程与通知生成。按本次已知结论引用根目录 `routine-local-generation-design.md`，以及 [#1209](https://github.com/BakerSean168/memoflow/issues/1209)、[#1219](https://github.com/BakerSean168/memoflow/issues/1219)，不重复细节审查。

离线：云端负责部分降级。本地化设计已入主干不代表迁移已经全部完成；本报告按整改中计入。Task、Goal 的独立依赖已在 O1/O2 查明，不能因为 Routine 正在本地化就视为同框架其他域也已本地化。

### O5 云账户关闭与永久删除（其他；活代码）

用途：关闭/删除账户及其业务状态、云端队列/数据，而不只是撤销会话。

- `apps/desktop/src/main/main.ts:646` POST `/accounts/me/close`；服务端 `packages/account/src/api/routes.ts:219` → `server/application/services/account-closure-coordinator.ts`：revoke、close、发布 `account:closed`，持久化操作结果。
- `apps/api/src/server.ts:551` 将 account closed worker 接入 cron；`shared/infrastructure/cron/register-cron-jobs.ts` 每分钟处理一次；`packages/account/src/server/infrastructure/workers/account-closed.worker.ts` 消费 outbox，真实 Routine/Notification/Repository consumers 由 API 宿主注入。这是关闭后的业务收尾，不是数据同步。
- 另一入口是 `apps/desktop/src/main/profile/cloud-auth-ipc.ts:74` POST `/api/auth/account-security/delete-account`；`packages/cloud-auth/src/server/account-security.ts:59` 的 `deleteCloudAccount()` 删除 occurrence、通知投递行、Task→Goal outbox、schedule rebuild outbox 等，再删除身份关联数据。认证前缀不能改变其业务删除性质。

离线：云账户关闭/永久删除不可用；`main.ts` 本地 closing marker、错误清理和成功后的 cloud disconnect 都依赖这次操作结果。普通本地退出、移除本地 Profile 不应与云端销户混同。本项因跨域业务副作用而保守归其他。

### O6 Profile 导入与云端空账户判断（其他；活代码）

用途：把本地 Profile 内容复制到云账户，云端预检、计划和应用复制、读回验证，再允许本地清理来源。

`apps/desktop/src/main/profile/desktop-profile-import-service.ts:30` 定义入口，通过 `profile-import-http.ts:11` 请求：

| 方法与端点（相对 API base）                       | 调用处                                            |
| ------------------------------------------------- | ------------------------------------------------- |
| POST `/data-portability/profile-import/preflight` | `prepare()`（:134）、恢复 prepared 阶段（:215）   |
| POST `/data-portability/profile-import/commit`    | 恢复/提交（:236）                                 |
| GET `/data-portability/profile-import/:requestId` | 状态恢复（:226）、删除源前复核（:290）            |
| GET `/accounts/me/data-summary`                   | `consumePrompt():335`，判定云账户为空才给导入邀请 |

服务端 `packages/data-portability/src/server/infrastructure/prisma-profile-import.ts:201` 的 preflight 和 `:251` 的 commit 重新 `planProfileCopy()`、`applyProfileCopy()`、核验 digest 与空目标；`apps/api/src/runtime/compose-data-portability.ts` / `compose-profile-import-capabilities.ts` 注入各领域 owner，导入后的 schedule recovery 接回业务投影。云端 summary 汇总各 owner 的业务存在性（`compose-business-data-summary.ts`）。

判定：虽然目标是迁移数据，但含云端复制规划、重建与服务端核验授权，不满足“只搬运数据”的严格口径，拿不准部分也按要求归其他。离线：预检/提交/服务端验证不可用，自动邀请失败后不阻塞普通使用；已落地 committed receipt 的后续本地校验有恢复路径，不能说全部恢复步骤都需要网络。该桌面实现未直接调用共享服务里的 archive chunk 上传 API；不能仅凭服务端存在这些端点就列为当前桌面请求。

### O7 可选云端 MCP（其他；活代码，扩展边界）

用途：让外部 Agent 经托管 `/mcp` 访问云端 Goal/Task/Knowledge 等读写能力。凭据发放是 A5；执行工具和读取云端业务结果是本项。

证据：`apps/api/src/server.ts:475–520` 给 gateway 注入业务 write ports、Goal/Task/Relation/Knowledge/Notification/Agent/Routine read ports，并按 `EAG_*` 配置启用；`apps/api/src/modules/agent-gateway/` 提供 MCP 宿主。桌面 `external-agent-ipc.ts` 和 `packages/account-ui/src/account/components/ExternalAgentConnectionsSection.vue` 暴露其授权管理，PAT 返回 audience。

离线：使用此云端服务的外部 Agent 无法调用，属于可选扩展不可用。**未发现桌面自带 AI 默认向这个 `/mcp` 发请求**；桌面本地 Agent/MCP bridge 和本地 Vault 是独立路径，不依赖它。此项按“云端托管服务有就列”计入宽口径 7 项，不能用它证明桌面核心 AI 必须经过 MemoFlow 云 API；核心直接/后台依赖只有前述 6 项。

## 三、已查过但不能判为新增云端依赖的路径

| 检查项                               | 文件级证据与结论                                                                                                                                                                                                                                                                                                            | 离线影响 / 状态                                                                                                                       |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Calendar/Planner 事件重建、冲突计算  | `apps/desktop/src/main/runtime/compose-schedule.ts` 创建本地 Schedule；`packages/schedule/src/server/infrastructure/schedule.module.ts:127` 创建 `ScheduleRebuildWorkerService`、domain event publisher；`createScheduleUseCases()` 创建本地冲突服务。编排 repair lanes 只有 Task/Goal/Routine，没有 Calendar reminder lane | 对本地已有数据无云计算依赖；活代码。跨设备更新仍需 S1，未发现独立云 Calendar 到点通知路径                                             |
| Task occurrence 补齐/状态维护        | `packages/task/src/server/infrastructure/task.module.ts:353` 无条件组装 `createTaskOccurrenceMaintenanceRuntime()`；`apps/desktop/src/main/runtime/compose-task.ts` 实际调用该模块                                                                                                                                          | 本地可计算；活代码。不可将 O1 提醒执行归属扩展到任务实例生成                                                                          |
| Task→Goal 进度 outbox                | `apps/desktop/src/main/main.ts:427` 传 `createGoalTaskProgressPowerSyncHandler()`；`runtime/compose-task.ts` 创建 `createTaskPowerSyncGoalOutboxRuntime()`；API 有 Prisma 对应实现                                                                                                                                          | 本地已知任务完成进度不必等待云端消费者；活代码。其他设备产生的数据到达仍需同步                                                        |
| 投影与 repair 总体                   | 桌面 `main.ts:382` 建立同一编排模块，`:426` 启动其 projectionRuntime；`schedule-orchestration.module.ts:63` 起声明 Task/Goal/Routine repair lanes                                                                                                                                                                           | 本地投影/修复本身不是云端独占；活代码。但执行域限制仍使 O1/O2 云账户提醒等待云端                                                      |
| Knowledge 附件/笔记、GitHub 仓库托管 | `apps/desktop/src/main/runtime/compose-repository.ts` 明确只用 `localVaultPort`；renderer `di-app.ts:157` 用 Repository IPC，非共享 repository HTTP adapter                                                                                                                                                                 | 本地 Vault 读写无 MemoFlow API 依赖；API 的 Knowledge/GitHub App 服务存在，但不是当前桌面必经路径。文件同步外部负责                   |
| AI 模型/OAuth、远程工具              | `apps/desktop/src/main/runtime/compose-ai.ts` 组装本地 AI runtime，`di-app.ts:164–170` 用 IPC；`packages/ai/src/server/infrastructure/gateways/` 的模型 fetch 面向 provider，local tool bridge 面向回环服务                                                                                                                 | 远程 provider/用户配置 MCP 离线可能不可用；这是外部网络依赖，未发现强制经过 MemoFlow API。不能把共享 Web AI HTTP adapter 当桌面云调用 |
| 更新检查与安装包下载                 | `apps/desktop/src/main/modules/desktop-update/infrastructure/published-github.provider.ts:120` 用 `api.github.com/repos/<repo>/releases`、GitHub release assets；Electron updater 执行下载                                                                                                                                  | 活代码，离线更新不可用；没有 MemoFlow API 更新检查依赖。测试 feed 属测试配置                                                          |
| 插件安装                             | `apps/desktop/src/main/plugins/plugin-installer.ts:115` 的 `request` 以及 `:140` release API、`:157` tarball                                                                                                                                                                                                                | 活代码，直接依赖 GitHub，离线安装/更新不可用；非 MemoFlow API 依赖                                                                    |
| 远程配置/功能开关拉取                | `utils/api-config.ts` 读取环境变量/本地 runtime config；所查实际装配无远程配置请求                                                                                                                                                                                                                                          | 未发现桌面远程配置轮询服务；A5 capabilities 只判断外部授权服务能力，不是全局远程配置                                                  |
| 遥测、日志上报、崩溃上传             | 检查 desktop main/renderer 网络入口、实际 DI 与 API logs/metrics 路由；未找到桌面向 `/logs`、`/metrics` 或专用遥测端点提交的调用链                                                                                                                                                                                          | 未发现第一方云端上报依赖；服务端存在运维接口不证明桌面使用                                                                            |
| 登录之外的 OAuth                     | 桌面直接请求为 A5 授权列表/撤销，云端 OAuth consent 在浏览器侧；AI provider 的 OAuth 在本地 AI 集成中处理                                                                                                                                                                                                                   | 未发现另一个必须依赖 MemoFlow API 的业务 OAuth 中继；云端 MCP 托管业务已列 O7                                                         |

这些排除结论限于基线内的第一方默认装配；用户装入任意插件或自定义 provider URL 后可以产生任意网络调用，不能由静态审计穷举。没有将“未找到消费者”直接等同“死代码”：上述活代码都有实际装配路径；共享 HTTP adapter 属于其他宿主使用的代码，不标为遗留死代码。本次未确认可据证据列为“疑似遗留死代码”的桌面云端请求。

## 结论与离线影响优先级

目标架构尚未完全满足。除认证和数据同步，宽口径共有 **7 项其他**，全为有装配证据的现行路径；其中 1 项是可选云端 MCP 扩展，排除它后桌面自身功能仍有 **6 项**。Routine 仅它一项明确按本次已知线索标为整改中，不能推及 Task、Goal。

按受影响子功能由不可用到降级排序：

1. **操作不可用**：O5 云账户关闭/永久删除；O6 云账户导入的云端阶段；O7 选择云端 MCP 的外部 Agent 调用（可选扩展）。
2. **产品日常体验降级**：O1 云账户 Task 提醒；O2 云账户 Goal 提醒；O3 云来源通知物化结果/投递决策的离线可见性；O4 Routine 排程与通知（整改中）。这些子功能无法离线获取新云端结果，但不阻断已落本地的数据管理。

最关键的证据是 `main.ts:410` 的云账户执行归属规则与 Scheduler 默认 cloud 域。桌面虽然拥有相同投影/repair/通知代码，断网不会把云端到点执行权转给桌面。相反，Calendar 重建、Task occurrence maintenance、Task→Goal outbox 有本地实现，审计未证明它们属于新增云端独占依赖。此区分决定后续本地化的范围，不能仅凭“用了 PowerSync”或“云端也有 worker”作判断。

## 交付校验

- 仅本报告进入 Git 变更，没有产品代码变更；未运行产品测试或访问生产。
- 按要求执行 `node ./tools/quality/fmt.mjs --write`。初次因工作树未安装依赖而缺少 oxfmt，随后通过 `pnpm dlx` 提供仓库指定的 `oxfmt@0.74.0` 完成格式化；最终执行 `--check --changed`，结果为 1 checked、0 different。
- 已尝试 `pnpm nx run memoflow:docs-check` 和 `pnpm nx run memoflow:governance-check`。pnpm 自动准备工作树依赖；Nx 入口无结果，禁用 daemon 后重试仍无结果，约 90 秒后停止本工作树相关命令。治理重试使用共享 nonblocking heavy lock、Nx parallel=2；未触碰其他工作树进程。不声称 Nx targets 通过。
- 单独执行 docs-check 对应的 `node ./tools/docs/check-docs-config.mjs`，退出码 0，输出 `[governance-check] passed.`。这只证明文档脚本通过，不代表完整 governance-check 及其依赖测试通过。
