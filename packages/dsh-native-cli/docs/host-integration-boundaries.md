# 宿主集成边界

本文记录 `@sophiadata-ai/dsh-native-cli` 在 DSH **0.3.0-rc.4** Desktop Web composition 中使用的公开面、与宿主既有终端能力的关系和交付边界。事实依据是已安装包的 `README.md`、类型声明与 Client/Host 实现，以及本包回归；不表示本包已安装到主 Desktop 或已发布。

## Client 公开面与本包使用

| 宿主公开面 | 实际契约 | 本包如何使用 |
| --- | --- | --- |
| `slots.register` 的 root-scoped `main` keyed slot、`ctx.layout.selectPanel` 与 `layout.panelInfo` | 全局面板占 `main`；`selectPanel(null)` 显示 Conversation，不改变当前 Session。`panelInfo` 是可订阅的当前面板快照。 | 注册 `native-cli` 主面板承载全宽终端，但**不注册** `sidebar.panellist`：左侧没有常驻“原生 CLI”入口。主槽不携带 sessionId；通过公开 `useSessions` 的 `mainView` 选中所属会话。内部 `session-cli-mode.js` 只在当前会话拥有 Host 终端时选中该主面板，当前会话没有终端且清单已确认时选回 Conversation；不抢占用户打开的其他全局面板。 |
| `sessions.list` (`ctx.sessions`) | 公开的会话目录快照，含当前主机视图持有的 `retainedBy.mainView`。 | 只读识别当前主视图会话与清单会话；不创建会话、不把列表第一项当作当前会话，也不保存独立的会话选择。客户端清单额外声明依赖 `@deepseek-ai/dsh-api-session-controller` 并注入 `sessions`。 |
| `slots.register` 的 `conversation.hero.options`（新会话空白页） | Hero 在真实空白会话时传入 `sessionId` 与 `useSessions`，这是官方新会话选项位置。 | 主创建入口：默认“不创建”，可选 Claude、Codex、Agy。只对用户明确选择的精确 `sessionId` 调 Host `launch`；成功时将该会话临时登记为待清单确认的归属并显示其主画布终端，不切到其他会话。若已有该会话终端则只打开，不重复启动；非空白会话不渲染。 |
| `slots.register` 的 `sidebar.right.pane.tab` 与 `sidebarRightTabs.register` | 右侧栏标签按 Session 作用域提供租约；指南由右侧栏控制器管理。 | 保留按会话注册的旧右栏兼容面板及其本会话 preset 控制，作用域随官方 tab 的 sessionId；它不同于被移除的全局常驻入口，也不是主界面。注册本身不启动终端。 |
| `uiWorkspace.openSession(target)`、`sidebarRight.mounted`、`sidebarRight.openTab(kind, options?)` | 官方导航与会话作用域右栏控制器；全局面板占主区时 mounted 可为空。 | 清单的“转到所属会话”只把原始 `row.sessionId` 交官方导航；等目标确在当前屏幕后再显式打开已注册标签。失败在清单内显示，不回滚导航，不自动启动/关闭/调整尺寸或输入。 |

集成面仍是官方 Slot、按钮、主题 token、会话目录与布局控制器，没有独立 BrowserWindow、自建会话选择存储或修改宿主源码。root-scoped `main` 没有 sessionId prop，因此归属由公开会话 marker、Host 清单和布局的可观察快照共同裁决；它不是官方原生的“每会话主面板”。主画布没有额外启动按钮，页脚与工具栏只操作当前会话自己的终端。

## Host 公开面与本包关系

| 宿主公开面 | 运行中能力的含义 | 与本包的关系 |
| --- | --- | --- |
| Gateway RPC 与 `remoteAccess` | Gateway 在方法执行前按调用 principal、action、资源做部署策略裁决；owner 隐式获准，非 owner 取决于部署策略。 | 本包使用自己的 `nativeTerminals/list/launch/input/resize/close/stream`，不替换授权。`list({})` 可返回获准的全局归属；`stream`、`input` 分别按 action 放行后，服务校验原始 session/terminal 与实时 Agent 的 `liveOwner` 关系，不区分调用者身份。非 owner 边界是部署策略，不是产品级 owner-only 保证。 |
| `agents` / `typert` / `agent/disposed` | 宿主 Agent、Remote 注册及 Agent 实例释放事件。 | Host 侧包入口注册自己的 `NativeTerminalService`；owner 绑定到具体 Agent 实例和 sessionId。Agent 释放时清理它的终端，清理未确认则保留记录。 |
| `terminals` | 官方进程内可替换 PTY 后端及按精确 Agent 的终端控制。 | **未复用或替换**；实验走自己的 PTY 适配、`NativeTerminalService`、输出环和确认回收。 |
| `terminalController` | 官方内置终端工作台及其 Remote。 | **未接入或替换**；不能把本包清单当作内置终端清单。 |
| `cliAccounts` / `upstreamSkills` / `claudeCodeMods` | Host 中 CLI 应用集成、账户或能力注册。 | 原生页面以本地 preset 启动 Claude/Codex/Agy，不读取或修改这些账户注册，不宣称替代官方 CLI 插件。 |

## 观察、接管与发布边界

- **只读观察**把原始 `sessionId`/`terminalId` 交给 `nativeTerminals/stream`，以独立只读 xterm 显示回放/增量。门面不暴露 launch/input/resize/close；停止或卸载只释放自己的订阅，不关闭原终端。
- **显式接管输入**是单独的固定目标租约，只允许文本写入并带确认/暂停/恢复；不能 launch、resize 或 close，也不会跟随被替换的 terminalId。原会话仍保留自己的输入入口。
- 原生 CLI 终端只在自己的会话显示与交互；切会话或右栏标签不会自动启动、关闭或调整别会话终端。`launch` 的 Host 归属校验仍绑定当前真实会话，不因 UI 切换而换目标。
- 本包是 `private: true` 的实验性插件交付：未正式发包、未安装主 Desktop、未替换官方内置终端或 Chat，也没有独立多窗口/安装器。真实浏览器中的新会话切换流程未被本次纯代码/CI 验证替代；详细断言和未测范围见 [验证说明](verification.md)。

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
