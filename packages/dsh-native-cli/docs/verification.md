# 验证与交付范围

`@sophiadata-ai/dsh-native-cli` 是载入 DSH Web 的实验性原生 CLI 侧栏插件。它不替代 Chat，不是独立桌面应用或安装包，也不等于完整的共享桌面管理壳。

## 当前包含

- **原生 CLI PTY**：Host 通过可选 `node-pty` 绑定启动本机 Claude Code、Codex、Agy；正常退出与显式关闭分别保留退出事实和回收证据，只有完成回收确认后才释放归属。默认确认检查所跟踪的公开 PID 不再存在，不声称覆盖整棵后代树或端口释放。交互运行时只对 Windows 启用；Mac/Linux 不在真机支持声明内。
- **单会话终端面板**：经官方 `sidebar.right.pane.tab` 注册，每个 DSH 会话持有自己的稳定租约。xterm 只读画面显示实际输出；输入由面板显式发送，raw 按键直通和尺寸适配保持各自确认状态。折叠隐藏内容不丢弃运行中的终端。
- **共享只读清单**：Host 在已授权的全局 `nativeTerminals/list({})` 结果中投影原始归属 `sessionId` 与 `terminalId`；Client 只读展示 preset、PID、状态、退出码、网格和目录。刷新读取失败保留旧行并标明是上次结果；空结果失败不再显示当前空态；未确认或已退出但尚未回收的行保留归属。清单没有终端控制方法。
- **只读观察其他归属终端**：`nativeObserverState` 复用终端的输出解析/有界回放，但冻结门面只暴露 `getSnapshot/subscribe/readOutput/refresh/dispose`，传给解析器的传输适配器仅有 `list/stream`。其他归属行点击“只读观察”后，以原始 `sessionId`/`terminalId` 调用现有 `nativeTerminals/stream`，在独立只读 xterm 区域显示实时画面；不提供 launch/input/resize/close，Gateway 仍分别裁决读取与写入权限。停止观察、切走或卸载只释放观察订阅，不关闭或修改宿主终端；同一对象的 StrictMode 生命周期以新租约重建。
- **显式接管其他归属终端的输入**：只在真实观察流就绪时显示“接管输入”。`nativeInputControlState({transport,row})` 是与只读门面分开的租约，冻结接口只有 `getSnapshot/subscribe/readOutput/refresh/input/resumeInput/dispose`，内部传输只暴露 `list/stream/input`；没有 launch、resize、close。选择后“发送并回车”/只发送文本/输入框回车把文本发给原始 `sessionId`+`terminalId`，失败写入进入输入暂停，须有读数确认同一终端仍运行的显式检查才恢复；发送恢复前不排队旧输入。传输清单固定到原行身份，若同一会话换成新 terminalId 不会跟去控制；只读观察也使用同一固定过滤。原会话仍保留自己的输入入口，不能保证独占控制，界面明确提醒勿同时键入。退出接管只释放本视图并回到只读观察，不关闭或终止终端。
- **返回所属会话**：其他归属行的“转到所属会话”经官方 `uiWorkspace.openSession(row.sessionId)` 导航；等待官方 `sidebarRight.mounted` 确认目标后调用 `openTab('native-cli-terminal')` 显示目标会话已有或新建的原生终端标签。显示调用失败不回滚导航，不自动启动、关闭、调整尺寸或向终端输入。当前会话行没有该按钮。
- **权限**：Gateway 仍执行已部署的 `remoteAccess` 策略；owner 隐式获准，非 owner 只有部署策略允许该全局 action 时才能读取清单。本包不新增全局授权，也不声称在允许策略之外另加 owner-only 限制。`input`/`resize`/`close` 继续按实时会话归属校验。

## 自动与隔离验证

