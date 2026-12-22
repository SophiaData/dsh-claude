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

- 子包 `vitest run` 覆盖 21 个文件、105 条回归，`tsc --noEmit` 与正式 Host/Client 的 `node --check` 通过。包含实时字节流、订阅/释放、输入与尺寸确认、退出/清理、清单最新请求独占发布、不可见状态不轮询、严格 React 挂载、官方导航/有限显示重试，以及只读观察门面无控制方法/只触发 list-stream/关闭时停流和观察区输出隔离。新增核心回归验证接管门面固定目标、无 launch/resize/close/主面板动作、失败写暂停并显式恢复、不跟随替换 terminalId；React 回归验证只有点击接管后才向原行发送文本，退出不触达原终端关闭。以上 UI/核心单元测试使用模拟传输；测试不使用真实凭据。
- 三平台 GitHub Actions 运行根生成物检查和原生包回归：离线安装子包依赖，执行类型、单测与独立进程回归，并上传测试证据。
- 真实 Cordis Service 探针覆盖双 Agent/终端映射、越界终端 ID 的写入拒绝、确认关闭后的逐条移除、未确认清理保留原归属。离线官方 Gateway/Client 探针用合成 Agent/PTY 验证两条非空归属行的严格解码、未授权 guest 被 Gateway 拒绝且错误不含终端 UUID、只有部署策略放行后才返回清单。真实 `Gateway.stream` 的场景中，测试策略按 action 裁决：只获 `nativeTerminals/list` 放行的 guest 已从清单拿到真实 terminalId，但请求 stream 仍收到 `remote-access/denied`，拒绝错误不含终端 UUID 或已写入的合成输出；部署策略明确再放行 `nativeTerminals/stream` 后，guest 才收到 `ready` 与该输出的真实回放字节。非 owner 能否观察由部署策略决定，服务 `liveOwner` 不按调用者身份做孤立隔离。这些是真实 Gateway/Client 的内存合成探针，不是认证 HTTP/Desktop 或真实浏览器非 owner 的实测。
- 同一内存探针额外加载实际 `nativeInputControlState`：用真实 Client Remote 的 `list`/`input`、真实 `Gateway.stream` 给固定原行建立租约，确认门面无 launch/resize/close，真实 `input` 只将指定文本写入该合成 PTY 的记录数组一次；释放租约后该终端仍为 `running`。它验证控制核心到真实 Gateway/Client/Service 的接线与输入写入，不启动真实 CLI，也不替代浏览器 UI 验收。
- 写权限边界另有真实 Gateway 负例：测试策略已允许同一 guest 的 `nativeTerminals/list` 与 `nativeTerminals/stream`，它也已知道真实 terminalId；请求 `nativeTerminals/input` 仍得到 `remote-access/denied`，错误不含终端 ID 或待写文本，合成 PTY 的写入记录保持为空。随后只测试 owner 控制租约写入一次。该结果证明这三个 action 分别授权，观察权限不能推出写入权限；若部署明确再允许非 owner input，服务现有 liveOwner 不按调用者身份拦截，该策略边界仍如上所述。
- 已有隔离 Windows DSH Web 验收真实启动 Claude、Codex、Agy、读取首屏、清单、只读观察和关闭回收；真实 Claude 运行中，B 的自有终端仍是当前会话不存在但可观察到 A 的实际 TUI，停止/重连不影响原 PID，也可回原会话并显示既有终端。观察区复用 xterm 的只读画面（`disableStdin`、不接 `onData`，隐藏辅助 textarea 不参与 Tab 顺序），观察状态不渲染终端输入控件。
- **接管输入在本提交的真实浏览器端到端结果未确认**：隔离 Web 加载本提交正式包后，一次真实 Claude 启动（PID 47340）确曾渲染首屏 `Claude Code v2.1.351`，但切到另一会话时标签视口变为 0，流程在进入观察/接管前停止。后续全新 EgoLite 任务多次成功启动真实 Claude、清单显示运行 PID 并启用接管控件，面板经纯 CSS transitions `finish()` 后位于宽1379视口内；然而即使页面 visible/focus、等待21秒、xterm存在28行，行内容持续为空，无法确认首屏或实际文本回声。因而没有实际输入回声、接管中退出后同 PID 存活或该路径真关闭的浏览器证据；这些失败流程没有发送任何 CLI 输入。本项由上述本地核心/React回归、真实 Gateway/Client/Service 内存合成PTY探针与CI覆盖，仍不列为真实浏览器端到端通过；先前启动首屏/只读观察不作为接管输入可用性的证明。该临时包从未安装到用户Desktop。

## 不在当前交付

- 清单可在用户显式接管后向其他归属运行中终端发送文本/回车；这不是独占控制，原会话仍可输入。未交付在清单内启动、调整尺寸或关闭其他会话终端、raw 按键直通、命令重放或批量启停；这些管理操作仍须回到原会话。没有独立窗口壳、安装器、发布或自动合并。
- 真实网页未同时运行两个 live 终端验证当前与其他的两行同屏；未对 Mac/Linux 做真实 PTY 验证；未验证生产 Desktop 安装、真实浏览器中的非 owner 拒绝警示、登录/多轮模型任务、物理窗口切换动效或完整像素级视觉审阅。
- 历史测试副作用披露保留：早先候选的一个 raw 输入回归曾因行残留误发按键并触发真实模型回复；当前接管路径的真实验收在切到另一会话/取得可确认接管画面阶段停止，没有实际发送 CLI 文本/Enter 或模型消息；接管 UI 交互由模拟传输回归覆盖，输入控制核心另经真实 Gateway/Client 的内存合成 PTY 探针验证。

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
