---
tags:
  - product
  - module
  - task
description: Task 模块当前事实与 canonical TaskPlan/TaskOccurrence/TaskWorkspace 模型
created: 2026-06-02T00:00:00
updated: 2026-09-29T11:38:00+08:00
---

# Task 模块说明

## 1. 功能定位

Task 负责 **Action + Execution**。

当前实现的 canonical truth 是 `TaskPlan` / `TaskOccurrence` / `TaskWorkspace`。ADR-071～075 已实现，domain/public language、persistence 与 workspace composition 均以该模型为准。

## 2. 当前已实现能力

- Plan/Occurrence 分层；
- Pending/InProgress/Completed/Missed/Skipped occurrence facts；
- Overdue 派生，不自动将未操作判 Missed；
- Plan lifecycle `Active/Paused/Closed` 与 outcome `Open/Succeeded/Failed/Abandoned` 分离；
- 当前仍持久化 `TaskPlanCompletionPolicy`；
- Daily/Weekly/Monthly/Yearly recurrence；
- Shared Label；
- Goal-only / Goal+KR link + optional KR-scoped fixed EachCompletion/PlanCompletion contribution；
- durable Task→Goal outbox + Goal-owned source correlation；
- Planner projection 与 Scheduler single authority；
- 当前 UI 仍是 Today / Upcoming / Plans；
- Prisma / PowerSync 双端 persistence。

Task 写入边界保留已结构化公共错误的 `code/details/context/failure`，由 HTTP/IPC
适配器投影相同业务语义。未知异常返回稳定的 `INTERNAL_ERROR` 和操作级提示；
内部 `cause/stack` 仅供诊断，不进入传输响应。乐观并发冲突显式映射为 `CONFLICT`。
已有 Task 领域错误码通过应用层 failure registry 分类为不存在、状态冲突、输入校验或内部失败，
HTTP 分别使用 404、409、422、500；IPC 携带相同 failure 分类，保留具体领域码。

Task 创建/更新的 Goal measurement 读取在写事务前完成：Goal 是身份隔离的预检权威，
不承诺与 Task 共用数据库快照。更新在预检前读取本域版本，事务内重新按身份读取 Task，
并校验该版本及调用方 expectedVersion；关联或本域状态并发变化返回 CONFLICT，调用方重试时重新预检。
事务仍原子保存计划、实例、标签和 outbox。Goal 后续变化由 Goal 自身命令与贡献消费边界校验。
创建的确定性 ID replay 不依赖当前 Goal 配置；事务内再次检查 replay 以处理并发创建。
Task 完整工作单元必须提供 plan 和 occurrence 仓库；只改 checklist 的命令使用窄 occurrence 接口，
实例完成、撤销、跳过和删除仍通过完整工作单元原子重算计划 outcome。

## 2.1 2026-09-29 Product vNext target

当前实现之上的收敛目标：

```text
Task Home        Today | Plans
Future browsing  Schedule / Calendar
Quick Task       title -> today/all-day -> create
Occurrence       inline actions + compact Inspect Dialog/Sheet
Plan end         Abandon, not Archive
```

Outcome：

```text
Overdue -> unresolved
Completed / Missed / Skipped -> user facts
finite scope resolved + Missed -> Failed
finite scope resolved + no Missed -> Succeeded
infinite recurring -> Open until Abandoned
```

不向用户暴露 completion-policy 配置。现有 `completionPolicy` 先作为 compatibility contract round-trip，再做 versioned retirement。

Task→KR product rule 收敛为：

```text
仅关联
自动记录固定值
完成时记录
```

其中“完成时记录”由用户在 Complete 时输入 measurement，可适配 Sum/Average/Max/Min/Last；Goal 继续拥有 GoalRecord aggregation/currentValue 真值。

已退休且不得恢复：TaskFolder、parent/subtask hierarchy、TaskDependency、DAG、CriticalPath、dynamic priority、Task string tags、自定义 Task color、Expired 持久状态。

## 3. Current canonical design

详见：

- [Task vNext Plan / Occurrence / Workspace](../task-vnext-plan-occurrence-workspace.md)
- [Task vNext archived plan](https://github.com/BakerSean168/memoflow/blob/7a45112e1840950ead1ba98b748fc70fa1b38344/docs/plan/archive/2026-09-08-task-vnext-model-convergence.md)
- ADR-071～075

核心目标：

```text
TaskPlan       = Action Definition + Scheduling Intent + Plan Lifecycle
TaskOccurrence = Execution + Reality Fact
TaskWorkspace  = Plan + Occurrences + Context
```

### 3.1 Plan

- `title + description + importance`；
- OneTime/Recurring schedule discriminated union；
- reminder policy；
- checklist definition；
- optional Goal-level/KR link；
- lifecycle/outcome；
- `completionPolicy` 当前存在于 contract/persistence，但 target product 不再暴露配置；
- Shared Labels / Notes 保持外部 relation/projection。

### 3.2 Occurrence

- schedule snapshot；
- Pending/InProgress/Completed/Missed/Skipped；
- explicit Result union；
- per-occurrence checklist state；
- actual execution timing；
- dueAt/isOverdue derived。

## 4. Retired legacy surfaces

旧 `TaskTemplate` OneTime 字段（`startDate`、`dueDate`、`completedAt`、`estimatedMinutes`、`actualMinutes`、`note`）与 first-trigger-only reminder persistence 已由 TASK-7309 及更早的 parity work 移除，均已退出 Prisma/PowerSync 与 domain/public truth。历史计划、迁移记录与 anti-resurrection tests 中仍可能保留旧名称作为历史证据；canonical reminder policy 现在保持完整 multi-trigger round-trip。

## 5. Goal / Note Context

Task Goal link 当前 canonical 语义已经允许：

```text
Task -> Goal
Task -> Goal + KR
Task -> Goal + KR + fixed Contribution（当前）
Task -> Goal + KR + completion-time measurement（target）
```

`keyResultId` 对普通 Goal context 是可空的；任何 GoalRecord 写入都必须绑定 KR，goal-only / link-only completion 不会生成 Goal progress outbox。当前 fixed Contribution 走 `EachCompletion / PlanCompletion`；target 增加 completion-time measurement intent，并继续通过 durable Task→Goal outbox 交给 Goal owner。公开 Task list 可按 Goal 或 Goal+KR 查询，其中 KR filter 必须同时携带 owning Goal。

Task 同时拥有 `TaskGoalContextReadPort`，通过 `listTasksByGoal`、`listTasksByKeyResult`、`getTaskGoalContextSummary` 提供 identity-scoped、soft-delete-aware 的 bounded read projection；Goal/Goal Workspace 不直接读取 Task 表或 Task repository。

Related Notes 通过 shared Relation 查询，不存 `noteIds[]`。

## 6. 相关资产

- [ADR-053](../../decisions/ADR-053-goal-task-personal-product-boundary.md)
- [ADR-056](../../decisions/ADR-056-task-plan-goal-link-contribution-settlement.md)
- [ADR-057](../../decisions/ADR-057-task-occurrence-outcome-and-plan-lifecycle.md)
- [ADR-071](../../decisions/ADR-071-task-plan-occurrence-aggregate-boundary.md)
- [ADR-072](../../decisions/ADR-072-task-plan-schedule-algebra.md)
- [ADR-073](../../decisions/ADR-073-task-occurrence-result-and-checklist.md)
- [ADR-074](../../decisions/ADR-074-task-reminder-policy-persistence.md)
- [ADR-075](../../decisions/ADR-075-task-workspace-context-and-goal-link.md)
