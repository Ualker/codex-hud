<p align="center">
  <a href="./README.md"><img src="https://img.shields.io/badge/lang-English-blue.svg" alt="English"></a>
  <a href="./README.zh.md"><img src="https://img.shields.io/badge/lang-中文-red.svg" alt="中文"></a>
  <a href="./README.ja.md"><img src="https://img.shields.io/badge/lang-日本語-green.svg" alt="日本語"></a>
  <a href="./README.ko.md"><img src="https://img.shields.io/badge/lang-한국어-orange.svg" alt="한국어"></a>
</p>

# Codex HUD [v2.0.1](./CHANGELOG.md)

在 Codex 输入框下看模型、推理档位、上下文和额度。工作时最多三行，空闲且没有活跃子代理时收成两行。总览和详情按需弹出，关闭后可以继续编辑原来的草稿。

![原生底栏的宽屏、分屏及高对比度单行效果，使用示例数据](./doc/fig/native-zh.svg)

## 安装与启动

macOS 和 Linux 使用同一个 `main` 分支，需要支持自定义状态栏的 Codex CLI、tmux 和 Node.js 20.19.0 或以上版本。已用 Codex CLI 0.180.0、tmux 3.2a 和 3.7c 验证。Node 没有可用的内置 SQLite 时还需要 `sqlite3` 命令。

```bash
git clone --branch main https://github.com/Ualker/codex-hud.git
cd codex-hud
./bin/codex-hud-install
```

Windows 支持**原生底栏模式**（无需 `tmux`，Node.js 20.19+）：

```powershell
git clone --branch main https://github.com/Ualker/codex-hud.git
cd codex-hud
node scripts/windows-setup.mjs install
```

Windows 安装器会构建运行时、在 `%USERPROFILE%\.codex\config.toml` 中保留原有注释并注册 `[mcp_servers.codex-hud]` 与 `tui.status_line_provider`，同时在 `%USERPROFILE%\.local\bin` 写入 `codex-hud.cmd`、`codex-hud-sync.cmd` 和 `codex-hud-uninstall.cmd`。安装后在任意终端直接运行 `codex` 默认即带 HUD；也可以用 `codex-hud --doctor`、`codex-hud --hud-version`、`codex-hud-sync`、`codex-hud-uninstall` 管理（基于 `tmux` 的总览与详情弹窗仅限 macOS / Linux）。

安装器会写入 shell 别名。打开新终端，在项目目录运行 `codex`。默认界面为英文，想常用中文可把 `export CODEX_HUD_LANG=zh` 写进 shell 配置。容器需要轮询时，在启动环境设置 `CHOKIDAR_USEPOLLING=1` 即可。

```bash
CODEX_HUD_LANG=zh codex-hud --new-session --label "回归测试"
codex-hud resume
codex-hud --attach
```

**首次启动**会尝试在当前 `CODEX_HOME/config.toml` 登记 `mcp_servers.codex-hud`，供本机的共享 daemon 调用。底栏和全屏偏好仅对这次启动生效。遇到同名的自定义注册时保留原值，改用本次进程的内嵌服务。希望直接用内嵌服务可执行 `codex-hud --no-daemon`。只要底栏、无需 tmux 或面板时用 `codex-hud --native [resume]`。详见[启动方式和数据范围](./docs/CONFIGURATION.md)。

`codex exec`、`codex --version` 等非交互指令直接交给 Codex。用 `codex help` 查看 CLI 帮助，`codex-hud --help` 查看启动器选项。

用 `codex-hud --hud-version` 查看 HUD 的源码版本、Git 提交和本机构建。脚本可追加 `--json`。`codex-hud --version` 显示 Codex CLI 的版本。

## 总览和当前会话

按 tmux 前缀键（默认 `Ctrl+b`），松开后按 **`Shift+H` 打开总览**，或按 **`Shift+S` 查看当前会话**。已有的个人快捷键会保留。如果 `S` 已绑定独立的 `codex-statusline --watch`，会继续打开原来的详情页。

