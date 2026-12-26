# Configuration / 配置

[English](../README.md) · [中文](../README.zh.md) · [Runtime / 运行机制](RUNTIME.md)

Set display variables in the shell that starts the HUD. An ordinary `--reload --target SESSION` picks up the caller's display options. A cross-directory `--reload --all-dirs` replays the original command of each pane. Changing the shell environment alone does not update a running renderer. A saved session preference can override an initial display choice.

在启动 HUD 的 shell 中设置显示变量。对指定会话运行普通重载可应用新显示选项，跨目录重载沿用每个窗格原有的启动命令。会话保存过的视图、布局等偏好优先于初始值。不要手动设置 `CODEX_HUD_MAIN_PANE`、`CODEX_HUD_TMUX_SESSION`、`CODEX_HUD_TOGGLE_KEY` 或 `CODEX_HUD_SESSION_START`。

```bash
CODEX_HUD_LANG=zh codex-hud --new-session
CODEX_HUD_ANIMATION=0 CODEX_HUD_HIGH_CONTRAST=1 codex-hud --layout coexist
CODEX_HUD_HIDE_TITLES=1 CODEX_HUD_TOOL_DETAILS=off codex-hud --new-session
```

## Data and privacy / 数据与隐私

The wrapper resolves the data roots for new sessions and checks their identity on reload. To switch accounts, launch a new Codex session with the desired data directories. An invalid explicit directory blocks launch. A missing default sessions tree can be created by the first turn.

新建会话时会保存实际数据目录，重载时会检查它与主进程使用的范围是否一致。要换账号，请在新目录配置下新开会话。自动标题、工具详情可分别隐藏，手动标签、项目名、路径与终端内的其他输出仍可能包含私人内容。请勿把凭据直接写入 `CODEX_HUD_NOTIFY_CMD`，建议调用独立脚本。

## Environment / 环境变量

