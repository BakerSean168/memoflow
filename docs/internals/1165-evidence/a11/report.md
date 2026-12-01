# A11 时间线视觉证据：未通过验收

本次没有取得四状态截图，不能据此宣称 A11 完成。未启动 Storybook 或自行启动开发服务器；只运行仓库视觉回归目标所管理的构建和 preview。

## 通道与实际运行

配置：`apps/web/playwright.visual-regression.config.ts`；现有 spec：`matrix.spec.ts`。Chromium、UTC、en-US、deviceScaleFactor=1、reducedMotion=reduce；environment.ts 固定时间为 2026-10-01T09:30:00Z，视口宽 1280/520、高 900，通过 query 和 emulateMedia 设置主题。基线位于 e2e/visual-regression/baselines，实际失败截图位于 apps/web/test-results/visual-regression；成功的 toHaveScreenshot 不保留实际 PNG。

首次命令：`NX_TUI=false NX_DEFAULT_OUTPUT_STYLE=stream flock -n "$XDG_RUNTIME_DIR/memoflow-heavy.lock" pnpm nx run web:e2e:visual-regression --grep='specialized-ai-native'`。
报错原文：`Error: No tests found`。原因是测试名称使用点号而非连字符。

修正为 `--grep='specialized.ai-native'` 后，Web 和 Desktop 两例均通过，2 passed (14.6s)，Nx 成功。没有修改或复制基线冒充实际渲染证据。

覆盖卡点：pages.ts:491 的 surface=ai 设置原生工作流，但 pages.ts:525 的 AI_ASSISTANT_RUNTIME_KEY.listMessages 固定返回空 messages；现有 specialized.ai-native 只打开任务审核表单，并非时间线。缺少可经当前 fixture 注入四状态时间线数据的入口。允许修改范围没有包含 pages.ts。本次未扩展 spec，registry 无需更新。

## 截图索引

| 状态       | 浅色 | 深色 |
| ---------- | ---- | ---- |
| 折叠       | 无   | 无   |
| 展开       | 无   | 无   |
| 流式进行中 | 无   | 无   |
| 中断       | 无   | 无   |

## 固定 T3 源码对照

参考仓库 ~/projects/t3code 的固定提交 59c38681cac474c9e627559c501ee8d7d59e6ed5（git cat-file 验证为 commit，未 pull），未运行 T3 应用。以下为源码对照，不能替代双端截图验收。

| 状态/项目    | 对照结论       | 依据与限制                                                                                                                                                         |
| ------------ | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 折叠         | 符合（源码层） | MemoFlow AIActivityTimeline.vue:36 用 aria-expanded 和向右箭头；T3 MessagesTimeline.browser.test.tsx:443 验证 false。像素结构未验证。                              |
| 展开         | 符合（源码层） | MemoFlow 同按钮向下箭头；T3 同测试 :439 验证 true，:893 验证输出在 toggle button 外。实际详情排列未验证。                                                          |
| 流式进行中   | 符合（源码层） | MemoFlow :74 working 行和 :86 AITickText；T3 MessagesTimeline.active-tools.test.ts :32 isWorking，browser.test.tsx:562 展开后继续跟随流式 turn。视觉和滚动未验证。 |
| 中断         | 符合（源码层） | MemoFlow :5 stoppedBadge / :350 interrupted；T3 browser.test.tsx:629、:978 覆盖 interrupted。实际文案形态未验证。                                                  |
| 主题颜色     | 白名单差异     | MemoFlow 使用自有语义令牌；按 2026-11-28 裁定，颜色不算不符。未取得双主题截图。                                                                                    |
| 生产结构不符 | 尚未判定       | 没有足够渲染证据，不能把未验证写成符合，也不能据此认定生产缺陷。                                                                                                   |

下一步需要在允许范围内建立可注入真实时间线状态的 fixture，再在现有 spec 扩展八种组合并显式保存实际截图。本报告仅交付通道结果与缺口，A11 仍未验收。
