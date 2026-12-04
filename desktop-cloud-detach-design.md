# 桌面端脱离 API 业务依赖设计

状态：设计提案，仅文档，不代表已实施或启用。基线：`origin/main` / `ddd7dcef04b7ace4de682a509c47dd96de132a04`，2026-12-04。审计输入：`review/cloud-api-dependency-audit` / `658e979a8` 的 `cloud-api-dependency-audit.md`。例程约束以同级 `routine-local-generation-design.md` 为准；其片 1/2 的计算入口、本机存储和 Notification scope 已进入本基线，durable Desktop 接管等后续工作仍是依赖，不能当作全部落地。

## 1. 决策与范围

按用户 2026-12-04 裁定，O1 Task、O2 Goal 提醒和 O3 桌面通知物化/决策移到 Desktop，O6 Profile 导入改为本地计划、判空、复制和核验。O4 Routine 由既有本地化线负责，本设计复用其机制与激活门，不重复实施。O5 账户关闭/永久删除保留云端。最终桌面只依赖云端认证、数据同步、账户关闭/删除；可选云端 MCP 服务外部客户端，不是桌面运行前提。

“脱离 API 业务计算”不等于首次同步无需网络：首次账户下载、提醒设备绑定、导入前的完整同步及上传确认仍属于认证/同步。已有完整缓存和执行授权后，提醒计算、恢复、物化、偏好决策及弹窗不等待 API。Web 的 InApp 通知仍由云端 Notification runtime 物化；桌面不再消费它的投递决策。云端为 Web 保留的计算不构成桌面依赖，但不能把桌面仍需的计算藏进 CRUD hook。

每账户沿用 Routine 的一台指定提醒桌面、deviceId/authorityEpoch、正常交接和禁止未确认强制接管。Task/Goal 使用同一授权配置的能力位，不建立第二个设备选主服务。非提醒桌面可管理业务、显示本机收件箱及完成业务动作，只有指定机可调度提醒和创建 Desktop dispatch。

本文是用户明确要求的根目录设计交付；实施要求、决定、验收、检查证据与交接落 Issue/PR，不把本文维护成进度日志。最终片只在临时隔离 Desktop 验证，停止于激活门，等用户裁定；不启用真实账户、不操作生产、不直接修改数据库或绕过权限。

## 2. 核读现状与目标

以下路径相对根目录，按本基线代码核对，不沿用审计旧行号。

| 项  | 现行真实路径                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 目标                                                                                                                                                    |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| O1  | `packages/task/src/server/infrastructure/schedule-projection-source.ts` 从 Active plan 的 reminderConfig 与 Pending/InProgress occurrence 算 anchor/reminderAt，仅保留未来时刻；按 occurrence 身份及 trigger 建 `task.reminder.fire`。`schedule-orchestration.module.ts` 事件投影/启动 repair → Scheduler invocation → `task-reminder-fire.handler.ts` 重读 plan/occurrence → shared outbox requested。API `server.ts` 组装 Prisma source/handler；Desktop `main.ts` 也装 PowerSync source/handler，但 `hasCloudExecutor` 对 registered profile 离线仍为真，默认 cloud 域不会转给 local host。 | Task Owner 计算本地 deadline，复用 durable 宿主驱动与 Notification 本机 scope。完成/暂停/重排撤销旧计划；不上传本机 invocation。                        |
| O2  | `packages/goal/src/server/infrastructure/schedule-projection-source.ts` 从 Planned/InProgress、未完成/归档/删除的 Goal 按 AbsoluteAt、RemainingDays、TimeProgressPercentage 算未来触发 → repair/projector → `goal.reminder.fire` → `goal-reminder-fire.handler.ts` 重读资格 → requested。API Prisma 执行，Desktop PowerSync handler 同受 cloud 域约束。                                                                                                                                                                                                                                        | Goal Owner 保留目标时间框与日历算法，在本地持久化触发计划；终态和变更到达立即撤销。                                                                     |
| O3  | API `runtime/compose-notification.ts`、`server.ts` 配 InApp；`notification-dispatch-loop.ts` claim shared outbox → CreateNotificationUseCase → policy → Fact + decision/plan + dispatch。`docker/powersync/sync-config.yaml` 下发 notifications/decisions/dispatch/interactions/preferences，**不下发 shared outbox**。Desktop `runtime/compose-notification.ts` 已装全套 durable runtime，支持 InApp/Desktop，PowerSync reliable adapter 消费本地 requested/dispatch。                                                                                                                        | 同步不可变业务请求，Desktop 本地 runtime 物化 Fact 和端内决策；Web 云端决策单独存储，不同步可执行 dispatch 给 Desktop。                                 |
| O6  | `desktop-profile-import-service.ts` prepare/recover 调 `/data-portability/profile-import/preflight`、`/commit`、`/:requestId`；consumePrompt 调 `/accounts/me/data-summary`。`prisma-profile-import.ts` 对目标加写锁，再判空、planProfileCopy/applyProfileCopy、digest readback；删除源前再次查远端 verified receipt。                                                                                                                                                                                                                                                                         | 同步屏障后由本地 Owner 判断完整账户视图，DataPortability Owner 本地复制核验；普通同步只运送数据并校验授权、版本与原子批次，桌面不再调用这四类业务端点。 |

