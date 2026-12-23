# 验证与交付范围

`@sophiadata-ai/dsh-native-cli` 是载入 DSH Web 的实验性原生 CLI 插件。用户在**新建空白会话**时选择 Claude、Codex 或 Agy，该会话才拥有并显示自己的原生终端；不替代 Chat，不是独立桌面应用或安装包。

## 当前包含

- **会话创建入口**：新建空白会话时通过官方 `conversation.hero.options` 显示“不创建 / Claude / Codex / Agy”。默认不创建，只有用户明确选定后，才对界面传入的精确 `sessionId` 调 Host `launch`；已有该会话终端时只显示打开入口，不重复启动。主画布没有创建 preset；原有按会话注册的右栏兼容标签保留自己的 preset 控制，可操作该会话已有终端。没有左侧“原生 CLI”常驻入口。
- **会话归属显示**：`session-cli-mode.js` 只读取公开 `useSessions`/`sessions.list` 的 `retainedBy.mainView` 选中会话，不猜测列表第一项，也不提供跨会话下拉。只有该会话在 Host 清单中有原生终端行（或新启动刚获成功、正在等待清单确认）时才进入中央 `main` 原生终端；真实会话切换时重新读取公开 Host 清单再采用当前会话的终端，避免陈旧行隐藏它或保留旧会话的视图。终端消失、用户关闭或切到没有 CLI 的会话时回 Conversation。其他全局面板不会被抢占；切回有 CLI 的会话由其真实主视图会话和终端归属重新显示该会话的终端。
- **原生 PTY 与资源**：Host 通过可选 `node-pty` 绑定启动本机 Claude Code、Codex、Agy；正常退出和显式关闭分别保留退出与回收证据，只有确认回收后才释放归属。默认检查公开 PID 不再存在，不声称覆盖全部后代树或端口释放。交互运行时只对 Windows 声明接好；Mac/Linux 不在真机支持声明内。Host 的 `agent/disposed` 回收该 Agent 实例拥有的终端，设备回收未确认时保留记录。
- **终端交互**：xterm 只读显示实际输出，输入由输入框/显式直传路径发送；raw 按键直通、尺寸适配、失败暂停/恢复与回收各自确认。主画布为固定视口，只有内层输出区滚动；右栏兼容标签按会话独立持有租约，作用于该标签所属的真实会话。
- **共享清单、观察与接管**：已授权 `nativeTerminals/list({})` 的全局清单只读展示原始 `sessionId`/`terminalId`、preset、PID、状态、退出码、网格和目录。`nativeObserverState` 只提供回放读取，`nativeInputControlState` 只在用户显式接管后对固定行发送文本；两者都不 launch、不 resize、不 close。属于其他会话的行可由用户“转到所属会话”，再查看原会话自己的终端。Gateway `remoteAccess` 仍逐 action 裁决，不把 list 权限当作 stream/input 权限。

## 自动验证与边界

- `test/session-cli-mode.test.ts` 覆盖公开 `mainView` 会话识别、只跟当前会话切换、不猜首项、不抢其他全局面板、Host 清单确认终端消失后返回 Conversation、清单未就绪不误关、启动成功到清单到达之间的临时归属不转移给其他会话、失败读取后不假装消失，以及 dispose 后停止跟随。`test/main-workspace.test.ts` 覆盖无 `sidebar.panellist`、无跨会话下拉/启动预设、只绑定当前会话标题与终端、无主会话时不渲染、租约代理退休安全；`test/new-session-cli.test.ts` 覆盖选择、握手 unknown、失败不重试、已有终端复用与迟到响应。
- CI 的 Ubuntu Node 22/24、Windows Node 22 三个原生矩阵执行类型检查、逐文件隔离进程回归、精确包校验、生成物原始字节比对及 Windows 真实 tarball 安装烟测。三平台依赖用已提交锁文件冻结安装；Windows 独立生产依赖探针在 runner-temp 仅解析运行期依赖。Windows 烟测用含空格的临时目录执行真实 `npm pack` / 隔离 `npm install --ignore-scripts` 并装载安装的 Host 导出及 Client module-loader 工厂；需要访问 npm registry 解析声明的运行期依赖，不加载真实 PTY 二进制、不启动真实 CLI、不安装生产 Desktop。POSIX npm 分支静态检查，不等于 POSIX 真机烟测。
- **本次会话归属交互的验证范围**：官方会话/布局 API 的读源、纯状态协调回归、jsdom/React 接线回归、GitHub Actions 类型检查与打包烟测。本次未在真实浏览器中重新执行新会话选择→切到其他会话→切回原会话的交互，也未升级或安装 Desktop；此前针对旧全局面板的真实浏览器记录不能当作新交互的实机验收。候选状态以 PR 中最终 CI 与 drift 运行记录为准。
- 客户端生成与精确包合同沿用仓库 [生成物 CI 规则](../../docs/generated-lib-ci.md)：`lib/client.js` 必须由锁定 tsdown 从 `src/panel-mount.js` 生成，三平台新空目录原始字节与 Git blob 一致；包只含 `package.json`、`THIRD_PARTY_NOTICES.md`、`lib/index.mjs`、`lib/client.js`，完整 `exports` 键值精确匹配，原始清单重复键/Unicode 等价键会被严格拒绝。`lib/index.mjs` 仍是单独提交的 Host 生成物。

## 不在当前交付

- 本包仍为 `private: true`：不发布 npm、不安装或替换生产 Desktop、不合并 PR。实验性原生终端不等同官方内置终端、完整共享桌面管理壳、真实多窗口壳，也不保证非 owner 的实际 stream/input 放行；这些由部署策略与另行设计决定。
- 未在真实浏览器中重新验收本次会话切换、新会话选择后的新主画布视觉、响应式/滚动像素或非 owner 接管；没有本轮真实 CLI 多轮模型任务证据。历史版本的旧入口和旧真实浏览器记录不再作为当前交互验收依据。

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