![总览，选中当前会话](./doc/fig/overview-zh.svg)

单击 `[当前]`（英文界面为 `[me]`） 或选中后按 `Enter` 即可进入当前页。其他在线会话可以双击或按 `Enter` 前往。目标已经退出或换绑时请重新选择。只剩日志的任务可按 `i` 查看记录。

![当前页和翻页提示](./doc/fig/single-zh.svg)

| 按键 | 操作 |
| --- | --- |
| `Tab` / `Shift+Tab` | 切换总览、当前、子代理、待办、历史，也可以直接点击页签 |
| `j/k`、方向键、滚轮 | 选择会话或给长内容翻页 |
| `/` | 搜索标题、标签、项目、会话 ID 或 tmux 目标。用方向键预览，`Enter` 确认，再按一次打开 |
| `?` / `i` | 帮助或检查选中目标。在本窗口的检查页按 `r` 刷新底栏、会话归属、构建、CPU 和内存，`R` 查看恢复步骤，不会向 Codex 发送按键。 |
| `o` / `s` / `a` / `f` / `B` | 直达总览、当前、子代理、待办、历史。 |
| `v` | 按主窗格宽高预览。`s` 切换 8 种示例，`i` 切换图标，`g` 检查字形，字形页按 `u` 选标准 Unicode。`t` 换主题，`b` 调对比度，`h` 切高度，`c` 模拟 48 列分屏。 |
| `V` | 在总览选中其他在线 HUD，预览它的外观。出现应用提示时，按 `Enter` 只保存到当前窗口，`Esc` 取消。 |
| `a` / `P` | 查看子代理或当前任务的完整计划 |
| `f` / `n` / `N` | `f` 查看其他在线会话的待办。`n`、`N` 在当前列表中向后、向前查找待处理项，普通总览也能查到只有日志的会话 |
| `b` / `B` | 返回上次访问的会话，或查看本客户端最近访问的在线目标 |
| `1` 至 `5` / `0` | 按运行、等待、完成、在线、活跃筛选，或查看全部 |
| `g` / `p` / `u` / `m` | 切换分组、置顶、筛选未读或修改已读状态 |
| `r` | 改名。`Ctrl+U` 清空，`Enter` 保存 |
| `z` / `t` / `d` / `c` | 切换专注模式、工具文字、详情密度或紧凑布局 |
| `Esc` / `q` | 退出当前操作或关闭面板。编辑时用 `Esc` 取消 |

`/resume` 期间，共享底栏先用一行 ASCII 保留实时用量。`Binding` 表示正在核验新会话，`Syncing` 表示正在读取历史或等待日志写完。在当前页按 `i` 可查看最近的状态变化和额度来源。若面板提示复制模式，先关面板，退出 tmux 复制模式后再打开。极窄时，`!` 表示异常，`~` 表示正在同步，`M` 表示多窗口共享。

总览按会话统计工作、等待、异常和空闲数量。同名项目有不同分支时，宽窗会显示启动时记录的 `@分支`。按 `i` 可查看完整标题和手动标签。

可用 `CODEX_HUD_COLORS='ctx=#71DDFF,5h=#84EECC,7d=#C6ACFF'` 自定义原生底栏颜色。进度条默认用实心和空心区分用量。高对比度模式加强空心格的对比度，辅助文字使用终端前景色。详见[配置说明](docs/CONFIGURATION.md)。

也可以从另一个 shell 执行 `codex-hud --panel --target %15` 或 `codex-hud --details --target %15`，把 `%15` 换成实际窗格编号或完整会话名。多个终端连接同一会话时，请在目标终端里使用快捷键。每个会话同时只接收一个面板的操作。

底栏的 `CTX` 表示已用上下文，`5h` 和 `7d` 表示剩余额度。额度或权限缺少可靠来源时会省略或显示 `?`。

