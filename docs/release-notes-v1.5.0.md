# v1.5.0

适配 DeepSeek Harness `0.4.0-rc.1`，继续提供桌面与 DSHA 两种安装包。工作助手版本为 `2.1.3-desktop-coop.29`。

- **修复预设加载**：0.4 已下线的工作流包会按宿主版本自动禁用，旧版 DSH 仍保留原功能；新增新版文档工具，并清理子代理的废弃配置。
- **保留按需工具加载**：适配 DSH 0.4 的新工具注册与执行拦截接口，尚未通过 `ws_helper_find_tools` 加载的 MCP 工具不会在后台被直接调用。
- **协作体验保持**：插话先回应、进度汇报、压缩后目标核对、任务清单核对与简洁分段收尾均保留。
- **安装器适配**：自动识别旧版 `DeepSeek Harness` 和 0.4 使用的 `DeepSeek Harness Desktop` 默认目录。
- **下载**：Windows 使用 `DSH-Fujiang-Installer.exe` 或桌面 ZIP，DSHA 使用 `DSH-Fujiang-DSHA-v1.5.0.zip`。