提醒定义/完成输入已可同步：`sync-config.yaml` 包含 task_plans、task_occurrences、task_plan_history、goals、key_results、goal_records/reviews、user_preference_records。Task 完成状态是 occurrence 事实，Goal 完成是聚合状态/记录，不照搬 Routine interaction 协议另建一套“完成真相”。事件没有跨进程同步保证，下载行变化必须触发 Owner 重评估，不能只订阅 main 内存事件。

现有 Task/Goal handler 建议通道均为 **InApp + Push**，Desktop capability 不会自动把 Push 改成 Desktop；实施必须显式把本地提醒请求设为 InApp/Desktop，并经过原偏好、quiet hours、workflow policy，不能只改 executionDomain 后声称可弹窗。

## 3. O1/O2：业务 Owner 接入同一 durable 本地机制

### 3.1 复用边界与存储

依赖 Routine 片 3 的 durable Elapsed/WallClock 接管与启动/唤醒入口；先完成该入口，再将不含 Routine 语义的 deadline 驱动和事务调度 seam 经现有包公开入口复用。Routine 保有其 calculator、occurrence、Open 阻塞和 generation；Task/Goal 保有各自计算/资格检查，不导入 Routine 私有业务代码，不另造轮询器、调度服务或第二个治理 runtime。

共享机制负责单 profile 串行队列、最早 deadline timer、至多 30 秒补偿扫描、启动/唤醒/系统时间变化/同步到达重评估及关闭时取消。计划计算与宿主执行分开，clock 显式输入。Task/Goal 是一次性提醒 deadline，不把 Task 的 Relative 提前量错误转换成 Routine 完成后循环的 Elapsed；日历时刻使用 WallClock/时区解析，持续时长使用同一 elapsed deadline 驱动。

Task/Goal 各自 Owner 的 localOnly plan/state 存 scheduleRevision、业务 reminderKey、dueAt、消费/撤销状态、接管游标。通过显式表映射扩展 Notification 已落地的 `routine-local` storage scope 为可容纳 Task/Goal 与同步请求的 desktop-local scope；升级保留已有 routine_local 表数据/幂等身份，可继续映射这些物理表，不按 source 动态拼 SQL，不再复制一族运行时。scope 的改名/扩展是正式协议演进，不设临时双写兼容层。

本地到点事务：重读 Owner 资格/当前 revision/authority → 写消费状态 + 幂等 requested +（若需 Web）待同步请求。随后复用 Notification 原子 Fact/plan/dispatch 物化。事务失败全部回滚；重复执行只补缺失 requested，不写第二业务项。profile 切换、退出/删除、权限墓碑停止 worker 和窗口；不靠 token 是否可读决定执行权。

### 3.2 时间语义、身份与恢复

Task 保留 At/Window 起点、全天 09:00、Absolute、Relative Minutes/Hours/Days；Days 用账户时区日历减天，不能当 24 小时。普通 Task occurrence 生成继续归 Task 既有本地命令/生成机制，不要求云端补 occurrence；缺未来 occurrence 时由 Owner 恢复现有生成入口，不在提醒 runtime 造任务。Goal 保留时间框边界、目标日前 09:00 以及日历天百分比算法，不按数值完成进度触发。

