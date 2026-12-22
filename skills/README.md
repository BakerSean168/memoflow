# MemoFlow 用户技能

在 MemoFlow 桌面端解锁 Profile，选择 T3 Claude Code Provider。以该会话的实际项目目录为参数，在 MemoFlow 源码根目录运行所需的一行。使用 Node 24，无需安装依赖。请选用自己的独立项目，项目内其他会话也能发现这些文件。

```sh
node skills/manage.mjs install /absolute/project memoflow-note-research
node skills/manage.mjs install /absolute/project memoflow-goal-review
```

刷新项目技能或重新打开会话，从技能菜单选择一项，或在消息开头输入下列任一示例。确认来源为项目目录，用户或组织同名技能可能优先。

- `$memoflow-note-research 找到试点上线时间的原始记录并引用原文`
- `$memoflow-goal-review 复盘试点目标，哪些关键结果还未完成？`

从新版源码将同一命令的 `install` 换成 `update` 可更新。换成 `disable` 可移除所安装的入口及校验记录。再次刷新，新会话不再加载它，已有会话中的文字仍会保留。安装器拒绝覆盖同名目录或改动过的入口，遇到冲突请先自行备份并移走该目录。不要把本地安装文件提交给其他项目成员。

两项均以 [Agent Skills](https://agentskills.io/specification) 格式随源码分发，版本见各自的 metadata.version，遵循仓库 [MIT 许可](../LICENSE)。安装仅写入项目的 `.claude/skills/<name>`，不修改全局设置，不授予业务权限。仓库工程流程另见 [工程技能](../tools/agent-skills/README.md)。参考 OKF 的按需读取和保留出处做法，普通 Markdown 无需转换。没有原生技能支持的客户端不会自动加载，可手动提供指南并使用已授权的等价读取能力。独立客户端不能借此接入桌面工具。

`memoflow-note-research` 对超出整篇读取上限的笔记改用 `knowledge_get` 的范围读取：按搜索结果提供的 `matchLines` 或从范围起点读取，原样传回 `nextRange`，每页核对来源与 `contentHash`；`partial` 为真时只声明已核实的范围，nextRange 为空也不代表已读全文。需要保留的文件名、行号范围与来源链接以实际返回为准，不自行换算偏移量。需要直接读取 Markdown 时，它先用 `knowledge_vault_locate` 取得当前 Profile 绑定 Vault 的 `rootPath` 与 `health`，再让 Agent 用自己的文件工具只读检索；未绑定或目录不可用时如实停止，写入仍只走业务工具。

## 验证边界

原生验证针对仓库锁定的 T3 Code 子模块（MIT，`27fcf024`）的 Claude 驱动。准备好该子模块及其固定工具链后运行 `dist/t3-tools/node_modules/.bin/node skills/native-smoke.mjs`。使用临时配置和项目，调用上游发现与调度函数，不需要账号。Codex 通过自己的 skills/list 查询，安装器未向该 Provider 分发。桌面端的 `product-skills.spec.ts` 独立验证指南引用的只读工具及合成数据流程。两项检查均不发起模型请求。
