# 宿主集成边界

本文记录 `@sophiadata-ai/dsh-native-cli` 在已安装的 DSH **0.3.0-rc.4** Desktop Web composition 中实际使用的公开面、与宿主既有终端能力的关系，以及尚未交付的壳层范围。事实依据是运行时 Client/Host Service 与 Slots 检索、已安装包的 `README.md`/`src/client/service.ts`，以及本包的探针和回归；不是完整官方插件目录，也不表示已安装或发布本包。所核的官方 Desktop 插件面提供的是 Web UI 扩展；`dsh-desktop-host` 是桌面应用的私有 Node-mode Host，并未导出 BrowserWindow/多窗口注册 API。

## Client 公开面与本包使用

| 宿主公开面 | 实际契约 | 本包如何使用 |
| --- | --- | --- |
| `slots.register` 的 root-scoped `main` keyed slot、`sidebar.panellist` 与 `ctx.layout.selectPanel` | `dsh-client-ui-layout` 文档与运行时 Slots 明确：所有全局面板占 `main`；`conversation` 保留给内置会话；同一字符串 id 配置 `sidebar.panellist` 图标与标签后，左侧栏按钮会选中对应 `main` 面板。 | 注册 `native-cli` 全局工作区与同名侧栏入口“原生 CLI”；不替换 `conversation`、不遮蔽任何已有面板，也不编辑侧栏 DOM。终端可直接占满中央主画布。全局面板是 root-scoped，没有 sessionId owner prop；主组件读取公开 `useSessions` 行的 `retainedBy.mainView` 标记来绑定 Workspace 当前主视图会话，也可以从下拉框临时覆盖关联目标而不改宿主会话。选择未存活的持久会话时 Host 会拒绝，界面原样报错，不暗中改用其他会话。 |
| `slots.register` 的 `conversation.hero.options`（新会话空白页） | `dsh-client-ui-conversation` 的 Hero 在真实空白会话时渲染右侧紧凑选项列表；传入 `sessionId` 与 `useSessions`。这是官方为“新会话选项”保留的位置，已有执行环境和 worktree 控件使用它。 | 默认“不创建”；下拉可选 Claude、Codex 或 Agy。只有用户在新建会话页明确选定后才为该精确 `sessionId` 调原生 `launch`，成功进入中央 `main` 工作区；不会因挂载、首条消息或打开其他会话自动启动。选定前的只读刷新失败不能否决用户选择，仍由 Host 的实际 `launch` 接受或拒绝并裁决，只有 Host 确认已创建才切入主区。若该会话已有终端，清单只显示“Claude · 运行中 →”之类实况和打开按钮，不重复 launch；非空白会话不渲染。选定后的 Host 进程不属于这个临时 UI 视图，视图释放不关闭终端。侧栏“原生 CLI”是回到已有工作区的快捷方式，不是创建入口。 |
| `slots.register` 的 `sidebar.right.pane.tab` | 右侧栏每个标签的 session-scoped 内容，携带 `nativeSessionId`；tab 标题在 `.title` 槽注册。 | 注册实验性的原生 CLI 标签，按传入的真实会话创建控制器；租约属于标签，不属于单次折叠。 |
| `sidebarRightTabs.register` / `sidebarRight.openTab` | 标签类型注册表；已注册 kind 可被右侧栏指南打开，页面显示由右侧栏控制器负责。 | 用 `sidebarRightTabs.register` 以 `native-cli-terminal` 注册页面，提供 Claude、Codex、Agy 的本会话入口；不替换内置 Chat 或其他终端。跳回原会话后由 `sidebarRight.openTab` 显示它。 |
| `uiWorkspace.openSession(target)` | 选择一个已知 Session 并显示其 Conversation；当前实现同步返回 `void`。 | 只读清单的“转到所属会话”将原始 `row.sessionId` 交给它，不直接写会话选择状态。也兼容返回 thenable 的实现：只有成功后才安排目标右栏显示，同步抛错或异步拒绝都把错误显示在清单内。 |
| `sidebarRight.mounted.getSnapshot()` | 当前屏幕上的 Session 的可观察快照；全局面板替代会话时可为空。 | 仅在值等于目标 Session 时再调用页面打开；捕获同步异常并有限重试，用户切走后不抢导航。 |
| `sidebarRight.openTab(kind, options?)` | 官方右侧栏页面打开、揭示/聚焦或展开；命令作用于当前屏幕 Session 的 adopted store，不存在/未就绪时抛错。 | 在目标 Session 就绪后显示 `native-cli-terminal`，不写私有布局存储，不调用终端控制。该服务按可选能力取得，缺失时保留导航但不调度。 |

右侧栏布局仍由官方插件拥有，按 Session 分开持久化；原有右栏标签保留作兼容入口，中央 `main` 工作区是新会话选择 CLI 后进入的界面。它仍复用官方按钮、主题 token、会话列表与 Slot；没有独立 BrowserWindow、自建会话选择存储或另一套授权。主工作区随公开 `mainView` 租赁识别当前会话；下拉覆盖只属于该次挂载，切回主画布后重新跟随当前会话。折叠内容、切换关联会话与标签/租约释放以实际挂载、宿主进程和生命周期回归为准。

