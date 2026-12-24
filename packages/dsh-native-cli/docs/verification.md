# 验证与交付范围

`@sophiadata-ai/dsh-native-cli` 是载入 DSH Web 的实验性原生 CLI 插件。本版把入口改成**官方 Session 预设 + 真正铺满中央内容区的原生 CLI 终端**，不是海报或聊天仿界面。

## 当前行为

- **Host 只为本机可用的 CLI 注册官方终端预览预设，无自建选择器**：`native-host-presets.ts` 在 Host 启用时用与真实启动相同的合并环境（继承宿主环境，再由配置覆盖指定的值）解析配置和 PATH，仅对实际可用的 CLI 通过公开的 `ctx.agentPresets.register` 注册对应 `native-cli-claude` / `native-cli-codex` / `native-cli-agy`，名称为“Claude / Codex / Agy · 原生终端（实验）”。在 Windows 上环境变量名不分大小写，合并时按这一规则去重，显式 `PATH` 会替换继承的 `Path`，探测和真正传入 PTY 的环境都只有覆盖后的值。每个注册项都是 `plugins: []` 的空 Agent 组合，只是原生预设名册里的终端预览入口，不提供 DSH Agent 模型循环、工具、历史或审批；全部不可用时不注册；卸载时撤销注册。注册失败（包括同 ID 已存在）会回滚此前的注册。`preset-cli-driver.js` 订阅公开的 `sessions.list` 与终端清单。只有当前 `mainView` 会话仍空白、其 `projectionValues.agentPreset`（兼容 summary `agentPreset`）是这三个已注册 ID 之一时，才为该精确 Session 请求对应普通 CLI 名 `claude` / `codex` / `agy` 的真实本机进程。通用 `claude` 等名称属于其他运行组合，绝不算本终端的标记；仓内官方 Claude SDK bridge 不会因此额外启动第二套 CLI。`panel-mount.js` 不注册自有预设选择器、`conversation.hero.options` 或自建右栏控件；在官方右侧栏服务可用时它只条件性覆盖 `main/conversation` 以承载原生终端（见下条），旧 `main/native-cli` 仅作为缺少该服务的兼容入口。
- **只显示该会话的原生终端**：原生 PTY 属于真实 Session。`main-workspace.js` 没有自定义标题、说明、品牌、按钮、页脚或选择控件；选中该会话且终端归属成立时直接渲染实际输出。会话切换、失去 `mainView` 或终端消失时归还 DSH Conversation，不把终端借给别的会话。
- **原生 TUI 交互**：仅本原生表面把 xterm 自身产生的按键数据通过该 Session 的 `view.input` 发到真实 PTY；只读观察入口不转发按键。显示由同一个 Session 的输出环回放；尺寸适配使用确认的 Host 回执。没有自绘提示符、回显、模型回复或模拟终端。原生主终端显式支持复制选区（`Ctrl+Shift+C`、`Ctrl+Insert`，macOS `⌘C`）和粘贴剪贴板（`Ctrl+Shift+V`、`Shift+Insert`，macOS `⌘V`）；`Ctrl+C` 中断与 `Ctrl+V` 仍交给原生 TUI。剪贴板操作只由用户按键触发，输入暂停、终端退出或界面卸载后迟到的读取结果不会发送到 PTY；权限失败在终端下方显示不包含剪贴板内容或底层错误文本的可见警告，且不写日志。主终端还支持纯本地查找：`Ctrl+Shift+F`（macOS `⌘F`）打开查找栏，输入时在当前活动 xterm 缓冲区的可见文本中查找（包括自动折行），Enter/Shift+Enter 在命中前后移动并循环，Esc 关闭并把焦点和后续键盘输入归还终端；只更新本地选区与滚动，不调用 `view.input`、Host 或 PTY，不改写终端内容，不把屏幕文本当成 CLI 状态。
- **官方文件侧边栏**：安装版 DSH 0.4.0-alpha.1 的官方右侧栏只在 `layout.panelInfo.activePanelId === null`（Conversation 主区）时绑定并显示会话内容；native-cli 原先的独立 `native-cli` 全局面板会隐藏它。检测到 `ctx.get('sidebarRight')` 的公开 `openTab` 与 `mounted` 读取/订阅，以及可订阅的真实 `layout.panelInfo` 时，`native-conversation-surface.js` 在原生活跃时通过公开 slots 以 `priority: -1` 临时覆盖 `main` 的 `conversation` 入口来渲染同一终端，不调用真实 `layout.selectPanel`，因此 `activePanelId` 保持 `null`；原生表面隐藏/卸载时释放该注册，恢复 DSH 自带的 Conversation 面板。`native-files-sidebar.js` 仅在原生表面激活、真实主区为 Conversation、当前 `mainView` 是原生预设且 `sidebarRight.mounted` 匹配该会话时，调用一次 DSH 官方 `sidebarRight.openTab('files')` 显示自带文件页；每个会话每次插件挂载只尝试一次，用户收起、切回再展开不会自动重开，切换原生会话各自处理，`openTab` 失败只由 `onError` 报告一次且不阻断终端，卸载时取消挂载/布局/会话订阅。目录树、搜索和预览全部由 DSH 官方 `files` 页提供；本包不注册文件栏标签、不实现文件读写 API、不新增新建/重命名/删除或编辑器界面。官方 `files` 页本身是只读浏览/预览，不是完整文件 CRUD。
- **生命周期与切换**：驱动串行执行当前 `mainView` 的启动、替换与清理。已有同一预设的终端（包括已退出但 Host 仍保留的终端）时直接显示，不重复启动；同一预设退出后不因清单刷新自动重开。官方预设改成另一个原生 CLI、改成非原生预设，或失去当前会话时，会关闭不需要的旧终端并等待 Host 确认释放；替换仅在确认释放后启动新预设，非原生预设归还 DSH Conversation。启动在途时改变选择或切到别的会话不会并发启动第二个 PTY；响应到达后会回收不再需要的终端，并继续当前最新选择。关闭未确认时保留原终端且不启动替代进程。原生预览或归还 Conversation 的过渡失败会以 `role="alert"` 显示原因和一个“重试”操作，主区不会自动隐藏它；确认恢复后才重新显示终端或归还 Conversation。即使启动异常后 Host 仍留有终端记录，普通会话或清单刷新也不能自动清掉该失败；只有显式重试、成功清理或选择改变才解除。每个会话各自保留失败，界面和重试只匹配当前会话及当前所选预设；不会自动无限重试，完整技术错误仍写控制台。状态不写入 DSH 审批审计，也不代表正式运行时错误协议。
- **非目标**：本实验不把 DSH Agent 的 `agent/request` 改成 PTY 执行，也不移植/替换独立 `dsh-claude` 的 SDK 桥接。它是官方预设状态驱动的真实终端集成；不能据此宣称 DSH 的模型循环已经换成 CLI。单一参考 CLI 接入 DSH 会话运行时的公开接口缺口和首个验收切片见 [原生命名运行时 R1：公开契约缺口](runtime-contract-gap.md)，目前未实现该运行时。