- 子包 `vitest run` 覆盖 22 个文件、109 条回归，`tsc --noEmit` 与正式 Host/Client 的 `node --check` 通过。包含实时字节流、订阅/释放、输入与尺寸确认、退出/清理、清单最新请求独占发布、不可见状态不轮询、严格 React 挂载、官方导航/有限显示重试，以及只读观察门面无控制方法/只触发 list-stream/关闭时停流和观察区输出隔离。核心回归验证接管门面固定目标、无 launch/resize/close/主面板动作、失败写暂停并显式恢复、不跟随替换 terminalId；React 回归验证只有点击接管后才向原行发送文本，退出不触达原终端关闭。主画布回归验证官方 main/侧栏注册、默认选择公开 `mainView` 租赁指向的会话而不是列表首项、显式覆盖与点击才启动、空会话不启动；未使用真实凭据，主画布传输为模拟。
- 三平台 GitHub Actions 运行根生成物检查和原生包回归：离线安装子包依赖，执行类型、单测与独立进程回归，并上传测试证据。
- 真实 Cordis Service 探针覆盖双 Agent/终端映射、越界终端 ID 的写入拒绝、确认关闭后的逐条移除、未确认清理保留原归属。离线官方 Gateway/Client 探针用合成 Agent/PTY 验证两条非空归属行的严格解码、未授权 guest 被 Gateway 拒绝且错误不含终端 UUID、只有部署策略放行后才返回清单。真实 `Gateway.stream` 的场景中，测试策略按 action 裁决：只获 `nativeTerminals/list` 放行的 guest 已从清单拿到真实 terminalId，但请求 stream 仍收到 `remote-access/denied`，拒绝错误不含终端 UUID 或已写入的合成输出；部署策略明确再放行 `nativeTerminals/stream` 后，guest 才收到 `ready` 与该输出的真实回放字节。非 owner 能否观察由部署策略决定，服务 `liveOwner` 不按调用者身份做孤立隔离。这些是真实 Gateway/Client 的内存合成探针，不是认证 HTTP/Desktop 或真实浏览器非 owner 的实测。
- 同一内存探针额外加载实际 `nativeInputControlState`：用真实 Client Remote 的 `list`/`input`、真实 `Gateway.stream` 给固定原行建立租约，确认门面无 launch/resize/close，真实 `input` 只将指定文本写入该合成 PTY 的记录数组一次；释放租约后该终端仍为 `running`。它验证控制核心到真实 Gateway/Client/Service 的接线与输入写入，不启动真实 CLI，也不替代浏览器 UI 验收。
- 写权限边界另有真实 Gateway 负例：测试策略已允许同一 guest 的 `nativeTerminals/list` 与 `nativeTerminals/stream`，它也已知道真实 terminalId；请求 `nativeTerminals/input` 仍得到 `remote-access/denied`，错误不含终端 ID 或待写文本，合成 PTY 的写入记录保持为空。随后只测试 owner 控制租约写入一次。该结果证明这三个 action 分别授权，观察权限不能推出写入权限；若部署明确再允许非 owner input，服务现有 liveOwner 不按调用者身份拦截，该策略边界仍如上所述。
- 已有隔离 Windows DSH Web 验收真实启动 Claude、Codex、Agy、读取首屏、清单、只读观察和关闭回收；真实 Claude 运行中，B 的自有终端仍是当前会话不存在但可观察到 A 的实际 TUI，停止/重连不影响原 PID，也可回原会话并显示既有终端。观察区复用 xterm 的只读画面（`disableStdin`、不接 `onData`，隐藏辅助 textarea 不参与 Tab 顺序），观察状态不渲染终端输入控件。
- **接管输入已在隔离真实 DSH Web 浏览器完成端到端验证**（仅 owner 测试策略，scratch 正式产物）：在会话 A 的真实终端点击启动 Claude，真实 PID **71616** 运行并显示 `Claude Code v2.1.351` 首屏。切到会话 B（自有终端为“当前会话不存在”）后，共享清单把同一 PID 显示为“其他已归属会话”；点击“只读观察”读到实际 TUI，再点击“接管输入”显示警告并启用输入框。在真实输入控件填入 `layout334-final-echo`，点击**“只发送文本（不追加回车）”**后，xterm 实际行出现 `❯ layout334-final-echo`（草稿清空，无错误/暂停提示），没有发送 Enter 或模型消息。点击“退出接管，返回只读观察”后输入控件消失、只读画面仍含该回声，进程仍只有 PID 71616；点击“转到所属会话”回到 A，当前行仍是同一 PID，拥有者 xterm 同样保留该回声。最后在该拥有者视图点击“关闭终端进程”，显示“终端已关闭（退出码未确认）”，清单行/观察清空且 PowerShell CIM `claude.exe=0`。测试 EgoLite 任务已关闭，scratch 服务器已停，未安装到主 Desktop。
- **终端输出不固定高度裁切**：输出外层由固定 `40vh`/最小高度改为随 xterm 确认网格自动增高（`height:auto`、无 `max-height`、`overflow:auto` 仅用于比窗格更宽的列）。真实 Chromium 窗口 `1446×832`、100×28 网格实测：外层 `626×493`，`clientHeight=scrollHeight=488`、`scrollTop=0`，xterm 高476px；28 行中最后的 `auto mode on (shift+tab to cycle)` 行以及接管输入后的 `❯ layout334-final-echo` 行都在外层可视边界内，完整 TUI 从图标到回声同屏可见，未用脚本滚动容器。退出接管回只读后同样 `clientHeight=scrollHeight=488`、`scrollTop=0`、回声仍在可视边界内。该布局不提供内层纵向滚动；内容随整页滚动。100 列比当前626px窗格更宽，外层 `scrollWidth721`、水平可滚动；未做普通横向拖动或全尺寸响应式像素验收。
- **真实主画布接入**：已安装 DSH 0.3.0-rc.4 的运行时 `Slots.listSubTree('main')`、`sidebar.panellist`、`dsh-client-ui-layout/README.md` 与 Workspace 导航源码确认公开的 root-scoped `main` 全局面板及同名侧栏入口；导航用 `retain(..., {source:'mainView'})`，Session 列表把来源计数作为公开 `retainedBy` 行字段。本包注册 `native-cli`：读取 `useSessions` 行中 `retainedBy.mainView > 0` 的会话，不能猜列表第一项。隔离真实 DSH Web（scratch `DSH_HOME`，正式 Client）点击左侧“原生 CLI”后，`main[data-native-cli-main]` 位于 `x=280, width=1166, height=832` 的中央主内容区而非右栏；当时真实主视图 `default-workspace` 默认选中。随后在官方左侧点选 `Native CLI workspace`（会话主区显示 Conversation），再点“原生 CLI”，下拉自动切到该会话；点击 Claude 后真实 PID **51496** 运行，状态“原生终端运行中”，xterm 100×28 显示 `Claude Code v2.1.351`、末行 `auto mode on (shift+tab to cycle)`。未发送 Enter，关闭后 CIM `claude.exe=0`。
- **主画布直传输入**：在上述 PID **51496** 的真实主画布点击“按键直传：关”变为“开”，焦点落到输入框；实际键盘输入字面量 `main337-echo`（不含 Enter）。1.1秒后 xterm 7 个非空行中原样出现 `❯ main337-echo`，`inputPaused=false`，PID 仍为51496，状态“原生终端运行中”。直传开启的提示条同时可见，输出外层 `clientHeight=scrollHeight=629`、`scrollTop=0`，全部7个非空行含该草稿与末行都在外层可视边界内；主区 `clientWidth=scrollWidth=1166`、`clientHeight=scrollHeight=949`，未用脚本滚动容器。实拍确认选中的会话为 `Native CLI workspace`、直传为开、草稿仍在 Claude 输入行中。随后用主画布“关闭终端进程”得到“终端已关闭（退出码未确认）”，CIM `claude.exe=0`，临时服务已停。没有按 Enter，没有提交模型消息。
- 主画布由 root-scoped `main` 槽承载，**不携带 Session owner prop**。默认读取公开 `mainView` 标记；若列表没有该标记才回退首个真实会话，无会话时显示空态且不会调用启动。用户可临时用“关联会话”下拉覆盖目标，不改宿主会话；选到尚未存活的持久会话时 Host 拒绝并原样显示“原生终端必须关联当前存在的真实 Host 会话”，不偷换目标。真实浏览器已测上述自动绑定、直传字面键、可见草稿与关闭；普通整行 Enter 提交、Ctrl+Enter 换行、输入法组合、输入失败暂停/恢复继续沿用共享组件模拟回归及此前右栏真机证据，未在主画布单独复测。未实现经 `uiWorkspace.openSession` 激活另一会话后自动回主画布；此前虚拟深色样稿不等于本次真实实现，实际主画布继承宿主主题 token，终端保持深色。

