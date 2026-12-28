---
tags: [adr, desktop, runtime, security]
description: 本机单用户 Local Server 的宿主边界、可逆验证和采用条件
created: 2026-12-29T00:00:00+08:00
updated: 2026-12-29T00:00:00+08:00
---

# ADR-129: 独立 Local Server 评估

**状态：** 提案，待 [#1942](https://github.com/BakerSean168/memoflow/issues/1942) 确认。生产继续遵循[架构规范](../standards/architecture.md)与 [ADR-124](./ADR-124-local-mcp-host-credentials-and-cloud-boundary.md)。范围限本机单用户，不迁移用户数据、不替换 T3 Server。

## 当前能力与迁移边界

核对基线 `916ce1055`。下表相对 `apps/desktop/src/main/`，仓库根目录下的文件用 `/` 标出。#1954 后按需加载，不能把每个可选视图都算进启动基线。#1953 已移除「AI 与 Agent」设置分组，不能把它当作服务控制入口。

| 能力              | 当前所有者和出处                                                                                                                                               | 无界面条件                                                                                                                               |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Profile 解锁      | `profile/desktop-profile-runtime-manager.ts` 管激活和切换，`profile/profile-password-store.ts` 用 Argon2id 包裹本地账户数据钥                                  | Node 可校验密码并解包，保留失败限速。解锁与 SQLite 文件加密是两件事                                                                      |
| 系统密钥          | `profile/profile-key-store.ts`、`profile/cloud-session-store.ts` 使用 `profile/safe-storage-codec.ts`。#1957 已用异步 safeStorage，另有 `profile/wsl-dpapi.ts` | 不直接移植 Electron 密文。无安全提供方时禁用记住密码与云凭据恢复，不能降为明文或绕过解锁                                                 |
| SQLite 和原生模块 | `database/powersync.ts` 打开 Profile DB，`profile/profile-sqlite-snapshot.ts` 使用 better-sqlite3，依赖见 `/apps/desktop/package.json`                         | Node 可跑本地 worker。按目标系统、架构及运行时验证 SQLite 扩展、better-sqlite3、argon2，不能直接复用 Electron 重建目录                   |
| PowerSync         | `database/powersync.ts` 管 schema、连接器和变更广播，`database/packaged-worker-path.ts` 修正打包路径，`sync/desktop-sync-status.ts` 对接窗口                   | 抽出 app 路径与 BrowserWindow 广播，复用 `/packages/powersync-schema`、上传冲突处理和 checkpoint。先本地 ready，再按云会话接通唯一同步器 |
| 领域              | `runtime/profile-composition.ts` 和 `bootstrap.ts` 组合 Electron 模块。例见 `runtime/compose-task.ts` 中的 createTaskModule、仓储、outbox 与 IPC 包装          | 两宿主共用 application port、仓储和贡献注册，IPC 与窗口模块留在壳；保留跨域 outbox 的唯一消费者                                          |
| Scheduler         | `runtime/compose-schedule.ts`、`runtime/profile-composition.ts` 组装日历、执行器与任务投影。Profile manager 在激活时 start、销毁前 stop                        | Node 可持有同一控制器，保留 identity / cloud executor 判定。离线计划无需窗口，干预窗和活动感知单独降级                                   |
| Vault             | `runtime/profile-composition.ts` 以 Profile 绑定文件与写入账本构造 createLocalVaultRuntime，注入 createElectronLocalVaultPlatform                              | 仅复用已授权根内的索引与受限操作，重新校验真实路径和链接。新绑定及外部编辑器需要系统适配器                                               |
| MCP               | `runtime/t3-business-tools.ts` 负责归因和权限，`/tools/runtime/t3/business-host.mjs` 通过继承 IPC 分发。对外入口是 T3 的 /mcp 和 OAuth（见 ADR-124 现状注）    | 随 T3 启停。继续在 owner 检查权限与审计，不恢复旧 LocalAgentToolBridge 或新增通用 HTTP 工具端点                                          |
| T3                | Profile manager 按需持有会话，`runtime/t3-profile.ts` 解析 app 资源和工作区，`/tools/runtime/t3/host.mjs` 启动 Node 子进程、分配 Profile 端口                  | 可注入运行时路径和业务工具，保留独立 bootstrap、关闭与异常回收。窗口标签和 Electron session 清理留在客户端                               |
| 插件              | `runtime/compose-plugins.ts` 装配，`plugins/plugin-runtime-supervisor.ts`、`plugins/plugin-sidecar-adapter.ts` 管运行，`plugins/plugin-ui-electron.ts` 管 UI   | 逐个声明无界面能力并经 capability proxy 授权，未声明者停用。sidecar 随 Profile 排空，禁止网页任意安装或启动进程                          |

### 系统适配层

| 桌面出处                                                                                                                               | 无适配器时用户看到的行为                                                       |
| -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `modules/tray/tray-manager.ts`、`modules/autolaunch/auto-launch-manager.ts`                                                            | 无托盘与自动启动。显式运行服务，在启动终端查看状态和停止                       |
| `modules/shortcuts/shortcut-manager.ts`                                                                                                | 快捷键仅在客户端获焦时有效                                                     |
| `lifecycle/system-notice-bridge.ts`、`services/custom-notification.manager.ts`、`modules/routine/electron-intervention-window.host.ts` | 保留到期事实和应用内通知，下次连接读回；不承诺系统弹窗、强制干预或桌面空闲检测 |
| `paths/native-file-dialogs.ts`、`capabilities/electron-factories.ts`                                                                   | 隐藏目录选择、打开外部编辑器等入口，提示需桌面授权                             |
| `modules/desktop-update/runtime/desktop-update-ipc.ts`                                                                                 | 无桌面更新提示或自动重启，独立安装需显式升级                                   |

## 宿主选择

当前由 Electron Main 独占本地业务，退出即释放，单包且不需要客户端网络协议。候选方案为 Desktop 或浏览器连接独立 Node owner，按需再启动 T3。它允许只运行后台业务，但同时运行桌面会多一份 V8、通信和升级成本。判断依据是隔离原型能覆盖的业务路径、同机实测与尚未验证的故障边界。
