# 手机端真机验证：PowerSync + 原生 SQLite 自检包（#1688）

这是一份给本机手动验包的平实说明。包里的自检页只做一件事：真实调用已锁定的三个包，
证明「建库、写入、事务回滚、watch、多库文件名隔离、重进后数据还在」在手机上能跑通。

它**不**连服务器、不登录、不碰任何任务数据，用完可以直接卸载。

锁定的版本（不要自行升降）：

| 包                            | 版本                  |
| ----------------------------- | --------------------- |
| `@powersync/capacitor`        | `0.10.3`（官方 beta） |
| `@powersync/web`              | `2.7.2`               |
| `@capacitor-community/sqlite` | `9.0.0`               |

> 说明：`@powersync/capacitor 0.10.3` 的 peer 声明是 `@capacitor-community/sqlite ^8.1.0`，
> 本包为了对齐 Capacitor 9 装了 `9.0.0`（跨主版本 peer）。真机要验的就是它到底能不能跑。

## 包里有什么

| 包          | 说明                                                                           |
| ----------- | ------------------------------------------------------------------------------ |
| Debug APK   | 自检页 + 可调试 WebView；内置一条 `chrome://inspect` 通道便于看日志            |
| Release APK | 同一个自检页，**开启 R8 混淆**（`minifyEnabled true`），用本地临时签名方便装机 |

两个包的应用 id 都是 `top.bakersean.memoflow`，所以 **Release 会覆盖 Debug**（或提示
替换），这是预期行为：

- 先装 Debug 把自检页跑一遍 → 看结果 → 强杀重进
- 再装 Release（覆盖安装即可）→ 再跑一遍 → 再强杀重进

两个包都在 `apps/mobile-capacitor/` 下构建，产物路径与校验值以 PR 正文为准（APK 不入库）。

## 怎么把包弄到手机上

任选一种：

1. **数据线**：手机开「USB 调试」接电脑，`adb install -r <apk 路径>`。
2. **传文件**：把 APK 发到手机（微信/网盘/USB 存储），在文件管理器里点开。首次会提示
   「允许安装未知应用」，按提示允许即可。两台包同名同 id，后装的覆盖先装的。

装好后桌面出现 **MemoFlow** 图标，点开就是自检页（**不是**正式业务界面）。

## 自检页会做什么（逐项）

页面打开后自动跑，按钮是「重新自检」；每一项都会显示 **通过/失败**、耗时和关键证据  
（库文件名、行数、watch 触发次数、SQLite 版本）。失败时会直接把**原始报错**贴在那一项
下面（不吞错），方便截图。

| 序号 | 项目           | 看什么算过                                                                                                                                                       |
| ---- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | 建库           | 显示 `dbFilename=memoflow-selftest-1688.sqlite`、`sdkName=@powersync/capacitor`、`sqlite_version=…`、`persistedMarkerBeforeWrite=false`（强杀重进后应为 `true`） |
| 2    | 写入           | `rows=1 marker=row-1/persist-after-kill/1`                                                                                                                       |
| 3    | 事务回滚       | `rows before=1 after=1 rolledBackRow=null`（故意抛错被吞掉，但行数没变）                                                                                         |
| 4    | watch          | `triggers=2 firstFrame=… ms writeTriggered=+1 saw=row-watch`                                                                                                     |
| 5    | 多库文件名隔离 | `memoflow-selftest-1688-b.sqlite: before=0 after=1`，且 `b row visible in a=false`                                                                               |
| 6    | 关库重开持久化 | `rows=2 ids=row-1,row-watch`（同一个库关掉再打开，行还在）                                                                                                       |

## 逐项判定标准（三项真机重点）

### ① sqlite 插件加载

- **看什么**：第 1 项「建库」**通过**。展开证据能看到 `dbFilename=…`、`sdkName=@powersync/capacitor`，
  以及一个真实的 `sqlite_version=` 版本号。
- **为什么算过**：这一项通过意味着 `PowerSync` 插件的 `registerCore()` 和
  `CapacitorSQLite` 的 `createConnection → open → PRAGMA → SELECT load_extension('libpowersync.so','sqlite3_powersync_init') → powersync_update_hooks('install') → powersync_replace_schema` 在真机上都返回成功。