## 不在当前交付

- 清单可在用户显式接管后向其他归属运行中终端发送文本/回车；这不是独占控制，原会话仍可输入。未交付在清单内启动、调整尺寸或关闭其他会话终端、raw 按键直通、命令重放或批量启停；这些管理操作仍须回到原会话。没有独立窗口壳、安装器、发布或自动合并。
- 真实网页未同时运行两个 live 终端验证当前与其他的两行同屏；未对 Mac/Linux 做真实 PTY 验证；未验证生产 Desktop 安装、真实浏览器中的非 owner 拒绝警示、非 owner 实际放行 input、登录/多轮模型任务或物理窗口切换动效。已核对真实控件的截图与纵向回声可见性；未做完整像素级/响应式审阅，横向滚动体验未在实机验证。
- 历史测试副作用披露保留：早先候选的一个 raw 输入回归曾因行残留误发按键并触发真实模型回复；本次真实浏览器接管验收只发送纯文本标记 `layout334-final-echo`，未追加回车、未提交模型消息。真实浏览器 UI 的成功路径（显式接管→只发送文本→真实回声→退出仍同 PID→回原会话→真关闭）已测；输入失败暂停/显式恢复的失败路径仍仅由本地模拟传输核心/React回归覆盖，不是本次真机实测。

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
