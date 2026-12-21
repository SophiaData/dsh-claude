# 线上检查与交付范围

此分支先以 GitHub Actions 验通**原生终端字节基础**（输出环与帧验证），不将该基础包称为可用的桌面终端、完整桌面插件或 Claw/Codex 替代实现。`native-cli` job 在 Ubuntu 和 Windows 的 Node 22、Ubuntu Node 24 上离线安装依赖、做严格类型检查、单测及上传 JUnit 证据。使用的工具链由本子包 lockfile 固定，不依赖本机的 pnpm 缓存。

真实 Desktop 验证不属于托管 CI：后续必须验证官方 CLI 原生键盘交互、布局、重连、已知退出码、重启及进程关闭后的 PID。只通过基础单测不构成完整交付。GUI/PTY 的原型目前保留在本任务隔离的回收区，未随本 foundation PR 安装或发布。

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)

## 清理确认模型（仅内存替身）

提交 `85f451f3d64b00a0cb45b783ebe30afbd26656f0` 的 [Actions run 50732134743](https://github.com/SophiaData/dsh-claude/actions/runs/50732134743) 在三套原生 job 上实跑并通过类型检查、单元测试及结果上传。三份 JUnit 原始产物各报告 9 个通过：4 个基础测试、5 个清理状态同步测试，0 个跳过或失败。清理测试只使用内存 `EventEmitter` 与可控制次数的 `terminate` 替身，覆盖并发等待、同一次失败向多个等待者传播、失败后重试、释放确认和退出事件不等于清理确认。

这是源码审查的结论只覆盖提供的清理代码和回归范围，不代表独立门禁对完整桌面项目放行；不是桌面或真实进程验收：安装的 `node-pty` 并发清理、真实适配器、三款官方 CLI、桌面面板与断线恢复尚未通过验收。命令替换后的回放仍保留终端可观察到的原始 PTY 字节；回放不等同于原生进程生命周期确认。