## Host 公开面与本包关系

| 宿主公开面 | 运行中能力的含义 | 与本包的关系 |
| --- | --- | --- |
| Gateway RPC 与 `remoteAccess` | Gateway 在方法执行前按调用 principal、action 和资源做部署策略裁决；owner 隐式获准，非 owner 取决于部署策略。 | 本包通过真实 Gateway 的 `nativeTerminals/list/launch/input/resize/close/stream` 工作，不替换授权策略。`list({})` 可返回获准的全局归属；`stream`、`input` 分别按 action 经过 `remoteAccess`，放行后服务校验原始 session/terminal 与实时 Agent 的 `liveOwner` 关系，不区分调用者身份。真实内存探针验证只获 list 放行的 guest 请求 stream 被拒；另已验证获 list+stream 放行但未获 input 的 guest 请求写入也返回 `remote-access/denied`、合成 PTY 写入为空。若部署策略也明确允许它 stream/input，其可观察/写入该终端。非 owner 边界是部署策略，不是本服务独立的 owner-only 隔离；UI 接管输入不新增或继承 Gateway 权限。 |
| `agents` / `typert` | 宿主 Agent 与 Remote schema/方法与插件注册的接线。 | Host 侧包入口注入它们，注册自己的 `NativeTerminalService`；不修改安装目录或宿主源码。 |
| `terminals` | 官方进程内可替换 PTY 后端注册、按精确 Agent 的 spawn/read/send/signal/kill。 | **本包未复用**这项服务。原生 CLI 实验走自己的 `NativeTerminalService`、PTY 适配和输出环，独立管理双会话归属与清理确认。 |
| `terminalController` | 官方内置终端的内建会话工作台：按 Session/Agent 的列表、创建、attach/watch/retain、关闭与交还等 Remote。 | **本包未接入或替换**官方内置终端；运行时 Slots 中仍可见其独立的 `@deepseek-ai/dsh-client-ui-sidebar-terminal` 注册。不能把本包的共享清单当成内置终端清单。 |
| `cliAccounts` / `upstreamSkills` / `claudeCodeMods` | Host 中与 CLI 应用集成、账户界面或能力注册相关的公开服务。 | 原生 CLI 页面目前只以本地 preset 启动 Claude/Codex/Agy；不读取或修改这些账户注册，也不宣称完成这些 CLI 的官方插件替代。 |

## 对“共享桌面管理壳”的约束

- 当前交付是 **DSH Web 主内容区中的原生 CLI 工作区 + 宿主全局只读归属清单 + 其他归属终端的只读观察/显式接管输入 + 回原会话的原生终端显示**。主工作区通过官方 `main` 与 `sidebar.panellist` 注册；旧右栏标签仍保留，不是主界面。它利用真实宿主公开面，但没有独立多窗口壳、安装器或发布渠道。
- “只读观察”把原始 sessionId/terminalId 交给现有 `nativeTerminals/stream`，在当前清单内以独立只读 xterm 展示回放/增量。它只暴露 `list/stream/readOutput/refresh/dispose`，不给予 launch/input/resize/close；停止或卸载释放自己的订阅，不关闭原会话终端。
- “接管输入”是用户显式选择的独立租约 `nativeInputControlState`，冻结接口仅含显示、`input`、`resumeInput`、刷新/释放；内部传输只有 `list/stream/input`，且列表固定到原 sessionId+terminalId。它不会调用 launch、resize 或 close，也不在清单更新到新 terminalId 后跟随。退出接管只释放本视图，终端继续运行；原会话仍有输入入口，界面提示不能保证独占控制。真实 Gateway/Client 的内存合成探针验证了实际 `input` Remote 写入合成 PTY；隔离真实 DSH Web 的 owner 环境也实测显式接管后只发送纯文本、真实 Claude TUI 回显、退出仍同 PID、导航回原会话并由拥有者关闭。输出框随 xterm 完整网格增高，实测底部回声行直接位于可视边界内；更宽终端的横向滚动体验与完整响应式视觉验收仍未覆盖。该功能测试不等同于完整桌面管理工作台，非 owner 输入放行/拒绝的真实浏览器证据仍缺，详见 `verification.md`。
- “转到所属会话”只是官方会话导航与原生终端标签显示；它不向其他会话发送 launch/input/resize/close。获得全局 `list` 权限不等于获得 stream 或终端写权限，Gateway 按实际动作裁决；`liveOwner` 校验对象归属和实时性，不区分 owner/guest。若要求即使部署允许非 owner stream 或写也必须拒绝，需要另行加入按调用者身份的授权，不能把当前部署策略边界当成产品级 owner-only 保证。
- 若要实现清单内更广泛的写入/启停其他会话终端、独占输入租约或统一替代内置终端，需要另行设计并验证全局控制的授权、生命周期、输入冲突与状态隔离，不能仅凭现有 `list({})`、`stream` 或把 `sessionId` 换成 `terminalId` 推导。对终端的显式文本接管不等同于完整控制、完整共享桌面壳或官方 CLI 插件替代。

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
