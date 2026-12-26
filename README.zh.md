<p align="center">
  <a href="./README.md"><img src="https://img.shields.io/badge/lang-English-blue.svg" alt="English"></a>
  <a href="./README.zh.md"><img src="https://img.shields.io/badge/lang-中文-red.svg" alt="中文"></a>
  <a href="./README.ja.md"><img src="https://img.shields.io/badge/lang-日本語-green.svg" alt="日本語"></a>
  <a href="./README.ko.md"><img src="https://img.shields.io/badge/lang-한국어-orange.svg" alt="한국어"></a>
</p>

# Codex HUD

Codex HUD 把任务进度、工具结果、上下文用量和待处理事项放在 Codex 主窗格旁边。多个终端同时工作时，可以在总览里找出等待审批或回复的会话，直接跳过去。

![单会话视图](./doc/fig/single.svg)

## 安装与启动

需要 Codex CLI、tmux 和 Node.js 20.19.0 或更高版本。Node 没有可用的内置 SQLite 时，还需要 `sqlite3` 命令。此分支支持 macOS 和 Linux。容器需要文件轮询时可选 `74server`。本仓库未验证 Windows 或 WSL。

```bash
git clone --branch main https://github.com/Ualker/codex-hud.git
cd codex-hud
./bin/codex-hud-install
```

打开新终端，进入项目目录，运行 `codex`。安装器会写入 shell 别名。要单独新开会话、换语言或换布局，可以这样启动。

```bash
codex-hud --new-session --label "回归测试"
CODEX_HUD_LANG=zh codex-hud --new-session
codex-hud --layout coexist --new-session
```

默认界面为英文。交互式 Codex 使用 HUD，`codex exec`、`codex --version` 等指令保持原有标准输出和退出码。`codex help` 查看 Codex 帮助，`codex-hud --help` 查看启动器选项。

## 看进度，处理待办

单会话视图显示当前任务、模型、工作目录、Git、上下文、最近工具和额度。短窗格优先显示审批、待答、失败和额度耗尽。用 `i` 核对最近一次工具失败的退出码与回合、会话归属依据、采集状态和额度来源。`a` 页把子代理的运行时长和距最近活动的时间分开显示。长时间安静只说明暂时没有新记录。

![多会话总览](./doc/fig/overview.svg)

点击 HUD 后可以直接使用以下按键。主窗格中可按 tmux 前缀键再按 `H` 切换视图，默认保留已有的同名绑定。也可以运行 `codex-hud --toggle-mode`。

| 按键 | 操作 |
| --- | --- |
| `?` / `i` | 查看帮助或当前目标详情。用 `j/k`、方向键、滚轮、空格或翻页键浏览 |
| `Ctrl+T` / `[view]` | 在单会话和总览之间切换 |
| `a` / `P` | 浏览子代理或完整的计划。长步骤会换行，首次打开定位当前步骤 |
| `j/k`、方向键、滚轮、单击 | 选择总览行。`[me]` 是当前会话 |
| `/` | 搜索标题、标签、项目、会话 ID 或 tmux 目标。用上下键预览，按 `Enter` 确认，再按一次打开 |
| `Enter` / 双击 | 打开选中的在线窗格。纯日志可按 `i` 查看。目标消失或换绑后需要重新选择 |
| `b` | 返回上一个在线会话。再次按可来回切换，跳转前会核对目标身份 |
| `f` / `n` / `N` | 单会话中查看其他在线会话的待办，总览中筛选待办，或选择下一项和上一项 |
| `1` / `2` / `3` / `4` / `5` / `0` | 运行中、等待、完成、在线、活跃、全部 |
| `g` / `p` | 按项目或状态分组，置顶或取消置顶（`*`） |
| `u` / `m` | 只看未读（`+`），切换选中项的已读状态 |
| `r` | 修改当前 HUD 的标签。`Ctrl+U` 清空，`Enter` 保存 |
| `t` / `d` / `c` | 切换工具文字、历史与详情密度、`standard` 或 `coexist` 布局 |
| `v` | 临时收为一行，再按恢复。需要 HUD 与主窗格上下相邻且左右边界一致 |
| `Esc` / `q` | 逐层退出或关闭浮层。`Esc` 也可将焦点交还主窗格 |

[浅色界面](./doc/fig/single-light.svg) · [窄窗格](./doc/fig/single-narrow.svg) · [紧凑布局](./doc/fig/coexist.svg) · [告警](./doc/fig/overview-compact.svg) · [详情](./doc/fig/inspection.svg) · [快捷键](./doc/fig/help.svg)

## 隐私与诊断

共享终端前，可以隐藏自动标题和工具目标。手动标签、项目名和主窗格输出仍然可见。脱敏覆盖常见认证格式，无法识别所有自定义内容。

```bash
CODEX_HUD_HIDE_TITLES=1 CODEX_HUD_TOOL_DETAILS=off codex-hud --new-session
codex-hud --doctor --share
```

`--share` 只向本机标准输出写入汇总 JSON，包含构建、归属状态、采集健康和性能计数，不自动上传。`--doctor --json` 提供逐窗格详情，可能包含本地路径和会话标识。验收部署请用 `--doctor --strict`，观察变化可用 `--doctor --watch 30`。

## 更新与恢复

| 命令 | 用途 |
| --- | --- |
| `codex-hud --list` / `--hud-version` | 列出会话或检查当前版本 |
| `codex-hud --attach` / `--new-session` | 复用本目录中最早的分离会话，或强制新建 |
| `codex-hud-sync` | 构建当前源码并刷新 shell 别名 |
| `codex-hud-upgrade` | 在隔离目录验证跟踪分支的更新，通过后再快进 |
| `codex-hud --reload --target SESSION` | 重载一个 HUD，可修复误关的 HUD 分屏 |
| `codex-hud --reload --all` | 重载当前目录中的 HUD |
| `codex-hud-uninstall` | 移除本安装管理的别名、HUD 和会话登记，保留主窗格 |
| `codex-hud --kill --target SESSION` | 结束整个目标会话，包含主进程 |

跨目录更新会保留原有启动参数、工作目录、通知和布局，范围限定在同一 tmux 服务、安装和 Codex 数据目录。预览只检查已安装的构建，若有待构建的源码，先完成构建再预览。

```bash
codex-hud --reload --all-dirs --outdated --dry-run
codex-hud --reload --all-dirs --outdated
codex-hud --doctor --strict
```

[配置](./docs/CONFIGURATION.md) · [排障](./docs/TROUBLESHOOTING.md) · [运行机制](./docs/RUNTIME.md) · [开发和验证](./docs/DEVELOPMENT.md) · [更新记录](./CHANGELOG.md)

[MIT](./LICENSE) · 灵感来自 Jarrod Watts 的 [claude-hud](https://github.com/jarrodwatts/claude-hud)，适用于 [OpenAI Codex CLI](https://github.com/openai/codex)。