| Variable | Default | English | 中文 |
| --- | --- | --- | --- |
| `CODEX_HUD_LANG` | `en` | Use `zh` for Chinese HUD text. Tool names, models and diagnostic keys stay unchanged. | 设为 `zh` 后使用中文界面，工具、模型和诊断字段保留原名。 |
| `CODEX_HUD_LAYOUT` | `standard` | Use `coexist` for a smaller companion pane. Press `c` to switch. | 用 `coexist` 减少占用，按 `c` 切换。 |
| `CODEX_HUD_LABEL` | unset | Manual title, also set with `--label` or `r`. | 手动标签，也可用 `--label` 或 `r` 设置。 |
| `CODEX_HUD_TMUX_STYLE` | `default` | Per-session tmux style, also set with `--tmux-style`. | 该会话的 tmux 风格，也可用 `--tmux-style` 指定。 |
| `CHOKIDAR_USEPOLLING` | `1` on `74server` | The container wrapper defaults to polling. Use `0` there for native events. | 容器分支默认轮询，设为 `0` 使用原生监听。 |
| `CHOKIDAR_INTERVAL` | adaptive | A positive millisecond interval overrides the adaptive polling schedule. | 在轮询模式下，正整数毫秒值覆盖自动间隔。 |
| `CODEX_SYSTEM_SKILLS_DIR` | system | System skill directory override. | 覆盖系统技能目录。 |
| `CODEX_ADMIN_SKILLS_DIR` | system | Admin skill directory override. | 覆盖管理员技能目录。 |
| `CODEX_SYSTEM_HOOKS_FILE` | system | System hooks file override. | 覆盖系统钩子文件。 |
| `CODEX_ADMIN_HOOKS_FILE` | system | Admin hooks file override. | 覆盖管理员钩子文件。 |
| `CODEX_HUD_POSITION` | `bottom` | HUD pane position (`top` / `bottom`) | HUD 面板位置（`top` / `bottom`） |
| `CODEX_HUD_HEIGHT` | initial `5–12` | One sixth of terminal height, or an explicit fixed row count | 默认取终端高度的六分之一，也可显式指定固定行数 |
| `CODEX_HUD_MOUSE` | `1` | Enable tmux mouse mode for the session. click `[view]` to switch views or `[?]` for help. The wheel selects overview rows or pages through help, diagnostics and agents without changing modes | 为会话启用 tmux 鼠标模式。点击 `[view]` 切换视图，点击 `[?]` 打开帮助。滚轮选择概览会话，或翻阅帮助、诊断和子代理列表，不改变显示模式 |
| `CODEX_HUD_DETAILS` | `compact` | HUD density: `compact` or `full`. press `d` with the HUD focused | HUD 信息量：`compact` / `full`，聚焦后按 `d` 切换 |
| `CODEX_HUD_HEIGHT_AUTO` | adaptive: `1`; explicit height: `0` | Add up to three rows on narrow panes | 窄 pane 最多额外增加 3 行 |
| `CODEX_HUD_HEIGHT_MIN` | `auto` | Follow the current layout minimum or set a row count | 自适应下限随布局变化，也可指定行数 |
| `CODEX_HUD_HEIGHT_MAX` | `12` | Max height in auto mode | 自动模式最大高度 |
| `CODEX_HUD_HEIGHT_FIT` | `1` | In adaptive height mode, let the HUD grow the pane to the rows its content needs and shrink it back after two quiet minutes. an explicit `CODEX_HUD_HEIGHT` disables it | 自适应高度模式下，让 HUD 把 pane 增长到内容需要的行数，并在安静两分钟后收缩。显式 `CODEX_HUD_HEIGHT` 会关闭它 |
| `CODEX_HUD_AUTO_ATTACH` | `0` | Auto-attach even when Codex CLI args are provided | 即使传入 Codex CLI 参数也自动复用会话 |
| `CODEX_HUD_ALTERNATE_SCREEN` | `0` | tmux alternate-screen for codex pane | codex pane 的 tmux alternate-screen |
| `CODEX_HUD_BIND_TOGGLE` | `auto` | Check the full tmux prefix table and preserve existing user bindings for `Prefix+H`. `1` allows replacement and `0` skips installation | 检查整个 tmux prefix 按键表，默认保留用户的 `Prefix+H` 绑定。`1` 允许覆盖，`0` 跳过安装 |
| `CODEX_HUD_CLEAR_SCROLLBACK` | `0` | Clear scrollback on first render | 首次渲染时清理 scrollback |
| `CODEX_HUD_HISTORY_LIMIT` | `10000` | Scrollback lines for the HUD pane only. the main pane keeps its inherited value | 仅 HUD pane 使用的 scrollback 行数。主 pane 保留继承值 |
| `CODEX_HUD_TOOL_DETAILS` | `targets` | Show command heads (`npm test`) for execution tools by default. `full` shows sanitized summaries and `off` retains running counts and failures, hiding targets (the `t` key or `codex-hud --cycle-details` cycles this at runtime). Shell builtins never count as the command: `ffmpeg … . echo . exit` reads `ffmpeg` | 执行类默认显示命令头部（如 `npm test`）。`full` 显示脱敏摘要，`off` 隐藏目标细节，仍保留运行数量与失败结果（运行时可用 `t` 键或 `codex-hud --cycle-details` 循环切换）。shell 内建命令不算命令：`ffmpeg … ; echo ; exit` 显示为 `ffmpeg` |
| `CODEX_HUD_ANIMATION` | `1` | Set `0` for static activity glyphs. text status still updates | 设为 `0` 固定活动图标，保留文字状态变化 |
| `CODEX_HUD_MODE` | `single` | Initial display mode: `single` or `overview` | 初始显示模式：`single` 或 `overview` |
| `CODEX_HUD_THEME` | follows `CODEX_HUD_TMUX_STYLE` | `default`, `blue-purple` for dark terminals, or `blue-purple-light` for light terminals. Honors `NO_COLOR` | HUD 强调色可选 `default`、深色终端用的 `blue-purple` 和浅色终端用的 `blue-purple-light`，支持 `NO_COLOR` |
| `CODEX_HUD_HIGH_CONTRAST` | `0` | `1` uses the terminal foreground for activity, model and auxiliary text. selected overview rows use reverse video and retain a `>` marker with `NO_COLOR` | `1` 用终端前景色显示活动、模型和辅助文字，取消淡化。概览选中行使用反显，`NO_COLOR` 下仍保留 `>` 选择标记 |
| `CODEX_HUD_HIDE_TITLES` | `0` | `1` hides prompt-derived session titles and uses separate overview snapshots without those titles. explicit `--label` values remain visible. Persists on reload. set `0` explicitly to disable | `1` 隐藏提示词生成的会话标题，使用不含这些标题的独立总览缓存。手动 `--label` 保留。重载沿用，显式设为 `0` 关闭 |
| `CODEX_HUD_LOG_FILE` | per-user default | Append HUD diagnostics (watcher/render/tracking errors) to this file. Defaults to `~/Library/Logs/codex-hud/hud.log` on macOS, `$XDG_STATE_HOME/codex-hud/hud.log` elsewhere. set `off` to discard them | 将 HUD 诊断信息（watcher/渲染/追踪错误）追加写入该文件。macOS 默认 `~/Library/Logs/codex-hud/hud.log`，其他平台为 `$XDG_STATE_HOME/codex-hud/hud.log`。设为 `off` 则丢弃 |
| `CODEX_HUD_NO_ATTACH` | `0` | Deprecated: force a new session instead of attaching | 已废弃：强制新建会话而不复用 |
| `CODEX_HUD_SHOW_OTHER_AGENT_SKILLS` | `0` | Legacy compatibility. `.agents` is included in Codex inventory, not counted separately | 保留兼容。`.agents` 已计入 Codex skill 清单，不再单列 |
| `CODEX_HUD_NOTIFY_CMD` | (unset) | Shell command run when a session starts needing a human — an approval wait, an interrupted turn, or a hit limit (`approval-needed` / `turn-interrupted` / `limit-reached`) — or finishes a turn of three minutes or longer (`turn-completed`, whose payload carries `turnDurationMs`. shorter turns end with you already watching). a turn Codex ends on an error fires `turn-failed` instead, whatever its length, with `turnDurationMs` and the provider's `error` (`code`, `message`) in the payload. The event JSON arrives on stdin and in `CODEX_HUD_EVENT_JSON`, the bare name in `CODEX_HUD_EVENT`. Fires on transitions only — the first observation after start or rebind seeds silently, and repeated observations of the same approval are limited to one notification per five minutes. Different pending calls/prompts in the same turn have independent approval identities. Example: `CODEX_HUD_NOTIFY_CMD='osascript -e "display notification \"$CODEX_HUD_EVENT\" with title \"codex-hud\""'` | 会话进入需要人来处理的状态——等待审批、回合被打断、撞上限额（`approval-needed` / `turn-interrupted` / `limit-reached`）——或跑完一个三分钟以上的回合（`turn-completed`，payload 带 `turnDurationMs`。更短的回合结束时你多半正看着屏幕）时执行的 shell 命令。被 Codex 以错误结束的回合不论长短都改发 `turn-failed`，payload 带 `turnDurationMs` 与提供方的 `error`（`code`、`message`）。事件 JSON 通过 stdin 与 `CODEX_HUD_EVENT_JSON` 传入，事件名单独放在 `CODEX_HUD_EVENT`。只在状态跃迁时触发——启动或换绑后的首次观察只记基线不通知，同一次审批的重复检测每五分钟至多通知一次。同一回合内不同待批调用或审批提示分别通知。示例：`CODEX_HUD_NOTIFY_CMD='osascript -e "display notification \"$CODEX_HUD_EVENT\" with title \"codex-hud\""'` |
| `CODEX_HUD_ASCII` | `0` | Use ASCII progress and status glyphs | 使用 ASCII 进度条和状态符号 |
| `CODEX_HUD_HYPERLINKS` | `1` | Set `0` at launch or reload to disable OSC 8 links. Basic terminals and `TERM=dumb` disable links automatically | 启动或重载时设为 `0` 可禁用 OSC 8 终端超链接。基础终端与 `TERM=dumb` 下自动禁用 |
| `NO_COLOR` | (unset) | Disable ANSI colors when nonempty | 设置非空值后禁用 ANSI 颜色 |
| `CODEX_HUD_AGENT_INACTIVITY_TIMEOUT_MS` | `900000` | Running-agent presentation timeout. positive safe integer milliseconds only | running agent 的界面 timeout。只接受正 safe integer 毫秒值 |
| `CODEX_HUD_CWD` | (unset) | Override working directory | 覆盖工作目录 |
| `CODEX_HOME` | `~/.codex` | Codex home directory | Codex home 目录 |
| `CODEX_SESSIONS_PATH` | (unset) | Override sessions directory | 覆盖 sessions 目录 |

## Polling / 轮询

For tracked rollout files, the interval is 250 ms while working, 500 ms for the first 30 seconds of quiet, 1.5 s thereafter and 4 s after ten idle minutes. Peer files use at least 1 s unless explicitly configured. A change of cadence preserves the last file identity. Discovery of new paths uses separate directory watches.

正在工作的日志每 250 毫秒检查一次，安静后的前 30 秒为 500 毫秒，随后为 1.5 秒。空闲 10 分钟后为 4 秒。总览中其他会话的轮询默认至少间隔 1 秒。自动间隔切换时保留上次文件状态。目录发现使用独立监听。

## Codex configuration / Codex 配置

The HUD reads Codex settings from `CODEX_HOME/config.toml`. It does not edit this file. / HUD 从此文件读取 Codex 设置，无需为 HUD 改写它。

```toml
model = "gpt-5.2-codex"
approval_policy = "on-request"
sandbox_mode = "workspace-write"

[mcp_servers.my-server]
command = ["node", "server.js"]
enabled = true
```