现有 projector 丢弃 `runAt <= now`，不能直接拿它做恢复。将时间计算/候选生成从“只未来”的过滤中分离，经 Task/Goal 公开 runtime 入口返回到期候选；旧云端调用在退役前仍保持旧过滤。reminderKey 确定性包含 identity + Owner 类型/id + Task occurrenceKey（缺失时使用稳定 occurrence id）+ trigger 规范身份 + 影响时间的 scheduleRevision + dueAt。revision 仅含排程/触发器/时区字段，不含名称和普通进度版本；authorityEpoch 和轮询时间不进业务 key。修改 dueAt 产生新 key，展示名称变化不重复提醒。

首次切换不补全历史提醒：以 durable cutoverAt 为首次激活边界，边界之前的 Task/Goal 提醒归历史，未来计划重新计算。激活后休眠/退出跨过多个 deadline，按同一 Task occurrence 或 Goal 聚合选最近遗漏一次，记录其余错过项为 superseded；资格仍有效才提醒，保持原 dueAt。与 Routine 的 Elapsed 单 Open、WallClock 最近一次恢复并存，不强套其循环语义。已消费 key 在时钟回拨/重启/换机后不再提醒；未完成业务不代表要重复消费同一个一次性提醒。

完成、跳过、取消、删除、暂停、归档和提醒配置变更均撤销计划、pending/retryable dispatch 与可见窗口；呈现前重读资格。Task 取消完成按现有命令显式恢复状态，同一已消费 reminderKey 不重发，只有新排程才新提醒。定义冲突遵循 Owner 版本校验，上传拒绝不能用旧定义再次补弹。离线另一端的完成在收到前无法使提醒机静默；收到后先合并事实/撤销，再恢复 worker。

正常换机沿用 Routine 交接，将 Task/Goal 的消费 key/cutover 游标作为最小交接控制状态同步，不能只交完成事实：提醒已弹但任务未完成时，换机仍应防重复。无交接证明阻止激活。原子存储/重放保证逻辑幂等，物理呈现与 ack 崩溃窗口沿用现有 durable retry 限制，不承诺绝对 exactly-once 弹窗。

## 4. O3：请求同步，Fact 与投递决策按端隔离

### 4.1 请求契约与进入本机的路径

不直接同步 shared outbox（含 claim/lease/status），也不从同步 Fact 猜测补 Desktop dispatch。在 Notification Owner 新增不可变同步请求记录，承载 `notification.requested` 规范信封、requestId、identity、业务 key、协议版本、sourceRevision、createdAt/expiresAt、audience；独立的取消/撤回事实引用 requestId。请求身份与消费状态分离，云端/Web claim 不得把桌面标为已消费。

业务生产者在原事务写业务事实和 durable outbox，可靠转存同步请求须按 operationId 幂等；请求进入同步表后其存活不依赖 shared outbox succeeded 行。上传下发只做身份/来源权限、schema、版本和不可变校验，不执行通知 policy。Desktop 下载 watcher 将请求与本地消费标记事务性写入 desktop-local requested outbox；重启全扫未消费项，cursor 不替代逐 key 去重。物化失败继续重试，不因下载已完成而丢请求。过期/撤回先进入本机终态，不弹迟到旧消息；保留最小消费墓碑，清理不能使旧请求重放。

O1/O2 本机到点直接产生本地请求，无需先上传回流；如需 Web 可见，同事务另排可同步请求，相同 logical requestId 回流不再生成。Routine local-v2 依照原设计保持本机 scope，不因 O3 被重新上传。云来源请求必须由相应 Owner 已有事实/命令形成，不能为桌面在服务器保留按时排程或物化依赖。真正云端才知道的事件离线无法预知，只有请求同步落地后才能本地执行；这是数据可得性边界。

### 4.2 Web 与 Desktop 所有权

