# 验证与交付范围

`@sophiadata-ai/dsh-native-cli` 是载入 DSH Web 的实验性原生 CLI 插件。用户在**新建空白会话**时选择 Claude、Codex 或 Agy，该会话才拥有并显示自己的原生终端；不替代 Chat，不是独立桌面应用或安装包。

## 当前包含

- **唯一会话创建入口**：新建空白会话时通过官方 `conversation.hero.options` 显示“不创建 / Claude / Codex / Agy”。默认不创建，只有用户明确选定后，才对界面传入的精确 `sessionId` 调 Host `launch`；已有该会话终端时只显示打开入口，不重复启动。插件只注册 `main` 与这一 New Session 选项，不注册左侧常驻入口或任何右栏标签/指南；因此普通已有会话没有从主画布或右栏创建 CLI 的路径。
- **会话归属显示**：`session-cli-mode.js` 只读取公开 `useSessions`/`sessions.list` 的 `retainedBy.mainView` 选中会话，不猜测列表第一项，也不提供跨会话下拉。只有该会话在 Host 清单中有原生终端行（或新启动刚获成功、正在等待清单确认）时才进入中央 `main` 原生终端。切到无已知终端归属的会话或失去 `mainView` 时，旧面板立即不再显示并返回 Conversation，同时重新读取公开 Host 清单；清单仍在加载或读取失败不会挡住新会话的 Conversation，后续成功确认新会话的终端归属才显示它。切换目标已有已知归属时直接显示其终端并同样刷新。同一会话初次挂载仍等待清单确认，不因第一次读取尚未完成而误关。终端消失、用户关闭或当前会话没有 CLI 时回 Conversation；其他全局面板不会被抢占。
- **原生 PTY 与资源**：Host 通过可选 `node-pty` 绑定启动本机 Claude Code、Codex、Agy；正常退出和显式关闭分别保留退出与回收证据，只有确认回收后才释放归属。默认检查公开 PID 不再存在，不声称覆盖全部后代树或端口释放。交互运行时只对 Windows 声明接好；Mac/Linux 不在真机支持声明内。Host 的 `agent/disposed` 回收该 Agent 实例拥有的终端，设备回收未确认时保留记录。
- **终端交互**：xterm 只读显示实际输出，输入由输入框/显式直传路径发送；raw 按键直通、尺寸适配、失败暂停/恢复与回收各自确认。主画布为固定视口，只有内层输出区滚动，仅显示和操作当前会话自己的终端。当前 UI 不提供全宿主共享清单、其他会话的观察/转到入口或跨会话接管。底层 Gateway 仍按调用者与 action 裁决权限，源码中保留的共享观察/接管模块没有注册到界面，不属于当前交付入口。

## 自动验证与边界

- `test/session-cli-mode.test.ts` 覆盖公开 `mainView` 会话识别、只跟当前会话切换、不猜首项、不抢其他全局面板、Host 清单确认终端消失后返回 Conversation、同一会话初次读取未完成时不误关、真实切换遇加载/失败立即归还并继续刷新、后续成功可显示新会话终端、失去 `mainView` 时归还且不重开、启动待确认归属不转移给其他会话，以及 dispose 后停止跟随。`test/main-workspace.test.ts` 覆盖仅注册 `main` 和新会话选项，无侧栏/右栏注册、无跨会话下拉/启动预设、只绑定当前会话标题与终端、无主会话时不渲染、租约代理退休安全；`test/new-session-cli.test.ts` 覆盖选择、握手 unknown、失败不重试、已有终端复用与迟到响应。
- CI 的 Ubuntu Node 22/24、Windows Node 22 三个原生矩阵执行类型检查、逐文件隔离进程回归、精确包校验、生成物原始字节比对及 Windows 真实 tarball 安装烟测。三平台依赖用已提交锁文件冻结安装；Windows 独立生产依赖探针在 runner-temp 仅解析运行期依赖。Windows 烟测用含空格的临时目录执行真实 `npm pack` / 隔离 `npm install --ignore-scripts` 并装载安装的 Host 导出及 Client module-loader 工厂；需要访问 npm registry 解析声明的运行期依赖，不加载真实 PTY 二进制、不启动真实 CLI、不安装生产 Desktop。POSIX npm 分支静态检查，不等于 POSIX 真机烟测。
- **本次会话归属交互的验证范围**：官方会话/布局 API 的读源、纯状态协调回归、jsdom/React 接线回归、GitHub Actions 类型检查与打包烟测。本次未在真实浏览器中重新执行新会话选择→切到其他会话→切回原会话的交互，也未升级或安装 Desktop；此前针对旧全局面板的真实浏览器记录不能当作新交互的实机验收。候选状态以 PR 中最终 CI 与 drift 运行记录为准。
- 客户端生成与精确包合同沿用仓库 [生成物 CI 规则](../../docs/generated-lib-ci.md)：`lib/client.js` 必须由锁定 tsdown 从 `src/panel-mount.js` 生成，三平台新空目录原始字节与 Git blob 一致；包只含 `package.json`、`THIRD_PARTY_NOTICES.md`、`lib/index.mjs`、`lib/client.js`，完整 `exports` 键值精确匹配，原始清单重复键/Unicode 等价键会被严格拒绝。`lib/index.mjs` 仍是单独提交的 Host 生成物。

## 不在当前交付

- 本包仍为 `private: true`：不发布 npm、不安装或替换生产 Desktop、不合并 PR。实验性原生终端不等同官方内置终端、完整共享桌面管理壳、真实多窗口壳，也不保证非 owner 的实际 stream/input 放行；这些由部署策略与另行设计决定。
- 未在真实浏览器中重新验收本次会话切换、新会话选择后的新主画布视觉、响应式/滚动像素或非 owner 接管；没有本轮真实 CLI 多轮模型任务证据。历史版本的旧入口和旧真实浏览器记录不再作为当前交互验收依据。

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
