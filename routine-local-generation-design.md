# 例程提醒本地生成设计

状态：设计提案，尚未实施。基线：`origin/main` / `9220399577a6f80c157498518952a858ad152f22`，2026-12-04。关联：[#1209](https://github.com/BakerSean168/memoflow/issues/1209)、[#1219](https://github.com/BakerSean168/memoflow/issues/1219)。

## 1. 决策与范围

Desktop 主进程中的 Routine runtime 从本地定义和完成事实计算下一次，到点事务性物化本机 occurrence 和通知请求，由现有 Notification worker 弹窗；网络不在这条执行路径上。云端停止所有 Routine 的排程、物化和投递，只同步定义、控制配置及完成/交互记录。Desktop 是定义管理和提醒执行的权威入口。

本方案覆盖 WallClock、所有 Elapsed，以及既有 ActiveUsage；不把仅有问题的两条例程做成特例。不为 Web/暂停中的手机端保留另一个云端生成通道。Task、Goal、Calendar 的云端 Scheduler、租约和 Notification 行为不变。本文是用户指定的根目录设计交付，不新增产品代码，也不代表生产已修复。

技术上选定：每个账户指定一台“提醒桌面”；其他桌面可读记录、提交完成，但不生成和弹出例程提醒。指定桌面离线仍执行，不使用会因断网过期的云端租约。首次绑定和换机是显式配置动作，绝不按谁最后上线自动抢占。第 10 节仅保留产品取舍。

## 2. 文件级现状图

以下路径相对仓库根，均在基线上核读。所谓“云端计算结果”需要细分：桌面已有本地查询器和部分 runtime；对于 durable 例程，账户桌面仍依赖云端推进的 occurrence 事实，并非所有预览都直接请求云端 HTTP。

| 步骤            | 现有文件                                                                                                                                                                                                                                            | 责任与数据流                                                                                                                                                                                                                        |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 领域计算        | `packages/routine/src/server/domain/routine/durable-elapsed.ts`                                                                                                                                                                                     | `computeDurableElapsedNextOccurrence` 根据 activatedAt、完成事实、generation 算 dueAt/runAt；无 now；任意 Open 阻止生成下一项。last-satisfied 用完成时间重置锚点，routine-activation 保持激活边界。                                 |
| 触发器语义      | `packages/routine/src/server/domain/routine/trigger.ts`                                                                                                                                                                                             | WallClock 与 routine-activation/last-satisfied Elapsed 标为 scheduler；profile-activation Elapsed 与 ActiveUsage 标为 local-runtime。scheduler 是现有契约枚举，不能直接改 JSON 而不改 codecs/调用方。                               |
| 生成计划        | `packages/routine/src/server/infrastructure/routine-schedule/routine-schedule-projection-source.ts` 及同目录 `.prisma.ts`、`.powersync.ts`、state-reader                                                                                            | 读取定义、gate、override、历史，形成 Routine intent。WallClock repair 只取最近遗漏的一次；Elapsed Open 可安排 snooze 唤醒。                                                                                                         |
| 投影与修复      | `packages/schedule-orchestration/src/runtime/routine-projection-runtime.ts`、`projection-repair-runtime.ts`                                                                                                                                         | 事件增量投影及启动/周期 repair，经 projector reconcile 为 ScheduledInvocation。#1209 属于这里通向 Scheduler 的终态 key 冲突。                                                                                                       |
| 云端执行/租约   | `apps/api/src/server.ts`、`apps/api/src/runtime/compose-schedule.ts`；`packages/scheduler/src/server/infrastructure/runtime/scheduled-invocation.runtime.ts`、`lease/schedule-lease-coordinator.ts`                                                 | API 注册 Routine 投影及 execution；queue 从数据库恢复、周期 rescan；schedule-host 租约默认 TTL 60 秒、20 秒续约。租约存活不代表投影正确。                                                                                           |
| occurrence 物化 | `packages/routine/src/server/infrastructure/routine-schedule/routine-elapsed-scheduled-handler.ts`、`routine-wall-clock-scheduled-handler.ts`、`routine-occurrence-notification-writer.ts`                                                          | handler 形成 occurrence 事实，writer 将 `notification.requested` 写入共享 outbox，建议 InApp + Desktop，工作流 `routine.intervention`。                                                                                             |
| 通知物化        | `packages/notification/src/server/infrastructure/runtime/notification.runtime.ts`、`notification-dispatch-loop.ts`；`packages/notification/src/server/application/use-cases/commands/create-notification.use-case.ts`                               | 消费 requested，创建 Fact、DeliveryPlan、dispatch。API 的 `server.ts` 只配置 InApp capability，Desktop 被判 Unsupported 而无 dispatch；相同 key 已有 Fact 时早退，不补通道。                                                        |
| 桌面组合        | `apps/desktop/src/main/main.ts`、`runtime/compose-routine.ts`、`runtime/compose-schedule.ts`                                                                                                                                                        | 已有本地 Elapsed/ActiveUsage、activity、intervention runtime；也注册 PowerSync Routine 投影。但账户 profile 的云端 invocation 不由 local executionDomain 接管，断网不会转移其所有权。                                               |
| 桌面恢复        | `packages/routine/src/server/infrastructure/routine-vnext/routine-local-registrations.powersync.ts`、`routine-occurrence-truth-store.powersync.ts`                                                                                                  | 注册既有本地 lane；从 occurrence 恢复状态。ensureOpen 用随机行 ID、业务 key 查重；不是跨设备单一执行者协议。                                                                                                                        |
| 桌面投递/显示   | `apps/desktop/src/main/runtime/compose-notification.ts`；`packages/notification/src/server/infrastructure/adapters/powersync/power-sync-notification-reliable.adapter.ts`；`apps/desktop/src/main/services/custom-notification.manager.ts`          | 桌面有 InApp + Desktop，worker 默认每 2 秒 claim pending/retryable/租约过期 running dispatch，不从同步 Fact 补行。main 的 desktopRenderer 接自定义窗口，`CUSTOM_PRESENTED` 确认呈现。InterventionWindow 消费同一 Routine 业务状态。 |
| 同步            | `packages/powersync-schema/src/index.ts`、`docker/powersync/sync-config.yaml`；`apps/desktop/src/main/database/powersync.ts`、`powersync-crud.ts`；`apps/api/src/modules/powersync/{table-mapping,crud-executor,routine-compound-crud-executor}.ts` | 定义、profile、membership、preferences、override、occurrence、interaction 和通知 Fact/dispatch 目前同步；shared outbox 不同步。occurrence compound CRUD 按幂等键合并；不是离线完成事实的确定性归并。                                |
| 下一次查询      | `packages/routine/src/server/application/services/routine-configuration-query.service.ts`                                                                                                                                                           | Desktop compose 已实例化此 query port。Elapsed 用本地同步历史 Open 或 durable next.runAt；只判 end，不判 start；无可算项返回 local-runtime。                                                                                        |
| 预览            | `packages/routine-ui/src/components/RoutineCapsulePreview.vue`、`composables/routineUpcomingCache.ts`                                                                                                                                               | 经 RoutineService upcoming/query cache 取值，每分钟刷新。所有 interval 项即使过去仍保留；Open 显示待完成，scheduled 过去项仍显示时分，缺逾期语义。                                                                                  |

现状主路径：定义 → Routine projection/repair → 云端 ScheduledInvocation/lease → handler → occurrence + requested → API 通知 Fact/仅 InApp dispatch → PowerSync → 桌面 inbox/预览。桌面 Desktop worker 需要 dispatch，故这条路径在“弹窗”前断开。另有已接通的桌面 profile-activation/ActiveUsage → 本地 requested → Desktop dispatch 路径可复用。

## 3. 目标运行时和存储

### 3.1 归属与计算复用

在 `packages/routine/src/server/runtime/` 增加 Routine 拥有的 durable 本地协调器，经现有 `@memoflow/routine/routine-runtime` 子入口导出，由 Desktop `compose-routine.ts` 每 profile 装配，`main.ts` 管启停。它是例程业务协调器，不是第二套通用 Scheduler，不写云端 ScheduledInvocation；现有本地 Elapsed/ActiveUsage 保留传感与累计职责，全部经同一个持久化入口提交 due 事件。

`durable-elapsed.ts` 只依赖 contracts、time、领域 trigger 类型，可在 Electron main 直接复用。经同包公开 runtime 入口导出计算器/输入类型即可，不新增共享包、不跨包深导入 server 私有路径。WallClock 复用 `computeRoutineNextEligibleOccurrence` 和 `@memoflow/time` recurrence engine，包括显式 IANA 时区和 DST 规则。复用 calculation，移除其对“必须由云端 Scheduler 执行”的宿主假设。

存量 `timingOwner: scheduler` 作为历史编码读取，不据此决定云端权威；用协议版本 local-v2 在边界 codec 映射为 durable 本地 lane，后续新写仍兼容旧 schema，待旧客户端退出后再统一枚举名称。本地 runtime 的激活/profile gate 与现有 durable gate 语义保持一致，ActiveUsage 不把断网时间算活跃。

计算器继续无 now：稳定的业务 occurrence 不随轮询时刻变化。协调器显式接收 clock，比较 runAt 与 now、决定物化；启动、唤醒、时钟/时区变化、定义/事实同步、完成、override 更新均重新评估。单次最早 deadline timer + 最多 30 秒补偿扫描，串行、可取消、单 profile 单实例；重启从本地事实重建，不依靠内存 timer 活着。睡眠恢复不逐次补弹：Elapsed 只保留一个未完成项；WallClock 复用最近遗漏一次规则并持久化 cursor。设备时钟回拨不撤销已完成/已呈现状态，前跳只触发一次恢复计算；无效未来完成时间隔离并记录错误，不静默污染锚点。

### 3.2 数据边界（需要调整，不能宣称同步形态完全不变）

| 数据            | 目标存储/同步                                                                             | 不变量                                                                                                                                                                                            |
| --------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 定义及 gate     | 继续 routine_definitions/profiles/memberships/preferences/temporary_overrides             | 保持现有 PowerSync 管道、账户隔离及版本检查。增加 local-v2 执行协议及账户提醒设备配置；不是把提醒排程上传。                                                                                       |
| 本机 occurrence | 新 localOnly `routine_local_occurrences`                                                  | 复用 RoutineOccurrenceFact 业务字段，去掉云端任务租约字段；加 scheduleRevision、authorityEpoch、origin、notification enqueue 状态。SQLite 主键由 identity/routine/业务 occurrenceKey 确定性派生。 |
| 本机恢复状态    | 新 localOnly `routine_local_runtime_state`                                                | 持久化 cursor、累计状态、接管标记、通知/投影恢复游标。缓存不能覆盖事实。账户/设备分区，退出 profile 必须停止所有 timer 和窗口。                                                                   |
| 完成/交互事实   | 复用并扩展 routine_interactions，append-only 上传                                         | 增加设备、协议、scheduleRevision、authorityEpoch、resolutionKind、dueAt 和 anchor/generation 等最小上下文。完成、跳过、自然满足均表达为不可变事实；允许其他端仅凭记录 key 提交完成。              |
| 本机通知        | Notification 模块 localOnly 的 Fact/decision/dispatch/receipt 表族及本地 requested outbox | 复用现有字段和 worker/policy，不同步该例程 Fact、dispatch、设备回执；其他业务通知仍使用既有同步表。设备状态不能由 PowerSync 回放成另一设备待投递行。                                              |

local-v2 不再上传新 Open occurrence、下一次计划或通知事实；旧 routine_occurrences 只作迁移输入/历史查询，完成记录回流在各端投影成本地终态。其他端默认不展示未同步的当前待办；只有持有可信 occurrence 上下文（交接/动作链接等）的端才能提交对应完成，不能靠猜 key 完成任意例程。既有协议会话记录不在本次提醒生成迁移范围。

本机通知表族由 Notification 的显式 storage scope 适配器选择，仅 routine-local 请求进入该 scope；固定表映射，不靠 SQL 字符串替换。组合根复用同一 durable runtime 实现、偏好策略和呈现 transport；Inbox 查询合并本机例程与其他同步通知，action 路由按 scope 定位 Fact。所需本机表是已有模型的存储适配，不另造通知领域/弹窗旁路。

现有 Prisma `RoutineInteraction` 在 `packages/database/prisma/schema/reminder.prisma` 通过 identity/routine/occurrenceKey 引用云端 occurrence。仅上传本地完成会破坏外键，必须迁移：解除 interaction→occurrence 的数据库外键，保留 account/routine 外键、逻辑 occurrenceKey 和历史数据；由 Routine 完成命令验证定义归属、协议和最小上下文。云端不为满足外键生成 Open occurrence。老 interaction 仍可通过 key 查询旧 occurrence。API generic CRUD 对新协议 interaction 限制为不可变插入，冲突内容拒绝，重复相同内容返回成功；不得允许任意 PATCH 修改完成事实。

### 3.3 事务、恢复与呈现

目标链：本地定义/控制配置 + 完成事实 → Routine calculator → 本地 plan → 到点 SQLite 事务（ensure occurrence + enqueue requested + cursor）→ Notification 物化事务（Fact + plan + dispatch）→ worker → custom notification manager → CUSTOM_PRESENTED。

Routine store 和 requested writer 必须支持同一个本地 write transaction；现有 composer 分开 await ensure/enqueue 的方式不能直接作为新路径的原子性保证。崩溃在任一提交点后，重复处理同 key 或启动修复只补缺失请求，不生成第二个 occurrence。物化失败可重试，业务 Open 不被“投递 succeeded”当成已完成。关闭通知偏好/quiet hours 由既有 Notification policy 决定，预览仍展示业务待办。

呈现前再次检查本机 authority、当前定义/gate、override 和终态；完成/禁用/新版本到达后，撤销 timer、取消未投递 dispatch、关闭可见窗口并停止 intervention 升级。窗口以稳定 presentationKey 注册，重试聚焦已有窗口。呈现回执与持久化之间进程崩溃无法承诺物理弹窗严格 exactly-once：采用现有 durable ack/retry，极窄窗口可能重现同一待完成提醒；绝不把“已送达”冒充“已完成”。此限制不等于云端和本地双生成。

Snooze 不创建第二个业务 occurrence；notificationKey 为业务 key + snooze 生效时间，取消旧 delivery，届时再按同一 occurrence 校验。关闭窗口不算完成。

### 3.4 「接下来」的唯一来源

Desktop query port 读取本机协调器的持久化 occurrence + 同一 calculator 算出的 next plan，走原 IPC/RoutineService 与缓存失效；Vue 不实现时间算法，不读云端 next_occurrence_at/runAt 作为权威。Open 显示“待完成”，未物化但 runAt≤now 显示“已到期，待提醒”并催促协调器恢复；未来 scheduled 才进“接下来”。运行时未就绪/非提醒设备显示明确状态及指定设备，不能显示虚假的本机倒计时。

Elapsed 已到期项允许低于 range.start，但以独立 due/awaiting 状态返回；仅未来列表应用 start/end，下界不能简单补上以隐藏卡死。WallClock 未来项按范围查询。缓存以 identity + authorityEpoch + scheduleRevision 隔离，定义、事实、到点及唤醒驱动 invalidation，分钟刷新仅兜底。Web 只展示同步定义/完成历史和“提醒由桌面执行”，不呈现旧云端排程为实时下一次。

## 4. 云端退出与设备防重复

### 4.1 云端剩余职责

保留定义/控制配置同步、不可变完成事实上传/归并、历史查询和账户权限校验。新增单一账户提醒设备配置（deviceId、authorityEpoch、protocolVersion、版本 CAS），属于例程控制定义，不是在线调度/设备心跳服务。local profile 在本机直接绑定，账户 profile 首次绑定须在线持久化；已有绑定的执行完全离线。首次没有定义缓存/没有授权的全新安装，不能凭空离线恢复账户数据。

API 在 Routine projection、repair lane、执行 handler、requested 物化四个入口禁止 local-v2 Routine 生成；最终全量停用 Routine lane。只停 repair 不够，已有 invocation 和 outbox 仍能运行。迁移期按账户协议门控并逐批切换，最后移除 Routine 云端注册；不删除通用 Scheduler，也不加虚假 Desktop transport。Web/手机不接替弹窗，不因桌面离线自动回退到云端。

### 4.2 四层幂等与多端

1. **业务身份**：local-v2 key 包含 identity/routine、scheduleRevision、anchorRevision/generation（WallClock 用时区解析后的 UTC occurrence instant），与设备/轮询时刻无关。scheduleRevision 为影响排程字段及 activatedAt 的规范化指纹，重命名不重排；definition.version 另保留作并发版本。换设备 authorityEpoch 不改变同一业务 key，避免换机重弹同一项。
2. **请求/投递身份**：requested key = 业务 key + presentation revision（首次/每次 snooze）；本机 dispatch 另按 channel 唯一。完成事实 commandId 去重；同步不携带 dispatch，因此另一机没有可 claim 的提醒行。
3. **执行资格**：只有配置中的提醒设备生成/弹出；进程锁防同机多实例，设备 ID 不随应用重启改变且不得随账户数据库克隆。第二台桌面无绑定授权即使离线也不启动。在线 completion 到达提醒设备时立即撤销相同 key 的窗口/dispatch；Desktop+手机同时在线只有 Desktop 弹，手机可以消费记录/提交完成。
4. **终态胜出**：事实 fold 后终态不被旧 Open 或迟到投递恢复。重复同一完成命令幂等；同 key 多个有效终态取 Satisfied 优先于 Skipped/Expired，Satisfied 内取最早有效 actedAt、以 factId 破同值，锚点取该确定性结果，所有端/服务端使用同一 reducer。保留所有原始事实供历史查询。跨 revision 的旧事实记历史，不重新激活旧计划；正常定义变更以新 activatedAt 建调度边界。

durable 计算器内部原有 elapsed key 前缀和 generation 解析必须保持一致：在同包计算边界新增可选 scheduleRevision 命名空间参数（默认值保留旧调用行为），统一构造 prefix 并筛选当前排程版本的历史；不在返回后只拼一个前缀，否则下次无法找到上一代。local-v2 输入只含当前版本的有效 Open 与归并后的终态，旧版 Open 因版本失效本地标记 Expired；scheduleRevision 纳入规范化后的 interval、anchor、WallClock 时区/规则、激活边界，不包含展示字段。片 1 同时扩展现有 `durable-elapsed.spec.ts` 覆盖版本隔离和多轮 generation。

两个桌面同时在线不会竞抢：静态指定设备，其余只读/完成。换机通常需要旧机在线停止、落本地 revoked 标记并上传待完成事实，服务端 CAS 增加 epoch 后新机激活；新机先同步完成历史和旧机交接的最小 Open 上下文（属于控制交接，不传通知行），接续同 key。新机不能缺历史便直接补弹。

网络分区时不能同时保证“离线持续提醒”“随时强制换机”“全球绝无双弹”。默认禁止旧机未确认的自动/强制接管；旧机断网仍按既有授权工作。这是本方案的确定技术边界。若将来允许遗失设备强制接管，须明确接受旧机重连前潜在双弹，不能靠云端租约/同步 fencing 声称消除了它。另一端离线完成也只能在重连传播后让提醒机闭嘴，已经发生的弹窗无法撤回。

## 5. 离线、合并与定义冲突

- **断网**：读取已提交本地定义、override、完成事实和本机状态；到点计算、物化、弹窗、完成、下一轮均在本机事务完成。上传失败不回滚本地完成、不阻塞下一轮。完成记录持续排队；重启恢复不依赖 API 或云端 lease。
- **重连顺序**：先消费定义/authority 快照及完成事实，确定性 fold，撤销失效 timer/窗口，再恢复投递；同步回调和到点事务同一串行队列，并在提交/呈现前复核 revision。重放已知 factId 不再 invalidation/弹窗。服务端回流终态不可把本机恢复为 Open。
- **定义冲突**：保留现有版本检查但完善失败路径：Desktop 编辑携带 baseVersion，服务端 CAS，冲突不做静默 last-write-wins。若离线编辑落后于另一已提交编辑，上传拒绝后保留本地编辑草稿，运行定义采用服务端已接受版本并提示冲突；用明确的 Routine 命令重新提交。不可让一个冲突阻塞整个 PowerSync 上传队列，冲突转本地待处理记录后继续上传完成事实。
- **离线时另一端改定义**：远端禁用/时区/间隔变更在未收到前不可能影响离线机；它按最后已知版本继续，这是离线工作的必然语义。收到后旧 Open 标记为本机 Expired（不冒充用户完成），原子撤销旧计划/未投递通知，新 scheduleRevision 从变更 activatedAt 起计算；旧版期间真实完成保留历史，不当成新版完成。名称/说明修改不丢 Open；临时 override 单独更新，不重置业务 key。当前已显示但失效的提醒关闭，不自动补发两份。
- **权限与删除**：完成上传验证 identity/routine，客户端时间超出允许范围的事实隔离后提示，不拿服务器接收时间替代真实离线发生时间。删例程/退出账户取消本机运行，未上传历史通过受控保留/墓碑处理，不因外键级联静默吞掉队列；迁移必须包含删除与重放用例。

## 6. 存量接管，不依赖云端修数据

发布顺序是服务端先支持 local-v2 完成协议与生成门控，再发布 Desktop。每账户切换有 durable cutover 标记，绑定提醒设备并确认协议后才写入 local-v2；服务端事务写标记且使 Routine invocation 不再可执行，handler 与 requested consumer 在事务内复核标记，隔离正在跑的旧请求。先断开生产者再启动本机，不能只靠双方碰巧相同 key 去重。

Desktop 首次接管在本地事务写迁移标记并构建本机视图：

- 导入已同步的真实 Satisfied/Skipped/自然满足记录作为历史锚点；绝不把 scheduler 的 succeeded 当作业务完成。旧云端 Open 不直接喂给“任意 Open 则 null”的 durable calculator。
- 旧 Open 中已到期、仍适用于当前定义的一项，归并为一个本机待完成项，保存 legacy key→local-v2 key 映射及终态检查；其余历史 Open 只读归档。没有适用 Open，则从定义 activatedAt 与完成历史计算；Elapsed 若已逾期立即物化一个待完成提醒，不补几十轮。WallClock 只接管最近遗漏一次。保留原始 dueAt 供 UI 显示逾期，不伪造激活或完成时间。
- 未到期的云端 occurrence/invocation/notification 均不作为本机权威未来计划；新 calculator 重算。新的 Desktop 在 worker/Inbox/attention 边界屏蔽 legacy Routine 未终结投递并撤销可见旧窗口，再写本地请求；历史通知可查但不能重新弹。
- 服务端分批取消该账户 legacy Routine invocation、pending/retryable dispatch、未消费 requested；不删除审计和完成历史。取消动作与 worker claim 之间须用 cutover 检查围栏，running 项在实际副作用前复核；非 Routine 行完全不受影响。

两条卡死例程 `23dfbd80-761f-487a-9663-bcaf6105cf56`、`91eddc89-c9ca-409f-a2b8-4c548071704c` 与所有存量走同一接管规则：本地无需 reconcile 旧 schedulingKey、无需生产数据修复即可从定义/完成历史建立新 key。验收用隔离数据库复刻其卡死状态，不访问真实凭据或改生产记录。

切换前已有缓存的客户端可离线继续旧行为；首次切换需一次在线完成门控和绑定，此后离线完整工作。旧客户端不能安全承担新协议：账户切换前要求所有可执行桌面升级/退出，切换后云端拒绝旧 Routine 生成与修改协议关键配置；旧版未升级设备收到的历史 dispatch 仍可能执行，不能宣称服务端取消可以瞬间触达离线旧版。发布阻断条件是旧执行设备已升级或被确认停止。

回滚不自动重启云端 Routine。先停本机、同步事实/完成交接，才可显式撤回协议；直接降级旧 Desktop 会重新暴露旧通知路径。分片开关默认关闭新执行，在验证通过前不批量切账户。

## 7. 两个 Issue 如何收尾

- **#1209**：#1210 的通用 reconcile 修复保留，仍服务 Task/Goal 等 Scheduler 使用者；部署及非 Routine 影响验证不能被本地化替代。两条例程不再需要修旧 key 才能恢复，原“生产例程排程数据修复”改为有围栏的旧运行队列退役和本地接管验收。确认发布/接管、两条隔离复现恢复、无其他 Scheduler 回归后再关；本设计提交本身不关 Issue。
- **#1219**：原“云端形成可消费 Desktop 投递意图/补建缺失 Desktop 行”方案废止。以本地 due→本地 requested→本地 Desktop dispatch→真实 CUSTOM_PRESENTED、偏好关闭、离线重启、完成撤销及无 legacy 双弹作为新验收。与实施切片关联后记录方向变更；全部验收后关闭。其他业务若存在云端跨设备投递需求单独立项，不能顺带扩大本次设计。

## 8. 实施切片（7 片）

各片独立可合并，前序未上线时新路径保持关闭；合并不等于激活。实施要求、决定、验收及交接记 GitHub Issue/PR，不把本文扩成进度日志。以下测试优先扩展已有文件，非必要不新增测试文件，尤其不新增 e2e/UI 测试。

| 片  | 内容/边界                                                                                                                | 独立验收                                                                                                                                                                                                                      |
| --- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | 固化可复用计算与本地 plan 入口；导出同包 calculator，建立 scheduleRevision、到期/待完成语义，不启用新执行                | 扩展 `routine-schedule-projection-source.spec.ts` 与现有 configuration query 测试：相同输入 key 稳定、Elapsed Open 阻塞、过期不被当未来、WallClock 时区/DST/最近遗漏；现有宿主行为保持。                                      |
| 2   | 本机 occurrence/runtime 状态和 Notification local storage scope；同步完成协议、去外键、不可变 reducer/上传验证，开关关闭 | 扩展 `routine-occurrence-truth-store.powersync.spec.ts`、`routine-compound-crud-executor.spec.ts`、既有 notification durable-worker 测试：事务回滚、重复/乱序事实收敛、localOnly 不上传，其他通知仍同步；数据库迁移保留历史。 |
| 3   | Desktop 接管 durable Elapsed/WallClock，连接原子 due→requested 与启动/唤醒恢复；仍默认关闭                               | 扩展 `compose-routine.runtime.spec.ts`、已有 handler/runtime 测试：断网多轮完成、重启、崩溃提交点、snooze、禁用、时钟变化，单业务项/单 dispatch；ActiveUsage 原场景不退化。                                                   |
| 4   | 指定提醒设备、epoch CAS、正常换机交接；重连合并、完成撤销、profile 生命周期                                              | 扩展既有 composer、PowerSync CRUD、notification worker、profile lifecycle 测试：两个隔离 DB 模拟两台桌面，仅指定机出 dispatch，另一端完成后撤销，离线指定机继续，未授权机不生成；断网换机被阻止。                             |
| 5   | Upcoming 改读本地 plan、逾期状态/缓存失效，Web 明确桌面执行                                                              | 扩展既有 query/cache 测试；视觉变化提供隔离数据的前后截图（过去 scheduled、Open、未来、非提醒设备、未就绪），不加 UI/e2e 文件；预览与实际触发 key/runAt 一致。                                                                |
| 6   | 服务端 Routine 生成围栏、旧 invocation/requested/dispatch 退役、账户 cutover 与 Desktop 幂等迁移                         | 扩展已有 projection-repair、handler、scheduler-to-fact 集成测试；复刻两条终态 key 卡死、Open/未来遗留、切换中 running、迁移重启，验证无旧新双弹且 Task/Goal lane 不变。新路径只在测试账户启用。                               |
| 7   | 隔离 Desktop 真实呈现验证与分批发布/Issue 收尾                                                                           | 复用现有 packaged-runtime 验证入口和 custom-notification.manager 测试；在临时 profile 验证离线 due→CUSTOM_PRESENTED→完成→下一轮、重连关闭旧窗口、偏好关闭。留发布门控/回滚证据于 Issue/PR，再扩大账户范围。                   |

每个代码片提交前 `pnpm check:changed`，只跑最近相关 Vitest（最多两 worker，集成一 worker）。重检查使用共享 `flock -n "$XDG_RUNTIME_DIR/memoflow-heavy.lock"`，Nx parallel≤2，一次一个重检查；锁忙即延期。跨同步/数据库边界的片 2/4/6 做相应集成验证，跨真实桌面呈现的片 7 做隔离 Desktop 验证；CI 承担广泛套件，不跑手机测试。本设计只运行文档/治理和格式检查。

## 9. 完成判据与风险边界

必须同时满足：云端 Routine 无新生成；指定桌面离线可算、存、弹、完成并重排；两条例程无需生产修 key 恢复；一机重启/同步重放不产生第二业务项；第二设备不弹；远端完成到达后撤销；预览明确到期/待完成/未来；非 Routine 调度通知无回归。仅“定时器跑了”或“dispatch 有行”均不算完成。

核心风险是完成事实模型/外键调整、本机通知 scope 对 Inbox/action 的贯通、旧客户端退出，以及显式换机时的网络分区边界。不能用更复杂的分布式租约掩盖产品语义；默认方案选择已授权桌面的离线可用性与禁止未确认接管。

## 10. 真正待用户裁定的产品问题

以下不阻塞前几片开发；未经裁定按列出的默认值实施，激活前确认产品选择，不把技术选型再交回用户。

1. **桌面退出/关机时是否需要其他端补弹？** 默认不补弹；下次启动按“Elapsed 一个待办、WallClock 最近遗漏一次”恢复。若要求手机/Web 兜底，需另设产品能力与跨端投递设计，不恢复本次作废的云端 Routine 生成方案。
2. **遗失/离线旧机是否允许强制接管？** 默认仅正常交接，阻止强制接管。若要求紧急换机，用户需接受旧机离线持续提醒直到重连/手动停机的重复窗口。
3. **多个桌面是否希望各自提醒？** 默认每账户一台提醒设备；若产品选择每台独立提醒，就将它明确视为设备独立实例与活动上下文，完成跨设备影响规则需相应调整，不能仍称全账户单提醒。