| 层                         | Web/云端                                                   | Desktop                                                                                           |
| -------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| 逻辑请求                   | 共用不可变 requestId；云端为 Web 消费、保留独立消费凭证    | 下载原始请求；设备各自记消费，不能修改云消费游标                                                  |
| Fact                       | `notifications` 中 Web scope Fact；物化幂等键含 web scope  | localOnly desktop scope Fact；键含相同 logical requestId + desktop scope，保留 source/businessKey |
| plan/decision/dispatch/ack | 云端只按 Web InApp capability 计算和执行                   | 本机按 InApp/Desktop capability、当前偏好/quiet hours 计算；Desktop dispatch 仅授权提醒机创建     |
| 已读/动作                  | 用户已读/归档意图可按 requestId 同步；业务动作仍调用 Owner | 同步用户意图投影到本机 Fact；呈现/重试回执不上传成全局已读或另一台可执行行                        |

两份 Fact 是同一请求的端内视图，不共享可变数据库行，不争同一个幂等键。Desktop inbox 对迁移后的请求只显示本机 Fact；legacy 云端 Fact 作为历史只读，按 logical requestId/legacy 映射去重。action 路由携带 scope + logical requestId + Owner 上下文，业务命令由 Owner 校验且 commandId 幂等，不能拿 Fact id 当跨端业务身份。偏好同步后各端按当地 capability 决策，不因 Web 已存在 InApp Fact 早退而漏建 Desktop dispatch。

Web 原有 InApp 功能不随桌面迁移关闭。Task/Goal 云端停止排程后，其 Web 提醒由桌面到点上传的 requested 物化，桌面关机/离线时 Web 可能延迟；不保留第二个 Task/Goal 云端计时器。其他 Web 云来源请求继续云端生产/物化。若要求 Web 在桌面关机时仍准点提醒，需产品另行裁定独立 Web 计算能力，不能称其为桌面兜底或恢复旧双生成。

### 4.3 通知切换与存量

先有请求同步及两端 scope，再切 Desktop 消费模式。对已切换账户，云端继续 Web InApp，但 PowerSync 不再下发新的 Web decision/dispatch 给新 Desktop worker；旧表历史下载可以保留，worker claim 显式按 scope/protocol 拒绝旧云端执行行。升级旧版设备或确认停止是激活前提，服务器过滤无法撤销离线旧版已缓存投递。

cutover 以 source/request 序号边界固化：边界前已物化 Fact 只迁历史，不补 Desktop 弹窗；边界后每个面向桌面的请求必须可下载，先持久化请求再允许其 shared outbox 清理。交界处 pending/running 请求可幂等转存，不能用 createdAt 墙钟猜边界。服务端投递前、本机物化/呈现前复核切换状态，避免同步中的旧 dispatch 与新请求双弹。回滚先停本机消费/dispatch 并保留墓碑，随后显式恢复旧同步消费；Web scope 不回滚为 desktop scope。

## 5. O6：本地判空与导入，不猜测不覆盖

### 5.1 判空证明

要防的事故是：未下载的数据被误判不存在，导入覆盖已有账户；预检后另一端写入；断点恢复/上传冲突后错误删除来源。`connected`、空 SQLite、下载快照成功、历史 `hasSynced=true` 或队列为零都不足以证明当前完整账户为空。

复用 `powersync-health.ts` 与真实 SDK checkpoint 边界；`powersync-first-download.spec.ts` 已区分连接成功与首次下载完成。导入准备必须等待本次会话覆盖当前 identity、schema/stream 版本及所有必需 owner 的完整 checkpoint，提交前再等新屏障；记录 proof 的 identity/profileGeneration、同步版本、水位及本地写入代数。在同一本地读事务逐 Owner 查询完整业务存在性。任一流未就绪、权限错误、未知 owner、同步中断、profile 切换或 proof 失效，结果为 unknown，**阻塞导入**，显示等待同步/重试，不提供忽略放行。自动邀请可延后且不打断普通使用，手动入口也不能越过门。

本地 summary 的 Owner 集合须与 `compose-business-data-summary.ts` 等价：Goal、Task、Label、Schedule、Routine、Repository、AI、Notification、Relation，包括归档记录与交互；默认账户资料/偏好不算业务存在。使用各 Owner presence port 的 PowerSync 实现，不能在 Profile service 维护易漏的裸表计数。

