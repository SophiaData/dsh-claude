# 验证与交付范围

`@sophiadata-ai/dsh-native-cli` 是载入 DSH Web 的实验性原生 CLI 插件。本版把入口改成**官方 Session 预设 + 真正铺满中央内容区的原生 CLI 终端**，不是海报或聊天仿界面。

## 当前行为

- **官方预设驱动，无自建选择器**：`preset-cli-driver.js` 订阅公开的 `sessions.list` 与终端清单。只有当前 `mainView` 会话仍空白、其官方 `projectionValues.agentPreset`（兼容 summary `agentPreset`）为 `claude` / `codex` / `agy` 时，才为该精确 Session 请求启动对应本机原生 CLI。`panel-mount.js` 只注册 `main`，不注册 `conversation.hero.options`、侧栏或右栏控件。预设名册由部署的 DSH 提供，本插件不声明或生成官方预设；仓库现有 Claude 预设属于独立的 `dsh-claude` 包，是否还存在 Codex/Agy 预设取决于部署。
- **只显示该会话的原生终端**：原生 PTY 属于真实 Session。`main-workspace.js` 没有自定义标题、说明、品牌、按钮、页脚或选择控件；选中该会话且终端归属成立时直接渲染实际输出。会话切换、失去 `mainView` 或终端消失时归还 DSH Conversation，不把终端借给别的会话。
- **原生 TUI 交互**：仅本原生表面把 xterm 自身产生的按键数据通过该 Session 的 `view.input` 发到真实 PTY；只读观察入口不转发按键。显示由同一个 Session 的输出环回放；尺寸适配使用确认的 Host 回执。没有自绘提示符、回显、模型回复或模拟终端。
- **生命周期**：已有同会话未退出/未清理终端（或有启动在途）时不重复启动；同一预设退出后不因清单刷新自动重开。切到另一个预设且旧终端仍在运行时不会产生第二个进程，旧终端退出后才启动新预设；若旧终端一直不退，需要先让其退出。没有终端或清单位于非当前会话时不触发。启动错误只报告一次，不自动重试。
- **非目标**：本实验不把 DSH Agent 的 `agent/request` 改成 PTY 执行，也不移植/替换独立 `dsh-claude` 的 SDK 桥接。它是官方预设状态驱动的真实终端集成；不能据此宣称 DSH 的模型循环已经换成 CLI。

## 回归与边界

- `test/preset-cli-driver.test.ts`：官方投影/兼容字段、仅当前精确空白会话触发、已有终端不重复、同一预设退出不重开、实际切换预设、错误不重试、迟到响应不越权显示。
- `test/main-workspace.test.ts`：只注册 `main`，无 hero 选项、侧栏或右栏；无标题/页脚/选择器/启动/关闭/适配工具条；仅绑定当前 mainView 的真实终端表面；错误/暂停状态仍可见。
- `test/session-cli-mode.test.ts`：既有公开 mainView/终端归属与回 Conversation 回归。其余 `new-session-cli.test.ts` 等旧模块测试保留用于基础函数回归，不代表这些 UI 仍被注册。
- `lib/client.js` 必须由锁定 tsdown 从 `src/panel-mount.js` 生成并在云端重建后提交；四文件精确包校验、原始字节 drift、Windows tarball 安装烟测沿用 `native-cli` CI。完整生成物不等于真实运行证据。

## 尚未验证

- 未在用户 Desktop 安装、重启或启用此实验，也未发布 npm 或合并 PR；安装后的真实预设名册、真机切换与屏幕像素未由本轮验证。
- 云 CI 可验证类型、回归、打包和生成物；不替代实际 Claude/Codex/Agy TUI 交互、尺寸、认证继承和多轮任务验收。合成概念图、历史旧版实拍和 CI 通过均不是本轮实机可用证明。

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
