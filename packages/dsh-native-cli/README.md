# @sophiadata-ai/dsh-native-cli

DSH Web 的实验性原生 CLI 终端预览（Windows x64）。在空白 Session 的官方预设名册中选择“Claude / Codex / Agy · 原生终端（实验）”，中央内容区会打开该会话对应的真实本机 CLI TUI。

这是独立的终端工作台预览，**不是 DSH Agent 运行时**：它不替换 DSH 的 `agent/request`，不提供 DSH 工具、模型路由、共享历史或审批审计。Claude Code、Codex 或 Agy 继续拥有自己的循环、工具、设置与本机登录态。

## 安装

要求：Windows x64、Node.js 22 或更高、DSH 版本提供本预览使用的公开插件 API，并已安装并登录至少一个受支持的 CLI（`claude`、`codex` 或 `agy`）。

```sh
dsh plugin --profile desktop add @sophiadata-ai/dsh-native-cli
```

按 DSH 的提示完成必要的重启或刷新后，新建空白会话，在官方预设选择器中选择对应 CLI 的“原生终端（实验）”条目。只会在该空白会话中为该可用 CLI 启动真实 PTY；不会接管已有非空会话或其他同名预设。

卸载：

```sh
dsh plugin --profile desktop remove @sophiadata-ai/dsh-native-cli
```

## 功能

- 通过 DSH 官方预设名册进入真实本机 CLI TUI，保留原生键盘输入、输出与确认后的终端尺寸调整。
- 当前会话归属、切换/回收确认、按会话保存的失败提示与显式重试；健康界面不添加永久工具栏。
- 原生终端会话接入 DSH 官方右侧文件栏：进入原生会话时通过 DSH 自己的 `files` 页打开目录树/搜索/预览侧栏，切回普通 Agent 会话时恢复官方对话；不新增或替代 DSH 的文件管理界面。官方 `files` 页本身是只读浏览/预览，不提供新建、重命名、编辑或删除文件。
- 原生终端剪贴板：`Ctrl+Shift+C` / `Ctrl+Insert`（macOS `⌘C`）复制选区，`Ctrl+Shift+V` / `Shift+Insert`（macOS `⌘V`）粘贴；`Ctrl+C` 仍交给 CLI 中断。
- 本地查找：`Ctrl+Shift+F`（macOS `⌘F`）打开，支持自动折行与中文宽字符，`Enter` / `Shift+Enter` 前后跳转，`Esc` 关闭并归还终端焦点。查找只操作本地 xterm 选区，不向 PTY 发送查询。

## 边界与限制

- 本包是实验、非生产预览；云 CI 和 jsdom+xterm 回归不等于真实 DSH Desktop、真实 CLI 输出、输入法、焦点或像素验收。
- 当前只加载 Windows 原生 PTY 适配；其他平台的交互适配尚未验证。
- 不读取、复制或输出 CLI 凭据，不写入真实凭据测试数据；沿用各 CLI 自己的本机配置与权限策略。
- 不是把 DSH Agent 的执行循环换成 CLI；这类会话运行时接管需要额外的上游公开接口。

完整验证范围与已知未实机项目见仓库中的 [verification.md](https://github.com/SophiaData/dsh-claude/blob/master/packages/dsh-native-cli/docs/verification.md)（分支构建可能对应相应提交的文档）。
