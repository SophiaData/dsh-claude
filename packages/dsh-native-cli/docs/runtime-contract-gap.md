# 原生命名运行时 R1：公开契约缺口

本文是 P0 的前置核查结果，不是已实现的运行时。

## 核查范围与限制

- 只读检查了仓库锁定依赖中的公开声明：`node_modules/@deepseek-ai/dsh-agent@0.2.1-rc.5`、`dsh-agent-preset-registry@0.2.1-rc.5`、`dsh-llm@0.2.1-rc.5`。工作区 override 将该组依赖锁到该版本；它不是对用户 Desktop 安装或另一目标 Host 版本的实机检查。
- 没有在真实 Host 上发起普通 DSH 轮次，也没有修改安装目录。要证明具体目标版本的公开契约可用或缺失，仍需在获准的隔离 Host 上用相同接口运行探针；本文件只记录静态可核对的部分。
- 本包的实验预览继续只注册 `plugins: []` 的终端入口，不因本文改变行为，也不因此成为 DSH Agent 运行时。

## 公开声明显示的能力

| 公开接口 | 声明事实 | 对 R1 的含义 |
| --- | --- | --- |
| `AgentRegistry.setFactory(factory)`、`AgentFactory.createAgent/resume`（`dsh-agent/lib/types/index.d.ts:147-185,265-268`） | 说明写明 Agent 循环由“哪一个插件实现 `AgentFactory`（`dsh-agent-loop`）”提供；`setFactory` 是 `ctx.agents` 上的一个工厂，创建/恢复签名没有 preset id 或运行时种类参数。 | 替换它会改变全局 Agent 创建路径，不是按预设选择运行提供者；不能把它当作本包的预设级接入面。 |
| `PresetDefinition`、`AgentPresetRegistry.register(definition)`（`dsh-agent-preset-registry/lib/types/definition.d.ts:3-13`，`index.d.ts:40-44`） | 预设声明由 id/名称/说明/顺序及子 Cordis `plugins` 列表组成；注册拥有的是该插件组合的激活与释放。 | 可以挂载路由、工具或展示插件，但没有单独的 runtime provider 字段、所有权租约或可接管整个 Agent 生命周期的注册方法。 |
| `LlmRuntime.registerAdapter(providers, adapter)` 与 `LlmAdapter.stream(options)`（`dsh-llm/lib/types/index.d.ts:253-262,108-115` 等） | 公开注册的是 provider 路由到 `AsyncIterable<StreamChunk>` 的适配器；调用返回模型流。 | 可以在模型请求 seam 使用真实 Claude SDK/其他流式适配器，但不会把模型接收、工具循环、审批、取消归属或会话持久化交给一个交互式 PTY TUI。 |
| `Agent.cancel`、`whenIdle`、`runMaintenance`（`dsh-agent/lib/types/runtime-types.d.ts:138-174`） | 取消和静息属于 DSH Agent 对其自身驱动/会话的能力。 | 不能由此推导出另一个原生 TUI 持有的同一会话可被取消、恢复且有代次 fencing；需要运行提供者提供对应的结构化确认。 |

以上是可复用接缝，但组合起来仍只有“模型流适配器 + DSH Agent 自己的循环”，没有“**原生 CLI 接管这一会话的完整执行**”的公开声明。

## 为什么预览 PTY 不能补出缺失部分

PTY 输出是终端字节，不是可信的工具调用、审批请求、提交回执或静息证明。把 ANSI 屏幕文本解析成这些事实会在误识别、重复输入、断线/重启恢复和授权判断上产生无法验证的行为。因此 R1 不能将当前 `NativeTerminalService` 另起名字，也不能通过解析其显示来宣称完成。

## 上游需要提供或确认的最小容量

以下是能力需求，不是已经存在的 API：

1. **按预设选择的运行提供者**：创建/恢复会话时由公开注册面选择本包的一个参考运行时，而不是全局替换 DSH Agent 工厂；DSH 知道自己不再同时驱动第二套模型循环。
2. **结构化往返**：同一会话的提交、流式文本、工具开始/结果、审批请求/决定/超时、取消与已静息确认，以及持久历史游标。协议事实不能来自 PTY 文本。
3. **所有权**：每个实际运行会话有实例代次和唯一有效提交/取消权；旧视图、断线重连和恢复不能同时写入。
4. **单一事实源与释放**：CLI 运行时拥有上下文和恢复所需状态；DSH 保存带游标的展示记录、审批审计及绑定。释放必须能确认没有可继续执行的旧所有者。
5. **CLI 本身的公开能力**：参考 CLI 必须提供 TUI 附着到同一结构化会话的能力；如果只有交互式终端或一次性 headless 调用，应由上游先决定支持范围，不能从 PTY 反推。

## R1 的建议首个验收切片

选一个具备上述公开能力的参考 CLI，不改当前的 `native-cli-*` 预览注册：

- 从一个空白 DSH 官方预设会话开始，普通 Conversation 提交一条纯文本请求，由该运行提供者真实执行，DSH 看到流式/最终文本和完成状态；
- 验证 DSH 取消会让真实运行停止并得到静息，不会留下拥有同一会话的第二个进程；
- 若工具可用，验证一次真实审批拒绝路径，或在验收中明确禁用工具并记录这一限制；
- 以上必须由 DSH 会话轮次和结构化事件证明，不能以终端截屏、PTY 输入回显或独立聊天记录作为完成证据。

如果目标 Host 没有能承载该生命周期的公开接口，开发停在这个接口缺口，不把自造的旁挂协议称为官方接入，也不继续扩三个 CLI、UI、审批旁路或“共享历史”壳。
