---
tags: [adr, desktop, runtime, security]
description: 本机单用户 Local Server 的宿主边界、可逆验证和采用条件
created: 2026-12-29T00:00:00+08:00
updated: 2026-12-29T00:00:00+08:00
---

# ADR-129: 独立 Local Server 评估

**状态：** 提案，建议搁置生产迁移，待 [#1942](https://github.com/BakerSean168/memoflow/issues/1942) 确认。生产继续遵循[架构规范](../standards/architecture.md)与 [ADR-124](./ADR-124-local-mcp-host-credentials-and-cloud-boundary.md)。范围限本机单用户，不迁移用户数据、不替换 T3 Server。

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

## 无界面验证

在仓库根目录用 Node 24.22.1、pnpm 11.20.0 安装锁定依赖后运行。只执行第一条即可复核任务路径，无需 Electron、显示器或登录。第二组要求在隔离构建副本准备好锁定的 T3 依赖和产物。

```bash
node tools/runtime/local-server-eval/run.mjs

# T3 标准构建入口（需要足够内存），再单跑现有受控用例
node tools/runtime/t3/prepare.mjs
MEMOFLOW_T3_SMOKE=1 pnpm exec vitest run --config apps/desktop/vitest.config.ts \
  t3-business-tools.spec.ts --maxWorkers=1 -t 'exercises the packaged T3 MCP toolkit'
```

[运行器](../../../tools/runtime/local-server-eval/run.mjs)临时打包，不注册产品入口。子进程仅使用新建的随机工作目录，父进程经 IPC 传入随机密码、身份及一次性解锁票据。结束删除临时目录和 bundle。没有读取现有 Profile 的参数。移除该目录即可撤回原型。

| 验证面                                                                | 观察和断言                                                                                                                                                                                                                                                                                                                  | 证据边界                                                                                                                                                                    |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [所有权和解锁](../../../tools/runtime/local-server-eval/owner.mjs)    | 同目录双进程争用独立 SQLite 文件的 BEGIN EXCLUSIVE，1 成功、1 busy。另一目录指定已占端口失败。真实 ProfilePasswordStore 创建凭据并解包，锁定清钥后旧读写令牌和解锁票据失效                                                                                                                                                  | 临时目录即所有权边界，身份与 Profile 一对一。未接生产发现、跨版本互斥、密钥环或数据库加密                                                                                   |
| 传输与隔离                                                            | 真回环 HTTP。错误 Host、null Origin、错 Profile、只读写入返回 403，错版本 409，未知凭据 401，未知动作 404。第二个 Profile 不接受第一套令牌，任务、调度与调用均为空                                                                                                                                                          | 父进程为信任根，只发两种作用域。尚无外部配对、事件补发、通用取消和令牌续期                                                                                                  |
| [任务与持久化](../../../tools/runtime/local-server-eval/business.mjs) | 真实 @powersync/node worker、PowerSyncAppSchema、Task 模块、移动离线控制器及 PowerSync 仓储。并发两次相同创建返回同 ID，断开后新 TCP 连接读回。完成后 SIGKILL 重开，重试同命令及有序重启后均为 1 条                                                                                                                         | 仅一个固定任务，以串行队列及查已有任务去重。未验证任意请求幂等、任务与计划跨事务崩溃、云同步和 outbox 投递                                                                  |
| 调度与退出                                                            | 手工写入一次 invocation，真实 ScheduledInvocationQueue、NodeTimer、PowerSync claim 和 attempt。客户端断开期间到期，重开后 1 个 succeeded、1 条成功 attempt、1 条处理器追加记录。管理管道断开与主动停止均正常退出且回环端口拒连                                                                                              | UTC、无云对端、计数处理器为替身。没有自动提醒投影、系统通知、执行中断电或带 T3 子树的孤儿恢复                                                                               |
| T3 与 MCP（独立实验）                                                 | 已有 [smoke](../../../tools/runtime/t3/smoke.mjs) 与 [业务探针](../../../tools/runtime/t3/business-probe.mjs) 定向用例 1 通过。匿名 /mcp 在发现前 401。T3 向受控 ACP 提供 MCP stdio，Goal 拒绝创建、批准创建、更新及读回，行数依次 0/1/1。真实 T3 完成一轮、归档恢复、关闭，切 B 不见 A 线程，再开 A 恢复 SQLite 与环境身份 | 上游 mock Agent、脚本确认、活动状态与内存 SQLite 业务夹具。真实 T3 Server、工具宿主和 Goal 操作。没有外部 OAuth 授权成功链、真实模型、与任务进程共用 Profile 或锁定联动证据 |

T3 使用 gitlink `27fcf0245`、Node 26.14.0、pnpm 12.26.0。N100 构建上游 Web 时耗尽 4 GiB swap，停止构建。实测在隔离副本用仓库 pack-server.mjs、stageServer 的依赖复制及 build.mjs 的适配器打包步骤，省略 Web 构建、复制和 client/index.html 存在性检查。未改上游代码。仅复制服务产物到缺少上游依赖的工作区时 ACP 报 `no probe output`，改在已安装锁定依赖的副本执行通过。该副本基于 `916ce1055`，与 `5b1cfc050` 的上述 T3 脚本、gitlink 及业务用例相同。此结果不验证 Web 资产或发布包。

## N100 成本对照

2026-12-29，Intel N100，5.8 GiB RAM，Debian 13 x64，Linux 6.12.63，Xvfb 1280×900，Electron 45.8.2，系统 Chromium 156.0.8078.79。使用 `5b1cfc050` 的桌面 production 产物，隔离副本先构建 app-vue、schedule/goal/task/notification/repository-ui 样式，再在 apps/desktop 跑 Vite production build。两个桌面场景同二进制、同参数、不同空白根。使用解包运行时，未测安装器、签名或发布包。无 AI 视图、真实 Agent 或云连接。

```bash
# 已准备桌面 production 构建和匹配的 Electron，Linux 专用测试显示器
EVAL_DESKTOP="$PWD/apps/desktop" \
EVAL_ELECTRON="$(node -p "require('electron')")" \
EVAL_CHROMIUM="$(command -v chromium)" \
xvfb-run -a -s '-screen 0 1280x900x24 -nolisten tcp' \
  node tools/runtime/local-server-eval/run.mjs --measure
```

本机用独立 Xvfb 显示器和外置同版本 Electron 绝对路径。浏览器可省略。仅在隔离测试环境运行，Playwright 以测试参数启动，无真实用户目录。按 [#1941](https://github.com/BakerSean168/memoflow/issues/1941) 的进程口径，[采样器](../../../tools/runtime/local-server-eval/measure.mjs) 对照 app.getAppMetrics 和 WebContents 的 PID，按根进程及后代去重汇总 /proc/PID/smaps_rollup 的 PSS。排除驱动、Xvfb、已脱离进程树的辅助进程和其他应用。就绪后等 2 秒，间隔 5 秒读取两次，PID 集不稳则丢弃重取。CPU 为 stat 的用户态加内核态时间差，10 ms 粒度，0 只表示未跨刻度。后台成本限短时无操作，未模拟长期托盘休眠。

| 场景与就绪点                                   |   就绪 ms | PSS 首 / 末 KiB | CPU ms / 5 s | PID 数 |
| ---------------------------------------------- | --------: | --------------: | -----------: | -----: |
| 现行桌面到 Profile 入口可见                    |      1840 | 403016 / 399214 |           10 |      6 |
| 现行入口注册本地账户到 app-shell 可见          | 另加 2132 | 522125 / 515853 |           60 |      6 |
| 桌面入口加服务，Main 读回服务任务              |      2975 | 613207 / 611720 |            0 |      7 |
| 仅服务，进程启动到设密、解锁、创建并读回       |      1120 | 212449 / 212449 |            0 |      1 |
| 隔离预热 Chromium，保留空白页                  |    已运行 | 398468 / 397726 |           20 |      9 |
| 上述浏览器加已运行服务，新标签读回并显示任务名 |  另加 105 | 629310 / 623162 |            0 |     11 |

本次完整运行的 PID 如下。桌面每次仅一个 WebContents，顺序为 Main、GPU、Utility、Tab、两个未被 Electron 指标分类的子进程。浏览器按整树统计，不拆各标签独占值。

```text
gate       3888131 3888166 3888170 3888195 3888133 3888134
workspace  同 gate，Tab 换为 3888376
combined   3888585 3888646 3888650 3888675 3888587 3888588 + Node 3888692
service    3888731
chromium   3888874 3888894 3888895 3888916 3888915 3888935 3888970 3888981 3888982
new tab    同 chromium，加 3889135 和 service 3888731
```

- 末次 PSS 换算，桌面工作区 503.8 MiB，组合 597.4 MiB，比同一入口的 389.9 MiB 多 207.5 MiB。组合让真实 Electron 保持在入口，以 Playwright 驱动 Main 跨进程读取，避免激活第二套领域模块。尚无接入完整业务 UI 的桌面客户端。
- 仅服务 207.5 MiB。浏览器加服务共 608.6 MiB，扣除已有浏览器 388.4 MiB 后增量 220.2 MiB。使用新建隔离上下文模拟已开浏览器，页面只有一个输出框。105 ms 不含启动服务和浏览器。此增量不能外推为完整 Web 的成本。
- 单次顺序实测，未清 OS 缓存。桌面两段计时合计 3972 ms，排除入口采样等待。初次探索时仅到入口曾耗时 5992 ms，说明缓存和负载会明显影响结果。工作量、功能覆盖和就绪点不同，不据此给出加速比或节省承诺。
- 两个服务场景结束前均重读确认一条任务、一次调度、一次成功记录和一次处理。关闭后 1 秒内复查，采样 PID 存活数为 0，服务端口拒连。现行桌面工作区退出时日志出现 `countPendingSyncChanges` 访问已关闭 PowerSync 连接的 `ConnectionClosedError`，没有进程残留，仍需单独解决排空顺序。

## 本机浏览器与 PWA 实验（#1943）

本节只验证交互和协议。上面的独立 Node 原型与下面的 Vite 替身彼此独立，均未获准打开生产 Profile。使用临时浏览器上下文，勿输入真实数据。在仓库根目录启动：

```bash
node node_modules/vite/bin/vite.js --config apps/web/vite.config.ts --mode local-fixture --port 5193
```

访问 `http://127.0.0.1:5193/local/`，也可从该模式的 `/auth` 选择本机演示。仅此开发模式加载[内存适配器](../../../apps/web/local-fixture.ts)，绑定 IPv4 回环。默认 Web 和移动访客入口保持原样，云端试用、同步和知识只读权限不变。停止 Vite 即清空任务和授权。回退时恢复正常启动模式，移除演示快捷方式。过期的本机路径即使落入 Web 单页入口也会停在不可用提示。

- [本机页](../../../apps/web/src/local/LocalProfile.vue)不启动云端应用。先确认固定设备、示例 Profile 和列表/改名权限。每次授权交换一张 15 秒单次票据，业务会话绑定标签客户端与当前内存实例，有效期 15 分钟。刷新页面须重新确认。票据、任务和会话只经同源 POST JSON 传输，固定 URL，不带 Cookie，拒绝重定向，响应禁止缓存。页面不注册 Service Worker，不向浏览器存储或应用日志写入业务材料。
- [协议](../../../apps/web/src/local/protocol.ts)校验方法、输入、版本和请求编号。适配器核对实际回环地址、Host 含端口与 Origin。任务只投影标识、名称与版本。同步更新版本并记录幂等键，同键异参或旧版本冲突。重连先按键查结果，未提交草稿仅在当前页中断时保留，不自动重放。断开撤本会话，模拟锁定或撤权清空全部票据与会话。旧标签下次请求即被拒绝，打开页面每 5 秒刷新，后台节流可能延迟清屏。
- “模拟连接故障”仅驱动替身，锁定 10 秒自动解除。真实宿主须另行验证可信发现、独立授权和解锁、切换 Profile、会话撤销推送、跨源 WebSocket 防护、速率限制与崩溃后的事务对账。此页面没有业务 WebSocket。同源脚本可自行调用演示确认接口，不能据此认定用户身份。未测真实笔记、知识、后台调度、断网、打包服务、进程树或 #1941 同负载成本。

| 能力       | 本机演示与替代操作                                        |
| ---------- | --------------------------------------------------------- |
| Vault      | 不访问真实库，在桌面端绑定和访问                          |
| 文件选择   | 无原生选择器，在桌面端导入                                |
| 系统通知   | 仅显示页内结果                                            |
| 全局快捷键 | 仅页内键盘操作                                            |
| 托盘       | 通过标签页或窗口切换                                      |
| AI         | 本机页无入口，从 Web 另行配对已授权的 Desktop，沿用 #1940 |
| 设置       | 真实 Profile 在桌面端管理                                 |

### 安装范围与实测

现有 [Web manifest](../../../apps/web/public/site.webmanifest) 仅声明 standalone 和两种图标等元数据，未显式指定 id、启动地址和范围。保留原文件，另为演示页提供[独立 manifest](../../../apps/web/local/site.webmanifest)，id、start_url、scope 均为 `/local/`，复用 192 和 512 像素 PNG。普通标签页为已验证路径。只在浏览器提供安装时尝试独立窗口，无法安装时继续用标签页。未验证安装提示、安装成功、系统图标启动或卸载。

快捷方式依赖原协议、主机和端口。若端口变动，旧地址可能失效或指向其他进程。先从可信启动器验证当前实例、重新打开新地址并授权，再移除旧快捷方式、按需重装。没有监听时冷启动无法加载页面，应先启动服务。已打开页面可在同端口恢复后重试，绝不自动转云端。生产若要稳定图标，仍需宿主提供固定受信入口或由系统启动器发现并验证动态地址。PWA 本身不负责发现或启动宿主。

2026-12-29，N100 Debian 13，Linux 6.12.63+deb13-amd64，T3 临时隐私上下文自报 Google Chrome 158.0.8127.88。实际读取 manifest 并解码两个图标，未发现注册的 Service Worker。未登录完成任务查找、改名、整页重载、重新授权读回。第二标签读到同一修改，模拟撤权后第一标签清屏。停止 Vite 后首次授权显示服务未启动，已连接页显示连接中断，两页保持本机路径。同端口重启后重新授权读到初始任务。截图见 [Web 原入口](../1943-evidence/before.png)、[启用演示](../1943-evidence/after.png)、[确认目标](../1943-evidence/idle.png)、[中断](../1943-evidence/error.png) 与 [重连](../1943-evidence/restored.png)。

## 决定建议与重评条件

**建议搁置生产宿主迁移，保留可逆实验，待 #1942 确认。** 任务和调度能脱离 Electron，独立 T3 也能在受控条件下执行工具。只开服务有减少常驻成本的空间，但桌面入口叠加服务已经高于现行完整工作区。两个实验尚未证明同一生产 Profile 下的撤权、崩溃恢复和系统集成。保持 ADR-124 与默认桌面路径，优先推进 #1941。

- #1943 可先验证同源 UI、配对、只读任务契约与失效恢复。要读生产数据仍需另行批准由现有桌面 owner 提供窄接口。在此之前不承诺关闭桌面后继续用 Web/PWA，也不让页面直接打开本地库。
- #1944 浏览器扩展可先做显式用户触发的采集预览。写入需经已配对且解锁的 owner，按扩展来源和最小 scope 授权，离线或锁定时提示打开桌面。不能借用 T3 或 MCP 凭据。现有桌面插件仍由 Electron supervisor 托管，#1945 网页面板独立推进。
- 重评需要两宿主共锁及旧版本拒入、跨平台密钥与原生包、真实 T3/插件随锁定排空、同步和任务副作用故障恢复、升级回退演练。再以相同已解锁任务界面、相同打包参数，多轮测首开、后台和恢复。上述条件未满足前不引入常驻服务、产品命令或数据格式变更。

## Chrome 扩展验证（#1944）

生产迁移仍待 #1942 确认。首期选受限回环客户端，在单独启动的内存 fixture 验证显式采集、确认、网页收集、项目标签组预览/子集恢复和查回执。保留 #1943 同源限制，扩展使用独立监听器、会话和写入白名单。实验不安装常驻服务，不连接真实 Profile；本地加载/卸载、权限清单、失败恢复和 fixture 边界见 [Chrome 扩展原型](../operations/chrome-extension-fixture.md)。

| 路径                                                                                               | 安装                                                                          | 认证                                                                                       | 升级                                             | 撤销                                                             |
| -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------ | ---------------------------------------------------------------- |
| [回环客户端](https://developer.chrome.com/docs/extensions/develop/concepts/network-requests)       | 加载扩展，单独启动监听器，需回环主机权限                                      | 精确校验 Host、端口和扩展 Origin，显式配对，短票换限权会话。生产还需可信发现与宿主身份验证 | 独立协商版本，端口变化须重新发现及授权           | 服务端注销会话，锁定或切换时废弃本代授权，停监听                 |
| [Native Messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging) | 另装签名宿主，按 OS 和浏览器登记 manifest、路径或注册表，声明 nativeMessaging | allowed_origins 限扩展 ID，管道仍须验证调用方、Profile 和业务授权                          | 维护各平台二进制、注册路径、消息兼容与子进程回收 | 撤业务会话、关闭管道，清理注册与宿主文件，移除扩展本身不卸载宿主 |

回环便于在现有 Node 环境复核协议及失败恢复，撤回只需停止实验并移除扩展。Chrome 主机权限无法限定端口，扩展还须固定请求地址、禁重定向、禁 Cookie。Origin 和固定端口均不能抵御本机冒充。若生产继续由 Desktop 独占，需在 Main 侧维护受限监听器或原生桥、可信配对 UI、逐请求身份与业务权限检查、事务性回执、锁定排空及版本兼容。桌面退出后不能写入，扩展不能代开库、解锁或自动转云端。Desktop 侧受限适配器的额外成本是：Main 需持有独立监听生命周期与清理、与 Profile 锁定/切换联动失效、为每个请求复核扩展身份/Profile/资源归属和输入、保存事务性幂等回执并在退出前排空，同时维护扩展版本协商与升级回退；原生桥能避免开放 HTTP 监听，待上述安装与更新成本可接受时再评估。

当前 `apps/chrome-extension/` 原型采用 Manifest V3：基础权限仅 `activeTab`、`contextMenus`、`scripting`、`storage` 与固定回环主机权限，默认排除隐身上下文；`tabs` + `tabGroups` 为可选权限，点击时才申请，拒绝不影响基础捕获。选区/页面捕获先做 URL 脱敏与受限地址拒绝，预览展示目标设备/Profile/项目/保存类型和实际发送字段，确认后经回环适配器写入内存记录并返回只读 fixture 回执链接；取消不写入。项目现场预览当前窗口标签组 URL/标题/顺序，恢复时勾选子集、跳过已打开页面并排除受限地址，不关闭原标签，也不恢复表单/登录态/JS 内存。

协议沿用 #1943 的单次票据、会话、版本、逐次 requestId、操作标识 `key` 和安全错误（code、retryable、hint）。新增投影仅用于实验。写入键绑定确认时的完整参数，重复提交返回同一回执，重试前先按 `key` 查回执，同键异参冲突；切换 Profile 或授权失效使旧会话失效，未完成操作须重新确认目标。fixture 仅在内存验证权限与交互，真实任务创建还需宿主补齐 CreateTaskPlanReq 的计划与重要度，并确定项目关联及知识库写权的领域映射。示例项目不能直接当作 goalBinding。真实 Chrome 真机权限/标签组验收、侧边栏、AI 摘要与商店发布另议。