当前同步覆盖有真实缺口：AI presence 还检查 provider config/secret/onboarding 和 Mastra threads/messages/workflow snapshot，现有流没有这些完整内容；Repository presence 实际检查 knowledgeRemoteBinding/knowledgeWriteRequest，现有流同样未覆盖，不能从 task/goal 为空推断。实施须由各 Owner 提供**随数据写事务更新的同步存在性事实及版本**，或补齐其可同步数据；秘密只同步存在性而非密钥。既有数据必须完成正式回填，missing/版本不匹配仍为 unknown。它们是持续维护的 owner 数据投影，不是导入时调用远端 summary。没有覆盖证明，O6 不可激活。

### 5.2 本地复制与同步冲突边界

完整 checkpoint 仅证明一个水位的空，不能保证另一客户端随后不写。保留不覆盖现有数据的不变量：本地 `compose-profile-portability.ts` 复用 PortableCapabilityCoordinator 的 decode/planProfileCopy/applyProfileCopy/readProfileManifests；Owner 负责 ID 重映射、归属验证与不可导入项 blockers。目标只能 insert-if-absent，偏好/账户默认值依既有保留规则处理，不任意 upsert。串行 profile exclusive + 一个 SQLite 写事务重验 proof/summary、应用计划、存 journal/manifest 与同步意图。预检后本地/下载写入改变代数则 TARGET_CHANGED，重新同步规划。

全账户并发还需同步协议的原子条件批次：以同步到的账户业务数据 revision 为 expectedRevision，同一普通 CRUD 上传事务校验版本、授权并整体接受/拒绝导入批次；所有 API/Web/MCP/后台业务写入也必须推进同一 revision，不能只覆盖 PowerSync writer。这里服务器只校验数据版本和批次原子性，不判空、不重做 plan/apply 或通知生成。现行 `crud-executor.ts` 的逐行自然键/版本冲突不足以宣称已有此保证；片 9/10 必须先补齐或继续关闭 O6。禁止半批已接受、半批因冲突覆盖的恢复方式，失败保留来源和本地隔离副本，撤销尚未接受的导入意图，经 Owner 恢复，不直接改数据库。

此 revision fence 是必要的同步一致性边界；若不能覆盖全部写入者，不能以“刚同步过”替代，更不能放行全账户空目标导入。未知/冲突应阻塞，绝不退回旧业务核验 HTTP 作为隐藏依赖。

### 5.3 恢复、能力缺口与清理

新版本 journal 分开记录本地 committed、同步批次 accepted、回流 checkpoint 覆盖批次、manifest verified。requestId + sourceDigest 幂等；同 id 不同内容拒绝。新恢复不依赖远端 profile-import GET，上传暂时失败保留 journal/来源，不重复复制。删除来源必须重新核对 sourceLastActiveAt、源 digest/inventory、密码授权及目标 Owner readback，并确认全批同步接受和回流一致；保留现有 cleanup tombstone 可恢复规则，不再把旧 `serverVerified` 布尔值套到本地提交上。

旧 journal 不能误解释：未提交旧计划作废后走新 proof；已拿到可信 committed receipt 的旧操作可沿原数据 readback 恢复，缺完整回执则阻塞并保留源，不能猜远端是否提交。正式迁移 journal codec，不加永久双路径兼容服务。

现有 Desktop capability 只有 AI conversation shell 等，不等价于云端完整 archive 能力。server-only/不可迁移内容按 inventory 明示 blockers；在 Owner 本地能力与同步协议补齐前不允许“完整成功”或删除源。导入不启动第二个 PowerSync/runtime，不在复制中启动提醒；同步确认/核验完毕后才由现有 Owner 恢复事件重建本机计划，导入历史不得触发补弹风暴。

## 6. 云端退出次序、门控与回滚

选择**分项停生成，不做一次性总停引擎**。Routine 片 6 保持原范围和独立回滚点，不因本设计等待 Task/Goal/O3/O6；本设计不改其切片已合并的事实。O3 请求与 scope 基础可先部署，默认关闭；Task/Goal 接管分别就绪后各自最后退役云端生产入口。全部共用一份版本化账户控制配置和原子 cutover 协议，但能力位/水位按 Routine、Task、Goal、通知、导入分开，不按网络状态回退。

每项提醒切换顺序：同步齐定义/事实/交接状态且已升级执行设备 → 事务写该项 cutover 与云端生成围栏 → 清退旧 invocation/requested/desktop dispatch → Desktop 确认围栏下载并事务建接管标记 → 启用本机。projection、repair、handler、requested consumer、实际副作用前均检查归属；只停注册不能拦住 running 行。云端 Web scope 消费不受“停 Desktop 生成”误伤。

