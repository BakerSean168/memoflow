---
tags:
  - product
  - feature-map
description: MemoFlow 当前核心功能与 vNext 产品边界地图
created: 2026-06-02T00:00:00
updated: 2026-12-22T00:00:00+00:00
---

# 功能地图

本页只描述当前生产代码的产品边界；历史方案、已退休能力与迁移理由放在 ADR / analysis 文档中。

| 模块                        | 当前核心能力                                                                                                                      | 当前状态                    | 主要入口                                                                                                       | 关键边界                                                                                                                        |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | --------------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Goal                        | Direction + KR Measurement V3、Record、Review、Shared Label、AI Goal draft                                                        | Core vNext 已落地           | `packages/goal`、`packages/goal-ui/src`、`packages/app-react`                                                  | 无 GoalFolder/category/string tags/Focus/Comparison；`archivedAt` 与业务状态分离                                                |
| Task                        | Plan + Occurrence、Today/Upcoming/Plans、Missed/Skipped、recurrence、Shared Label、Goal Link/optional contribution                | Core vNext 已落地           | `packages/task`、`packages/app-vue/src/modules/task`、`packages/app-react`                                     | 无 TaskFolder/Dependency/DAG/CriticalPath；Overdue 为派生事实；无 raw Scheduler mutation                                        |
| Routine                     | RoutineDefinition、ProfileMembership、WallClock/ActiveUsage/Protocol、Temporary Override、Occurrence/Interaction、Method Library  | Core vNext 单轨             | `packages/routine`（历史包名）、`/routines` Configuration Center、`RoutineClientPort`                          | Legacy Reminder CRUD/transport/storage 已退休；Scheduler 只负责 durable wake-up，Notification action 回到 Routine owner command |
| Planner / Calendar          | CalendarEntry、Day/Week/Month Planner、冲突检测、drag/resize owner commands                                                       | Core vNext 已落地           | `packages/schedule`、`packages/app-vue/src/modules/schedule`                                                   | `@memoflow/schedule` 是产品 Planner；不拥有 worker job                                                                          |
| Scheduler / Temporal Engine | ScheduledIntent reconcile、ScheduledInvocation/InvocationAttempt、lease、queue、retry/backoff、handler registry、只读 diagnostics | Core vNext 单轨             | `packages/scheduler`                                                                                           | Legacy ScheduleTask/config/source-module 已退休；产品 UI/AI 不直接写 invocation persistence                                     |
| Notification                | NotificationRequested、Fact/Inbox、Workflow、DeliveryDecision/Outbox/Receipt、typed Interaction、QuietHours、SystemDeliveryGuard  | Core vNext 单轨             | `packages/notification`、`packages/notification-ui/src`、`packages/app-react`                                  | Product InboxPort 与 OperationsPort 分离；EntityRef 开放；业务 producer 不直接 dispatch channel                                 |
| Home                        | Task/Routine/Goal 等 owner read projections 的 composition surface                                                                | Dashboard 已退休，Home 单轨 | `packages/app-vue/src/layouts/shell/TodayOverviewPanel.vue`、owner read ports                                  | Home 不拥有持久化事实、不创建 Dashboard/Home aggregate；组件只消费 owner reads                                                  |
| AI                          | Desktop 原版 T3 Code 对话、供应商与工具设置                                                                                       | Desktop 接入，Web 关闭      | vendor/t3code、apps/desktop/src/main/runtime/compose-ai.ts、tools/runtime/t3                                   | T3 提供 Agent 和 MCP，MemoFlow 业务工具由当前 Profile 授权执行，旧会话不迁移                                                    |
| Repository                  | Vault/GitHub knowledge、Git sync、搜索/反链、Knowledge AI ports                                                                   | 主线已落地                  | `packages/repository`、`packages/repository-ui/src`、Repository workspace                                      | Repository 是知识事实 owner；AI 通过 read/mutation port 访问                                                                    |
| Account / Auth / Profile    | Better Auth 账密/GitHub、Desktop guest/Profile unlock、cloud adoption/offline recovery                                            | 单轨已落地                  | `packages/cloud-auth`、`apps/desktop/src/main/profile`、`apps/web/src/auth`                                    | 云端身份与本地 Profile 分离；云端失效只暂停同步，本地数据继续可用                                                               |
| Settings                    | 外观/区域、AI Provider、通知、Account、Knowledge、V3 数据可移植性                                                                 | 已落地                      | `packages/setting`、`packages/setting-contracts/src`、`packages/setting-client/src`、`packages/setting-ui/src` | Settings Hub 只组合 owner capabilities；Provider secret 只存在 host-side secure storage                                         |

## 当前 Core vNext closure

Wave 0–5 与 CLEAN-6301~~6304、POC-6401、ROUTINE-5302、AI-6101~~6103、MOBILE-6201/6202、HARD-7101~~7105 已完成。SYS-3001~~3004 的 ownership、five-layer review、exact-head validation 与文档归档闭环已记录；当前没有 active convergence plan。PR #340 仍是 open/unmerged release-review target，不在本页宣称已合并 main。

