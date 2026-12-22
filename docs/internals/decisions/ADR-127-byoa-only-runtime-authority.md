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

### Desktop Markdown 访问（#1808，ADR-126）

固定 T3 27fcf024 的 Server 在 t3Home 启动。会话的机器、cwd、项目根和路径映射由运行环境决定。CodexAdapter 的 approval-required 默认 readOnly 作用于会话，workspaceWrite 会把 extraRoots 加入 writableRoots。ClaudeAdapter 把 cwd、extraRoots、附件目录和 --add-dir 合为 additionalDirectories，permissionMode 独立配置。两者都不能据此证明仅指定 Markdown 对文件工具和 Shell 只读。Antigravity 的客户端文件根也不证明 Shell 隔离。Pi、ACP、DSH 尚未实测。

2026-12-22 用户决定优先走原生直读，不再把“能否强制只读”作为开放原生通道的前提。MemoFlow 仍不把 Vault 设为会话项目根，也不改 T3 项目与运行模式；它只通过 `knowledge_vault_locate` 把当前 Profile 绑定 Vault 的 canonical `rootPath`、`displayName`、`bindingId` 与观察到的 `health` 交给会话，让 Agent 用自己的文件工具在该目录内检索和读取 Markdown。该工具按 `knowledge.vault.read` 注册并经过统一权限检查：`knowledge.read` 被拒绝时不返回路径，未绑定 Vault 时返回空，目录 Missing/Unreadable 时如实返回状态而不是假装可读；拒绝、撤权、换绑或锁定后原会话不再取得新路径，也不改用 shell 或外部索引绕过。清空既有授权只停止后续调用，外部 Agent 已读到的内容和它自有的本机权限无法由 MemoFlow 收回。路径只是定位信息，不是写入授权：受管理写入仍走 `knowledge_note_create` / `knowledge_note_update`，受控引用由 Repository 按绑定、相对路径和全文版本校验，业务关联和写入沿用 ADR-126。来源过期、换库、版本变化或同一稳定身份出现在多个同名路径时明确报错并带上冲突数据，不静默改读到另一份笔记。

## 后果

未配置外部 Agent 时不启动内置执行器。历史 ADR 保留为决策记录；现行运行与恢复约束以本 ADR 为准。回归覆盖各 provider、工具桥接、运行时及 Desktop/API 组装。