Routine 先切不影响 Task/Goal 旧云 lane；Task 先切也不改变 Goal/Calendar。单项回滚先停止本机、保留消费墓碑和上传事实，完成交接并确认停机，再显式撤回该项协议/恢复云生成；不自动重启 Routine，不因旧客户端启动就恢复旧路。O3 可独立停桌面请求消费，Web 保持；O6 出问题关闭新导入并保留来源/批次证据，不影响已存在账户普通同步。

## 7. 实施切片（12 片）

单片按例程切片的一个 Owner/边界组织，可独立合并；合并不激活。依赖是协议/代码前置，不要求每片等待另一 PR 的合并后 Main CI 才开始独立开发。所有新路径默认关闭，只有隔离测试可开。

| 片  | 范围与依赖                                                                                                             | 独立验收                                                                                                                                                                                          |
| --- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | O3 请求/取消同步契约与权限、scope 身份；扩展例程片 2 的本机 scope，保留原物理表和旧数据；依赖例程片 2                  | schema/CRUD 授权、重复异内容拒绝、迁移保留 Routine 数据；localOnly 行不上传；旧默认路径不变。                                                                                                     |
| 2   | O3 请求下载→本机 requested/Fact/decision/dispatch；Web scope 与 Inbox/action/已读意图隔离；依赖 1                      | 扩展 notification durable-worker/rows-affected 与现有 create use case 测试：重复、乱序、崩溃、过期/撤回、Web 已有 Fact 仍建本机 Desktop；两个 DB 的 dispatch 不互传，权限失败关闭。               |
| 3   | O1 Task 计算/持久化 plan/原子 due→requested，接共享启动/唤醒及同步 watcher；依赖 2、例程片 3/4 的驱动和 authority seam | 扩展 task schedule-projection/fire handler 及 composer 测试：At/Window/全天/Days DST、离线到点、休眠最近一次、修改时间/完成撤销、重放单 key；现行默认路径不变。                                   |
| 4   | O2 Goal 计算/持久化/恢复，同样接 durable seam；依赖 2、例程片 3/4，可与 3 独立实现                                     | 扩展 goal projection/fire 测试：时间框/剩余天/百分比、终态、时区、重启、时钟回拨、重排新 key、非提醒机不弹。                                                                                      |
| 5   | O3 Desktop 云结果消费退役、请求水位切换及 legacy 历史映射；O3 停旧生成最后一片，依赖 1/2                               | 扩展 sync/notification 集成：旧 pending/running 行不可 claim，新请求不丢，Web InApp 继续；rollback 不重弹，旧版未退出阻断激活。仅测试账户切换。                                                   |
| 6   | O1 云端 projection/repair/fire/requested 围栏、旧队列退役与本机接管；O1 停生成最后一片，依赖 3/5                       | 扩展 projection-repair、scheduler-to-fact 与 CRUD 集成：并发切换/重启无双生成、旧 key 历史不补弹、Goal/Routine/Calendar 不受影响。仅隔离切换。                                                    |
| 7   | O2 云端生成围栏、旧队列退役/接管；O2 停生成最后一片，依赖 4/5，可在 6 前独立完成                                       | Goal 切换集成覆盖旧 running、完成同步竞争、消费游标换机；Task/Routine/Web InApp 无回归。仅隔离切换。                                                                                              |
| 8   | O6 Owner presence 覆盖与完整 checkpoint proof；独立于提醒片                                                            | 扩展 first-download/health 与 owner presence 测试：hasSynced 旧值不能放行；覆盖 AI/Mastra、Repository knowledgeRemoteBinding/knowledgeWriteRequest；回填缺失为 unknown，未完成同步阻塞。          |
| 9   | O6 账户业务 revision，逐一接入 API/Web/MCP/后台与同步写入者；依赖 8 的 owner 覆盖清单                                  | 现有各 writer 事务测试证明每次有效写入原子推进 revision，失败回滚不推进；历史回填期间 proof 不可用，漏一个 writer 都阻断下一片启用。                                                              |
| 10  | O6 普通同步原子条件批次、接受回执与回流水位；依赖 9                                                                    | 扩展 CRUD 集成：expectedRevision 冲突整体拒绝、重试同批幂等、同批异内容拒绝、断点与 API/MCP 并发不半批接受；权限/自然键校验保持。                                                                 |
| 11  | O6 本地 plan/apply/readback/journal 与邀请，移除桌面对 preflight/commit/status/summary 的业务调用；依赖 8–10           | 扩展 profile-import/portability/lifecycle 测试：未同步阻塞、预检后变化、上传冲突/中断/崩溃恢复、源已改/密码错误不删除、旧 journal 和不支持 capability 阻塞；整个批次同步确认前不清理源。          |
| 12  | 隔离 Desktop 端到端验证与统一激活门；依赖 1–11 及 Routine 片 3–6，衔接其片 7                                           | 临时 profiles/测试 DB 验证断网创建编辑→到点→真实 CUSTOM_PRESENTED→完成撤销→重启/唤醒→正常交接；O3 两端 scope、O6 同步等待/冲突/恢复/清理；留下证据后停止，真实账户/生产开关保持关闭，等用户裁定。 |