## Desktop T3 只读概览

- `goal_task_overview` 按目标 ID 返回目标与 KR 进度、明确绑定的任务计划分页和全量计划摘要。计划按 Succeeded 计完成，单次实例用 `task_occurrence_get` 展开。没有绑定时不按名称推断关联。
- `task_period_overview` 按用户时区和周起始日读取今天或本周，范围为左闭右开。只统计返回页中已排期的实例，完成按 Completed，逾期取 Task 的 isOverdue。今天之前仍开放的实例另列。日程为与范围相交的定时事件。每部分默认 20 条，最多 50 条，truncated 表示还有数据。
- `task_plan_instances` 以任务计划或单个实例 ID 返回计划本身（含 Recurring / OneTime 计划类型）与其已存储的单次实例，窗口为调用者本地日起 30 天；不按名称推断、不合成未来实例。权限沿用 `task.read`（`task_plan_get` / `task_occurrence_list` 主域），拒绝时调用失败。
- 两项均沿用当前 Profile 的业务授权。主域拒绝时调用失败，附加域拒绝或不可用时分别返回 denied 或 unavailable，不能解释为数量为零。

## Desktop T3 关联笔记

- `relation_neighbors` 以 Goal、Task、Knowledge 笔记或 Schedule 为起点读取 `relations:read` 下的跨域关系，支持关系类型、目标类型与方向过滤。T3 绑定与 Hosted 相同的 Relation owner 和 Local Vault 文档解析器，只有关系两端都对该身份可见时才返回；指向不可见或跨 owner 节点的边直接省略，不泄露对端存在性，也不按文本搜索猜测关联。
- 从业务对象打开关联笔记沿用 `relation_neighbors` 返回的 `knowledge` 文档 ID 交给 `knowledge_get`：`knowledge_search` / `knowledge_get` 由 T3 业务工具按 `knowledge:read` 注册，读取经 #1808 受控来源校验，换库、版本变化或重复稳定身份以 `CONFLICT` 明确拒绝。没有存储关系时返回显式空页，`knowledge.read` 被拒绝时调用失败，不按名称或文本推断关联。
- `knowledge_vault_locate` 按 `knowledge.vault.read`（`knowledge.read`）返回当前 Profile 绑定 Vault 的绝对根路径与健康状态，供 Agent 用自己的文件工具原生检索 Markdown；未绑定返回空、目录 Missing/Unreadable 如实报告，写入仍只走受控笔记工具（ADR-127）。
- `relation_create` / `relation_delete` 按 `relations:write` 注册：前者在同一身份内以 subject、relationType、object 建立或复用有方向的精确边（重复创建返回既有边），后者按同一精确边物理解除（缺边返回 false），不接受 `relationId` 泛删，也不删除节点。只有关系两端都对该身份可见时才可写，指向不可见、跨 owner 或未采纳的笔记端点一律 `FORBIDDEN`，不按标题、路径猜测或自动采纳稳定身份。Relation owner 缺席时两个写工具与读取一并移除，有 owner 无 Vault 解析器时仍可写 Goal↔Task 精确边。
- 关系主体包含 note、goal、task、habit、wallet、external 与 schedule。Schedule 与 Task/Goal 等对象的关系只读显式写入的 relation 边；没有关系或 Schedule 不可见时返回显式空页，不猜测关联。Routine、Notification 已按各自 owner 接入 T3 授权面（见下节）。

## Desktop T3 Routine 与 Notification 工具

- `routine_get` / `routine_list` / `routine_upcoming` 按 `routines:read` 注册，读取当前 Profile 选中的 live Routine 查询投影（与本地 Routine runtime 同一个 owner），不是第二套读取源。
- `routine_create` / `routine_update` / `routine_pause` / `routine_override` / `routine_delete` 按 `routines:write` 注册并落到 Routine owner mutation。`routine_delete` 落在 `routine.delete_permanent`（高风险），必须逐次人工确认，与日历删除同一形态。
- `notification_get` / `notification_list` / `notification_unread_count` / `notification_preferences_get` 按 `notifications:read` 注册；`notification_mark_read` / `notification_mark_unread` / `notification_preferences_update` 按 `notifications:write` 注册并落到同一个 Notification inbox owner。
- 两组工具只在宿主选中对应 owner port 时发布，端口缺席即移除工具而不放宽授权。有意不开放项保持不开放：通知 action 执行、外部发送和永久删除没有工具入口。

## Desktop T3 任务计划删除

- `task_plan_delete` 按 `tasks:write` 注册，整份删除一个 TaskPlan 及其已生成的单次实例，落在 `task.delete_permanent`（高风险）：即使 full_auto 或记住允许也必须逐次人工确认；缺确认、拒绝、超时、撤销授权、切换 Profile 或错误身份均不执行。调用携带 `planId` 与读取时取得的 `expectedVersion`，owner 在同一事务内复核版本：版本不符返回 `CONFLICT`，已删除或不存在返回 `NOT_FOUND` 且不删除任何实例。成功仅返回 `{ planId, deleted: true }`。