- **图标**　默认使用标准 Unicode。SSH 连接也由本地终端绘制字符。若有缺字，依次按 `v`、`g`、`u` 切回标准 Unicode，出现应用提示时按 `Enter`。仍有缺字可设置 `CODEX_HUD_ICONS=ascii`。使用 Nerd Font 时可选 `CODEX_HUD_ICONS=nerd`。只想让新窗口默认用完整图标、保留旧窗口的选择时，请设置 `CODEX_HUD_DEFAULT_ICONS=nerd`。
- **主题与布局**　浅色终端可以设置 `CODEX_HUD_THEME=blue-purple-light`。用 `CODEX_HUD_METRICS=cache,speed` 选择指标和顺序。`CODEX_HUD_FOOTER_HEIGHT=stable` 在空间足够时保留三行。
- **矮窗口**　Codex 0.180 的窗格不足 15 行时，底栏优先用一行显示 `CTX` 和剩余额度。15～20 行时用两行，拉高后自动恢复原布局。

[周额度和异常提示](./doc/fig/weekly-zh.svg) · [浅色底栏](./doc/fig/native-light.svg) · [窄窗](./doc/fig/overview-narrow.svg) · [子代理](./doc/fig/agents-zh.svg) · [待办](./doc/fig/attention-zh.svg) · [历史](./doc/fig/history-zh.svg) · [专注](./doc/fig/focus-zh.svg)

## 隐私与诊断

共享终端前可以隐藏自动标题和工具目标。手动标签、项目名、路径和 Codex 自己的输出仍可能可见。脱敏无法覆盖所有自定义内容。

```bash
CODEX_HUD_HIDE_TITLES=1 CODEX_HUD_TOOL_DETAILS=off codex-hud --new-session
codex-hud --doctor --share
```

`--share` 只向本机标准输出写入汇总 JSON，不上传数据。`--doctor --json` 提供逐窗格详情，可能包含路径和会话标识。用 `--doctor --strict` 核验构建和归属，`--doctor --watch 30` 观察 30 秒内的变化。

## 更新与恢复

`codex-hud-sync` 构建当前源码并刷新别名。`codex-hud-upgrade` 在隔离目录验证跟踪分支的更新，通过后再快进。`codex-hud --list` 列出会话和运行状态。

```bash
codex-hud --reload --all-dirs --outdated --dry-run
codex-hud --reload --all-dirs --outdated
codex-hud --reload-native --dry-run
codex-hud --reload-native
codex-hud --doctor --strict
```

- `--reload --target SESSION` 仅重载该会话的观察进程，保留 Codex、主窗格和未指定的显示偏好。`--all` 限当前目录，`--all-dirs` 沿用各会话保存的环境和目录，限当前安装、tmux 服务及 Codex 数据范围。`--outdated` 只更新确认过期的构建。
- `--reload-native` 更新共享的底栏服务。内嵌服务跟随启动它的 CLI，下一次启动时加载新版本。
- 旧窗口在 `/resume` 后丢失底栏时，先保存草稿，等任务结束后退出 Codex。在新终端进入原目录，运行 `codex-hud resume` 选回原对话。底栏参数只对这次启动生效，普通 `codex` 的默认设置保持不变。
- 用 `codex-hud-uninstall --dry-run` 预览要移除的内容。`codex-hud-uninstall` 移除本安装管理的别名和可核验的观察进程，保留 Codex 主窗格。`codex-hud --kill --target SESSION` 会结束整个目标会话，包括 Codex。

[配置](./docs/CONFIGURATION.md) · [排障](./docs/TROUBLESHOOTING.md) · [运行机制](./docs/RUNTIME.md) · [开发和验证](./docs/DEVELOPMENT.md) · [更新记录](./CHANGELOG.md)

[MIT](./LICENSE) · 灵感来自 Jarrod Watts 的 [claude-hud](https://github.com/jarrodwatts/claude-hud)，适用于 [OpenAI Codex CLI](https://github.com/openai/codex)。
