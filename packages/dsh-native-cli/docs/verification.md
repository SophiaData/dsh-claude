# 线上检查与交付范围

此分支先以 GitHub Actions 验通**原生终端字节基础**（输出环与帧验证），不将该基础包称为可用的桌面终端、完整桌面插件或 Claw/Codex 替代实现。`native-cli` job 在 Ubuntu 和 Windows 的 Node 22、Ubuntu Node 24 上离线安装依赖、做严格类型检查、单测及上传 JUnit 证据。使用的工具链由本子包 lockfile 固定，不依赖本机的 pnpm 缓存。

真实 Desktop 验证不属于托管 CI：后续必须验证官方 CLI 原生键盘交互、布局、重连、已知退出码、重启及进程关闭后的 PID。只通过基础单测不构成完整交付。GUI/PTY 的原型目前保留在本任务隔离的回收区，未随本 foundation PR 安装或发布。

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
