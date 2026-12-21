---
tags: [adr, ai, byoa]
description: BYOA 是唯一 AI 执行权威，移除内置 Mastra 运行时。
created: 2026-12-03T00:00:00Z
updated: 2026-12-03T00:00:00Z
---

# ADR-127: BYOA-only Runtime Authority

**状态：** 已采纳
**日期：** 2026-12-03
**取代：** ADR-120。ADR-050/096/097/099 的旧 Mastra 执行与恢复路径不再适用；单会话单执行器原则继续有效。

## 决策

外部 Agent 经 LocalAgentRuntime 执行，是唯一 AI 服务路径。Desktop composition 注入本地运行时；API 仅在注入该运行时后声明支持执行。Codex、Claude、Pi、ACP、Antigravity 和 DSH 驱动继续使用现有协议。

删除 Mastra runtime、agents、workflows、SDK wrappers、model resolver 及依赖，不保留内置助手回退。旧会话历史和 snapshot 已断读写并弃置，不提供迁移恢复或兼容执行器；用户通过 BYOA 新建会话。

业务模块继续拥有业务写入。Agent 工具只走既有 MCP 出口，授权、checkpoint 和 receipt 契约不变；运行时不得绕过业务权限直接写入。AI_BYOA_RUNTIME_AUTHORITY 锁定运行时和组装位置，禁止已退役文件复活。

本决策取代 ADR-091 和 ADR-098 中关于独立 AI 知识索引的部分。Desktop 通过授权的 knowledge_search 和 knowledge_get 工具提供当前 Vault 的摘要和 Markdown 原文。文档身份、引用关系及写入权限仍由原业务模块负责。无需向量扩展、分块或 JSON 替代索引。

## 后果

未配置外部 Agent 时不启动内置执行器。历史 ADR 保留为决策记录；现行运行与恢复约束以本 ADR 为准。回归覆盖各 provider、工具桥接、运行时及 Desktop/API 组装。