- **失败时**：第 1 项下面会显示原始报错（例如 `"CapacitorSQLite" plugin is not implemented`、
  `Could not register PowerSync core extension`、`Extension registration failed`、
  `database is locked`、`load_extension` 相关）。请截**整页**（含第 1 项错误原文），
  并尽量用 Debug 包复现后，在电脑 Chrome 打开 `chrome://inspect` 连上设备，把 Console 红字
  一并截下来。

### ② R8 原生桥

- **看什么**：装 **Release** 包后，1～6 项**全部通过**。Release 包开了 R8 混淆
  （`minifyEnabled true`）；如果原生桥（Capacitor 注解/插件类、`sqlcipher-android`、
  PowerSync 的 `libpowersync.so`）被混淆破坏，就会卡在第 1 项或前几项失败。
- **怎么判断是「R8 打破」而不是别的问题**：Debug 包全过、Release 包某项失败（尤其是第 1 项
  出现 `ClassNotFoundException`/`NoSuchMethodError`/`Plugin … not implemented`/`native` 相关
  报错）。这时请截整页 + 报错原文，并记下失败的是第几项。
- **失败时**：截 Release 自检整页，把第 1 项下方红色错误块完整截进图里；同时在 PR 正文/评论
  写明机型、Android 版本。

### ③ 强杀持久化

- **操作**：自检页 6 项通过后，到系统「最近任务」里把 MemoFlow **划掉/强杀**（或在设置里
  「强行停止」），再重新点图标打开，等自检跑完。
- **看什么**：第 6 项仍然是 `rows=2 ids=row-1,row-watch`（默认库里关库重开能看到两行），
  且第 1 项的 `dbFilename` 与首次一致——说明同一个 `.sqlite` 文件在进程被杀后数据还在。
  想更直观，可在第 6 项通过后看证据行里的 `rows=` 和 `ids=` 是否包含 `row-1,row-watch`。
- **失败时**：重新打开后 `rows=` 变少/为空，或出现「persistence marker missing after reopen」
  之类报错。截整页（含第 6 项证据或错误原文），并记下是「划掉强杀」还是「设置里强行停止」。

## 附：本地能验的部分（非真机）

- **Web 回退（WASQLite）**：无头 Chromium 跑同一张自检页，6 项通过（`sdkName=@powersync/capacitor`，
  `sqlite_version=3.53.0`）。这验证的是 JS 层与 WASQLite 的路径，不代表真机。
- **仿真 Android 桥**：在无头 Chromium 里伪造 `window.Capacitor`（`platform=android`）和
  `Capacitor.PluginHeaders`，用内存桩代替原生 SQLite 与 `libpowersync.so`，观察 JS 层经
  `Capacitor.nativePromise → androidBridge.postMessage` 调用的原生方法序列：
  `PowerSync.registerCore`、`CapacitorSQLite.createConnection/open/query/executeSet/close`，
  写走 `executeSet`（含 `BEGIN IMMEDIATE`/`INSERT`/`ROLLBACK`/`COMMIT`），读走 `query` 且是
  `SELECT` 开头，以及 `SELECT load_extension('libpowersync.so', 'sqlite3_powersync_init')` 和
  `powersync_update_hooks('install')`。这验证的是 JS 适配层的调用分工，不代表真机 SQLCipher。

这两项的证据文件在 `apps/mobile-capacitor/.selftest-evidence/`（`web-fallback.json`、
`bridge-simulation.json`，均为本地生成、不入库），复跑命令见 PR 正文。

## Debug 包看日志（可选）

Debug 包允许 WebView 调试：电脑 Chrome/Edge 打开 `chrome://inspect`，设备上点开 MemoFlow，
列表里会出现该 WebView，点 inspect 即可看 Console（自检页的失败项都会在 Console 里打
`[mobile-selftest] phase "…" failed`）。Release 包不开调试，这是 `check-release-config` 的
红线。
