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

### 装配与命令草案

```mermaid
flowchart LR
  UI[Desktop Renderer] -->|限定 IPC| Main[Electron Main]
  Main -->|现行| A[进程内 owner]
  Main -.受管启动或附着.-> B[候选 Node owner]
  Web[本机同源页面] -.配对后请求和事件.-> B
  A --> C[同一套 Profile 装配 每个 Profile 二选一]
  B --> C
  C --> D[领域控制器和仓储]
  D --> E[(SQLite 和 outbox)]
  C --> F[唯一 Scheduler 和可选同步器]
  F --> E
  C -->|按需启动| G[T3 Server]
  G -->|继承 IPC 受控工具| D
  MCP[外部 MCP 客户端] -->|OAuth /mcp| G
```

保留一套 profile-composition 的启动、失败逆序清理和 dispose 顺序。先把路径、密钥、通知、休眠和事件投递改成注入端口，再由两宿主提供。复用 @memoflow/host-runtime 的 ModuleManifest、CommandRegistry 和 AppRpcRegistry/AppEventRegistry 类型，调用相同领域控制器、schema 和授权检查。离线身份可写任务和运行本地调度。云连接、对端执行权与 Agent 供应商登录各自独立。

| 命令（尚未实现）   | 创建或附着                                                                        | 取舍                                                            |
| ------------------ | --------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `memoflow desktop` | 保留默认一键桌面。候选模式先发现，已验证兼容则附着，确认无 owner 才创建受管子进程 | 无需用户管理服务，其他客户端附着不自动改变寿命                  |
| `memoflow server`  | 显式前台独立运行。已有 owner 返回已运行或冲突，不收养受管进程                     | 可长期无窗口运行，需停止、日志和升级入口，不默认注册系统服务    |
| `memoflow web`     | 仅发现兼容服务，配对并打开页面。无实例提示启动 server                             | 避免关标签后留下隐式服务，待 #1943 再决定是否合并为 server 选项 |

### 生命周期

| 操作         | 现行进程内                 | 候选受管                                                   | 候选独立或附着                                   |
| ------------ | -------------------------- | ---------------------------------------------------------- | ------------------------------------------------ |
| 关窗口或标签 | 按现有平台托盘与退出策略   | 壳仍运行则保留，壳退出走下一行                             | 断开页面订阅，服务继续                           |
| 退出客户端   | 完全退出释放 owner         | 创建者通知其他客户端、排空并等子进程退出                   | 附着者只撤自己的会话，明确显示后台仍运行         |
| 停止服务     | 需退出桌面                 | 创建者或管理端发起排空，壳回到未连接                       | 独立控制端排空，附着者不代停                     |
| 锁定 Profile | 销毁激活运行时             | 撤本代所有授权，停止工具、调度与同步，关库清钥             | 同受管，可留在锁定态等重新配对解锁               |
| 注销         | 按本地锁定和云会话清理流程 | 额外撤云凭据、配对与令牌，离线记录待远端撤销，保留本地数据 | 同受管。仅云会话过期时暂停同步，不自动接管云任务 |
| 升级重启     | 随桌面更新关闭再启动       | 先停子进程再切换配套版本，重新握手解锁                     | 由独立管理端更新，附着端不抢占、不降级数据库     |

### 单一所有者与故障恢复

1. 在受信目录解析稳定 Profile ID，拒绝别名和链接逃逸。两宿主都须在开库前原子取得同一 OS 排他锁（Unix 文件锁或 Windows 命名互斥量），持有至排空结束。并发失败者只限时等待就绪记录。旧版未接入锁前禁止共享真实目录。
2. 用户私有目录原子发布 Profile、随机实例代号、协议范围和端口。先绑定 `127.0.0.1:0` 再发布，指定端口占用则失败。经校验对端用户的本机管道挑战该实例，握手绑定实际监听端。PID、端口和健康响应都不足以认领。锁忙但记录缺失、身份不明或版本无交集时拒绝接管，提示原管理端处理。
3. 受管创建者管道 EOF 触发排空。独立服务不依赖客户端心跳。崩溃后先确认锁释放、受管子树消失，否则中止。新持锁者废弃旧记录与会话，恢复 SQLite 日志、过期 claim 和 outbox，重验 identity、执行域、租约及 fencing token。按业务键去重副作用，一次成功不能证明故障下恰好一次。
4. 停止时拒绝新写入、颁证和 claim，通知断开，取消订阅，等待在途写入和执行。关闭插件、MCP/T3 子树和同步，提交或回滚事务，关闭 worker 和 DB，清钥和本代发现记录，最后释放锁。超时标记异常，禁止并行启动旧宿主。

### 客户端协议与威胁

- 继承管道或显式本机配对发一次性短期票据，换取绑定客户端、Profile、实例、解锁代次、期限和 scopes 的业务会话。浏览器需用户确认，票据不进 URL、日志和持久存储。hello 返回版本交集、能力、限制和事件游标。未配对不能枚举 Profile 或解锁。
- 仅投影白名单请求（如任务创建、读取），携带 requestId、方法、参数和写入幂等键。服务从会话构建 ExecutionContext，每次校验当前身份、资源归属、scope 与输入。同键写入串行，结果和变更同事务保存，同键异参拒绝。仅可取消自己的 requestId，提交后查结果，不盲重放。错误含 code、requestId、retryable 和安全提示，区分锁定、无权、冲突、版本不符及忙，不传堆栈和路径。
- 事件流按授权过滤，只发资源失效和单调序号。重连重新验实例与会话，按已确认游标补发去重。越界或换代先取快照再续订，锁定关流清客户端缓存。慢订阅者积压超限要求重取。
- 防 DNS rebinding、跨站请求和本机冒充：只绑明确回环地址，精确匹配 Host 含端口及浏览器 Origin，拒绝 null、通配 CORS、代理头改写与跨源重定向。原生端走受信管道。限制大小、并发、速率和解锁尝试。回环不能证明身份，同用户恶意进程和被控页面仍有风险。
- 业务会话只进上述白名单。MCP OAuth 令牌只交给 T3 的 `/mcp`，工具回调仍检查调用者、活动 Profile、确认与审计。T3 bootstrap、配对及供应商凭据留在专属通道，三类凭据互不兑换。拒绝透传 IPC 名、任意路径、SQL、命令、插件安装或进程启动。Vault 仅接受已绑定资源引用。

### 打包、升级和回退

按 OS/架构单独封装签名的 Node、原生模块、PowerSync worker、锁定的 T3 运行时及兼容清单。桌面可随包携带，独立安装无需 Electron。核对构建、协议与 schema 可读写范围。更新先停写排空、备份并验证可恢复，再原子换包。健康检查失败先停新实例并确认锁和子树释放，再切回旧包和进程内装配。若已写不兼容格式则阻止自动回退，保留新副本，显式恢复，禁止用旧备份静默覆盖新写入。
