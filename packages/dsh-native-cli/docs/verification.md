# 验证与交付范围

`@sophiadata-ai/dsh-native-cli` 是载入 DSH Web 的实验性原生 CLI 侧栏插件。它不替代 Chat，不是独立桌面应用或安装包，也不等于完整的共享桌面管理壳。

## 当前包含

- **原生 CLI PTY**：Host 通过可选 `node-pty` 绑定启动本机 Claude Code、Codex、Agy；正常退出与显式关闭分别保留退出事实和回收证据，只有完成回收确认后才释放归属。默认确认检查所跟踪的公开 PID 不再存在，不声称覆盖整棵后代树或端口释放。交互运行时只对 Windows 启用；Mac/Linux 不在真机支持声明内。
- **单会话终端面板**：经官方 `sidebar.right.pane.tab` 注册，每个 DSH 会话持有自己的稳定租约。xterm 只读画面显示实际输出；输入由面板显式发送，raw 按键直通和尺寸适配保持各自确认状态。折叠隐藏内容不丢弃运行中的终端。
- **共享只读清单**：Host 在已授权的全局 `nativeTerminals/list({})` 结果中投影原始归属 `sessionId` 与 `terminalId`；Client 只读展示 preset、PID、状态、退出码、网格和目录。刷新读取失败保留旧行并标明是上次结果；空结果失败不再显示当前空态；未确认或已退出但尚未回收的行保留归属。清单没有终端控制方法。
- **只读观察其他归属终端**：`nativeObserverState` 复用终端的输出解析/有界回放，但冻结门面只暴露 `getSnapshot/subscribe/readOutput/refresh/dispose`，传给解析器的传输适配器仅有 `list/stream`。其他归属行点击“只读观察”后，以原始 `sessionId`/`terminalId` 调用现有 `nativeTerminals/stream`，在独立只读 xterm 区域显示实时画面；不提供 launch/input/resize/close，Gateway 仍分别裁决读取与写入权限。停止观察、切走或卸载只释放观察订阅，不关闭或修改宿主终端；同一对象的 StrictMode 生命周期以新租约重建。
- **返回所属会话**：其他归属行的“转到所属会话”经官方 `uiWorkspace.openSession(row.sessionId)` 导航；等待官方 `sidebarRight.mounted` 确认目标后调用 `openTab('native-cli-terminal')` 显示目标会话已有或新建的原生终端标签。显示调用失败不回滚导航，不自动启动、关闭、调整尺寸或向终端输入。当前会话行没有该按钮。
- **权限**：Gateway 仍执行已部署的 `remoteAccess` 策略；owner 隐式获准，非 owner 只有部署策略允许该全局 action 时才能读取清单。本包不新增全局授权，也不声称在允许策略之外另加 owner-only 限制。`input`/`resize`/`close` 继续按实时会话归属校验。

## 自动与隔离验证

- 子包 `vitest run` 覆盖 20 个文件、100 条回归，`tsc --noEmit` 与正式 Host/Client 的 `node --check` 通过。包含实时字节流、订阅/释放、输入与尺寸确认、退出/清理、清单最新请求独占发布、不可见状态不轮询、严格 React 挂载、官方导航/有限显示重试，以及只读观察门面无控制方法/只触发 list-stream/关闭时停流和观察区输出隔离；测试不使用真实凭据。
- 三平台 GitHub Actions 运行根生成物检查和原生包回归：离线安装子包依赖，执行类型、单测与独立进程回归，并上传测试证据。
- 真实 Cordis Service 探针覆盖双 Agent/终端映射、越界终端 ID 的写入拒绝、确认关闭后的逐条移除、未确认清理保留原归属。离线官方 Gateway/Client 探针用合成 Agent/PTY 验证两条非空归属行的严格解码、未授权 guest 被 Gateway 拒绝且错误不含终端 UUID、只有部署策略放行后才返回清单。真实 `Gateway.stream` 的场景中，测试策略按 action 裁决：只获 `nativeTerminals/list` 放行的 guest 已从清单拿到真实 terminalId，但请求 stream 仍收到 `remote-access/denied`，拒绝错误不含终端 UUID 或已写入的合成输出；部署策略明确再放行 `nativeTerminals/stream` 后，guest 才收到 `ready` 与该输出的真实回放字节。非 owner 能否观察由部署策略决定，服务 `liveOwner` 不按调用者身份做孤立隔离。这些是真实 Gateway/Client 的内存合成探针，不是认证 HTTP/Desktop 或真实浏览器非 owner 的实测。
- 在隔离的 Windows DSH Web 临时环境中验证了 Claude、Codex、Agy 真实启动、首屏、清单当前行与关闭后的进程回收；真实 Claude 运行中，另一会话上下文可用只读观察看到它的实际 TUI，停止观察不退出原进程，也可导航回原会话并显示既有终端。观察区复用 xterm 的只读画面（`disableStdin`、不接 `onData`，隐藏辅助 textarea 不参与 Tab 顺序），页面不渲染终端输入控件。自动化的导航展开曾遇 CSS 动画暂停，持久化布局落定后核对了可见几何与同一进程。该临时加载不等同于已安装到用户 Desktop。

## 不在当前交付

- 没有在清单内写入/调整尺寸/关闭其他会话终端、命令重放或批量启停；只读观察只显示输出，跨会话管理仍先回到原会话，由其终端控制器管理。没有独立窗口壳、安装器、发布或自动合并。
- 真实网页未同时运行两个 live 终端验证当前与其他的两行同屏；未对 Mac/Linux 做真实 PTY 验证；未验证生产 Desktop 安装、真实浏览器中的非 owner 拒绝警示、登录/多轮模型任务、物理窗口切换动效或完整像素级视觉审阅。
- 历史测试副作用披露保留：早先候选的一个 raw 输入回归曾因行残留误发按键并触发真实模型回复；当前验证流程没有发送 CLI 输入/Enter 或模型消息。

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
