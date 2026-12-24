# 宿主集成边界

本文记录 `@sophiadata-ai/dsh-native-cli` 使用的 DSH **0.3.0-rc.4** 公开面和实验交付边界。依据为已安装包的声明、本包回归与 Host/Client 实现；不表示已安装主 Desktop、已跑通本轮实机或已发布。

## 原生预设如何选择实际 CLI

| 宿主公开面 | 实际契约 | 本包如何使用 |
| --- | --- | --- |
| `agent-preset-registry` (`ctx.agentPresets.register`) | 注册表公开 `register(definition)`，返回注销句柄；记录出现在 DSH 原生预设名册，可选择。 | `native-host-presets.ts` 在 Host 启用时先解析本机 CLI（当前配置/环境及 PATH），仅对解析到可执行文件的 CLI 通过此 API 注册对应预设：`native-cli-claude` / `native-cli-codex` / `native-cli-agy`，名称明示“原生终端（实验）”，`plugins: []`，**不提供任何 DSH Agent 能力**。三者都缺失时不注册任何条目；不会用空预设宣传缺失的终端能力。插件卸载时逆序注销；任一注册失败会回滚此前条目并报告错误。客户端仍不创建预设下拉或控件，`preset-cli-driver.js` 只读取官方投影并匹配这三个 ID。若同 ID 已被其他实现占用，本包注册会失败，不会假装接管。通用 `claude` 属于仓内另一条官方 SDK 桥接预设，**绝不会**被此终端接管。 |
| `sessions.list` / `useSessions` | 客户端公开快照含 `retainedBy.mainView`、`blank`、`projectionValues.agentPreset`；少数旧 Host 用该行上的 `agentPreset`。 | 仅当当前 `mainView` 的官方投影是上述专用 ID，且该 Session 仍为空白时，才用普通 CLI 名（`claude`/`codex`/`agy`）请求真实 PTY。已有非空白会话、通用 `claude`/`codex`/`agy` 预设和其他会话不触发；同终端预设（含已退出）直接显示，不重复启动，退出也不自动重开。改选另一个专用预设或非专用预设时，驱动串行关闭旧终端并等确认释放后再启动新终端或归还 Conversation；启动在途改变选择/切换会话，在响应后回收不需要的终端。原生预览和归还 Conversation 的过渡失败按会话保留，只对当前所选预设显示会话主区错误提示和显式重试；普通刷新不能清掉，确认恢复前不隐藏未确认的旧进程，仍同时写控制台；没有 DSH Toast 或正式审批错误通道。 |
| `ctx.slots.register('main', { key: 'native-cli' })` + `ctx.layout` | 官方全局面板槽可替换中央内容，左侧会话导航仍由 DSH 自身渲染。它不携带 sessionId，也不把 Conversation 转成原生 CLI。 | 仅当当前会话的官方预设为原生 CLI，且 Host 行属于该精确会话并与该预设一致，或本驱动刚为该预设成功请求显示时，`session-cli-mode.js` 才打开此主面板；失去 `mainView`、非原生或更换预设时归还 DSH Conversation。不注册 `sidebar.panellist`、右栏标签、`conversation.hero.options` 或任何自建预设选择。 |
| `conversation.hero.options` 等 Conversation 扩展 | DSH 原生输入与头部属于 DSH Conversation。 | 客户端不向它们贡献任何 UI；原 `new-session-cli.js`/`NativeSessionCliOption` 仅保留旧模块与隔离测试，不由 `panel-mount.js` 注册。预设控件仍由 DSH 原生界面提供；本包 Host 启用、`agentPresets.register` 成功且对应可执行文件解析到时，名册才包含“原生终端（实验）”条目。全部 CLI 缺失、注册失败或同 ID 已被占用时，不显示本包对应条目。 |

**运行归属的诚实边界：** 官方预设记录只用于选择终端预览与定位触发；它不是 DSH Agent 执行归属的证明。PTY 由本包的 `NativeTerminalService` 按该 Session 的目录和预设启动；显示和键入都由同一 PTY 承担。每个实际注册项都是没有 Agent 子插件的空组合，没有把 DSH Agent 的 `agent/request` 执行改为 PTY，也没有接管会话历史或审批审计。DSH 的 `@sophiadata-ai/dsh-claude` 继续是其独立的 Agent SDK 桥接实现；两者不因本实验互相替换。

## Host 能力与交付范围

| 能力 | 当前实现 |
| --- | --- |
| Gateway 授权 | `nativeTerminals/list/launch/input/resize/close/stream` 由本包定义。Gateway 在执行前按调用 principal、action 和部署策略裁决；服务校验 terminal 与 Session 的实时归属。非 owner 权限由部署决定，不是产品级 owner-only 保证。 |
| Agent 生命周期 | Host 注册 `NativeTerminalService`；`agents` / `agent/disposed` 回收该 Agent 的终端。清理未确认时保留记录，不释放进程归属。原生终端预设是空组合，不向 Agent 注入模型、工具、历史或审批能力。 |
| 进程后端 | 本包的可选 `node-pty` 适配、`NativeTerminalService`、输出环和确认回收。没有替换 DSH 官方内置终端或终端控制器。 |
| 客户端注册 | 只有 `main` 和该会话终端视图。旧的共享清单、右栏标签、只读观察、跨会话接管和自定义启动控件源码不是当前入口。 |
| 打包 | 可公开 npm 发布；只交付 `package.json`、`THIRD_PARTY_NOTICES.md`、`README.md`、`LICENSE`、`cordis.patch.yml`、`lib/index.mjs`、`lib/client.js` 七个文件；`dsh.bundle.patch` 指向随包的 Host 插件行。正式交付只走 npm registry 与 tag 驱动的 Actions 发布 workflow；不替换官方 Chat 或内置终端。 |

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