## 回归与边界

- `test/native-host-presets.test.ts`：用公开 `register` 契约的假注册表验证三个官方条目名称、空插件、明确实验描述、只注册解析到的 CLI（缺失/空白不注册）、只覆盖无关配置变量时仍继承宿主 PATH、显式 PATH 覆盖生效、Windows 异大小写 `Path`/`PATH` 覆盖后探测不读旧目录且实际 PTY spawn 收到的环境只含覆盖值、逆序注销、幂等与半途失败的清理；真实 PTY 环境用例只在 Windows runner 执行，这不等于已在真实 Desktop 安装验证。
- `test/preset-cli-driver.test.ts`：使用真实 `nativePanelState` 和保持 Host 单 owner 语义的假 PTY 服务，覆盖专用官方投影/兼容字段、拒绝通用同名预设、仅当前精确空白会话触发、同一预设退出不重开、关闭确认后切换预设、切回非原生预设释放并归还、启动在途改选/切会话/卸载后的回收、关闭失败不启动替代进程、失败只报一次。
- `test/main-workspace.test.ts`：只注册 `main`，无 hero 选项、侧栏或右栏；无标题/页脚/选择器/启动/关闭/适配工具条；仅绑定当前 mainView 的真实终端表面；错误/暂停状态仍可见。
- `test/main-workspace.test.ts` 的过渡失败用例与 `preset-cli-driver.test.ts` / `session-cli-mode.test.ts`：启动或回收失败时旧终端不会静默留在后台，主区显示故障和重试；失败后 Host 仍有终端行、创建/刷新/关闭接口异常都不自动清错；多会话失败互不覆盖，界面和重试只匹配当前会话与所选预设；仅在显式重试或选择改变后再次尝试。
- `test/session-cli-mode.test.ts`：公开 mainView、同预设终端归属、非原生/不同预设立即归还 Conversation、待确认归属不跨预设，以及会话切换回归。其余 `new-session-cli.test.ts` 等旧模块测试保留用于基础函数回归，不代表这些 UI 仍被注册。
- `test/terminal-screen.test.ts`：实际 jsdom + xterm 画面回放/重建、按键转发、输入暂停、严格模式生命周期与跨会话不串画面等基础回归；覆盖剪贴板选区复制、多行粘贴、`Ctrl+C`/`Ctrl+V` 不被劫持、读取等待期间暂停或卸载不发送，以及复制/粘贴失败只显示通用提示；还验证 `Ctrl+Shift+F` 打开查找、输入命中与未命中、Esc 关闭后焦点和后续输入归还终端，以及查找全程不调用 `view.input`。后段另保留只读清单/显式接管输入的独立观察面回归，不代表当前主入口注册了旧工作台界面。
- `test/terminal-find.test.ts` / `test/terminal-shortcuts.test.ts`：纯本地查找的用例、宽字符列映射、自动折行跨行命中与选区范围、视口起点和前后循环；快捷键映射直接覆盖 Shift/Insert/Command、Ctrl+C/V 保留、IME/AltGr/未知键不误劫持。
- `test/native-files-sidebar.test.ts`：用假 slots、官方右侧栏可观察接口和假布局覆盖条件性 `main/conversation` 注册/释放及优先级、合成布局适配、等待官方会话挂载、主区非 Conversation 或原生表面未激活时等待、普通会话不触发、切换原生会话各自打开一次、收起后不重开、`openTab` 异常只报一次不破坏终端、卸载退订，以及 panel-mount 不再选择真实全局面板并在切回普通预设时释放覆盖。该回归是行为契约，不等同于真实 DSH 渲染器或 WebView 验收。
- `lib/client.js` 与 `lib/index.mjs` 分别由锁定 tsdown 的 Client/Host 配置生成，均在云端重建后提交；`native-cli` CI 对两者分别做目录精确性、原始字节 drift、七文件包校验，并在 Windows 跑隔离消费目录的 tarball 安装烟测。完整生成物不等于真实运行证据；该烟测只验证打包/导入边界，不是 Desktop 实机验收，也不是交付安装方式。

## 发布与尚未验证的边界

- 本包通过 npm registry 交付，经带 `NPM_TOKEN` 或受信任发布的 GitHub Actions tag workflow 发布；安装只使用官方 `dsh plugin --profile desktop add @sophiadata-ai/dsh-native-cli`，不使用本地目录、tarball 或 `link:` 直装。公开版本、安装结果和待重启状态以 npm registry、profile 与插件管理器回读为准，不写在固定源码文档里。
- 云 CI 可验证类型、回归、打包和生成物；不替代实际 Claude/Codex/Agy TUI 交互、首帧尺寸像素、输入法/粘贴、认证继承和多轮任务验收。官方文件侧边栏增量同样需在安装新版本并重启后的真实 DSH WebView 中确认：进入原生会话自动显示官方 Files 页、用户收起后不反复弹出、切换原生会话各自处理、普通会话恢复官方 Conversation；代码和模拟回归不能替代这些实机观察。合成概念图、历史旧版实拍和 CI 通过均不是新版本实机可用证明。

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
