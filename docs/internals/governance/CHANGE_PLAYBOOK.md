---
tags:
  - governance
  - engineering-governance
  - playbook
description: Engineering Governance 变更手册
created: 2026-03-14T00:00:00
updated: 2026-10-03T10:30:00+09:00
---

# Engineering Governance 变更手册

ADR-113 已退休 Product Governance Runtime。本手册只描述 repository-native Engineering Governance。

## 新增可执行规则

1. 在 standards 或 ADR 中解释约束与实际 owner。
2. 能使用现有 lint 规则表达的，优先使用 lint；只有跨文件等必要约束才新增 audit。
3. 为实际违规和合法用法提供 pass/fail fixture。
4. 在 `project.json` 的 `memoflow:governance-check` 中接入 audit 一次。
5. 本地运行对应测试和审计；CI 通过独立的 `memoflow:governance-test` 验证工具自身。

不要增加 rule metadata、semantic pin 或 adapter registry 来包装单个审计，
也不要创建产品数据库、HTTP/IPC 或产品 UI 来承载工程规则。

## 修改现有 audit

- 优先修改纯函数/library，再修改 CLI wrapper；
- 保持 production source、fixtures、generated assets 的扫描边界显式；
- 新增例外必须具备 owner / reason / retirement condition；
- 如果规则会影响多个业务模块，先在至少两个真实 owner 上证明相同约束后再提升为共享 gate；
- 任何自动修复默认输出 proposal，除非专门 ADR 明确允许写入。

## Retirement / negative lock

已退休的架构 surface 应进入 `tools/governance/vnext-retirement-manifest.json` 或对应 canonical retirement manifest，使用 forbidden path/reference 做负向锁，不保留为了“证明已退休”而继续依赖旧实现的兼容测试。

## 最小验收

```bash
node tools/governance/vnext-retirement-audit.mjs
pnpm nx run memoflow:governance-check
git diff --check
```

涉及代码、workspace 或 build graph 时，再运行受影响项目的 typecheck / test / build。