代码片提交前 `pnpm check:changed`，最近相关 Vitest 最多两 worker，集成一 worker；重检查用 `flock -n "$XDG_RUNTIME_DIR/memoflow-heavy.lock"`，锁忙延期、Nx parallel≤2，一次一个重检查。同步/迁移边界跑对应集成，最后片跑隔离 Desktop 真实呈现；不跑暂停手机端或默认全仓套件。本文只做格式、docs-check、governance-check。

## 8. 风险、验证与开放问题

| 风险                                                                      | 验证/阻断条件                                                                                                            |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| 把例程驱动复用做成第二个 Scheduler，或借用 Routine 循环语义改坏一次性提醒 | Owner 计算与公共驱动分别测试；同一个 clock/生命周期入口，现有 Task/Goal 时间向量对照。                                   |
| 提醒 key 被普通版本变化重置，或只改域仍建议 Push                          | 重命名/完成/重排矩阵；必须检查 Desktop dispatch 和 CUSTOM_PRESENTED，不能只看 invocation succeeded。                     |
| Web 与桌面抢同 Fact、旧云 dispatch 回放、请求被清理丢失                   | 两个隔离 DB + API 模拟水位重放和 running 切换；按 logical requestId 对账，Web InApp、桌面 Fact、设备 dispatch 各自唯一。 |
| O6 片面判空/并发覆盖/假 verified 导致删源                                 | 九 Owner 全覆盖，非同步数据的 presence 回填完整；原子批次并发拒绝及多崩溃点测试，任何 unknown 都阻塞。                   |
| 旧离线设备、跨端完成传播延迟、离线强制换机双弹                            | 沿 Routine 已知网络分区限制；旧执行设备升级/停止和正常交接证明为发布前提，不伪造云 lease 解决。                          |
| 本机存储或权限失效后仍继续呈现                                            | profile/identity/generation、闭户/删除墓碑及呈现前资格重读失败关闭，保留可诊断恢复状态。                                 |

需要用户在激活前裁定的产品问题（不阻塞关闭开关的前序实现）：

1. **桌面不在线时 Web Task/Goal 提醒是否可延迟？** 本设计默认可延迟：云端停止这两项排程，Web 在收到桌面请求后展示。若要求 Web 独立准点，须明确另设 Web 排程及独立 scope，不能恢复桌面依赖或共写 Fact。
2. **恢复时的提醒补发规则是否接受？** 默认首次切换不追历史，后续启动每 Task occurrence/Goal 只补最近一次仍有效提醒；不按每个遗漏 trigger 连续弹窗。
3. **Routine 的设备取舍是否统一扩展？** 默认同一指定机承担 Task/Goal/Desktop 通道，禁止未确认强制换机；非指定机仍可看本机收件箱。若需要多桌面独立弹或遗失旧机强制接管，需要用户接受离线重复窗口并另定语义。

技术上的判空覆盖、事务/版本围栏和未同步阻塞不是可由“先放行”替代的产品选项。若这些前置未达到，保持 O6 关闭。最终验收门通过也只形成可审阅证据，不授权真实账户启用或生产发布。
