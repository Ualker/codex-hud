# Configuration / 配置

[English](../README.md) · [中文](../README.zh.md) · [Runtime / 运行机制](RUNTIME.md)

Set display variables in the shell that starts the HUD. An ordinary `--reload --target SESSION` picks up the caller's display options. A cross-directory `--reload --all-dirs` replays the original command of each pane. Changing the shell environment alone does not update a running renderer. Saved display preferences take priority over defaults. Explicit `CODEX_HUD_TOOL_DETAILS=off` overrides the saved tool mode. The `i` panel lists the source of each preference without revealing label text or pin IDs.

在启动 HUD 的 shell 中设置显示变量。对指定会话运行普通重载可应用新显示选项，跨目录重载沿用每个窗格原有的启动命令。会话保存过的视图、布局等偏好优先于初始值。显式 `CODEX_HUD_TOOL_DETAILS=off` 优先于已保存的工具模式。按 `i` 查看偏好来源，来源列表隐藏标签正文和置顶 ID。不要手动设置 `CODEX_HUD_MAIN_PANE`、`CODEX_HUD_TMUX_SESSION`、`CODEX_HUD_TOGGLE_KEY` 或 `CODEX_HUD_SESSION_START`。

```bash
CODEX_HUD_LANG=zh codex-hud --new-session
CODEX_HUD_ANIMATION=0 CODEX_HUD_HIGH_CONTRAST=1 codex-hud --layout coexist
CODEX_HUD_HIDE_TITLES=1 CODEX_HUD_TOOL_DETAILS=off codex-hud --new-session
```

## Native Codex footer / 原生底栏

`codex-hud --native [resume]` uses the local Codex CLI status line provider (tested with 0.180.0 on macOS). Pass `--native` first. The launcher registers and selects the local stdio tool `codex-hud/statusline` through per-run `-c` arguments. It starts an embedded server with `--no-daemon` so the provider can read the current terminal width. Full-screen mode allows three rows. Explicit `--no-alt-screen` can cut the footer down to one. This mode needs no companion pane and does not support pane controls such as overview, reload or the visibility toggle.

在本机用 `codex-hud --native` 启动，恢复会话用 `codex-hud --native resume`。在 macOS 的 Codex CLI 0.180.0 上验证过。启动器通过本次进程的 `-c` 参数指定 MCP 服务和底栏，不会启用已有的其他状态栏服务。内嵌模式 `--no-daemon` 可以读取当前窗格宽度。默认启用全屏，显式加 `--no-alt-screen` 可能只剩一行。此模式没有独立窗格，总览、隐藏和重载命令只用于原来的 tmux HUD。

| Field | Meaning | 口径 |
| --- | --- | --- |
| `CTX` | Codex's used percentage and reported token counts | CLI 报告的已用百分比和原始用量。保留空间可能使百分比与直接相除的结果不同 |
| `5h`, `7d` | Remaining allowance, followed by time to reset when known | 同一额度池中各窗口的剩余比例和重置倒计时。已过期或来源不明确的值会隐藏 |
| `Cache` | Cached input divided by total thread input | 本会话累计缓存读取占累计输入的比例 |
| `tok/s`, `TTFT` | Estimated output per elapsed second between observed counts, and the last reported time to first token | 按工作期间累计输出量的变化估算速度，包含等待工具的时间。完成时可保留末次估算。首字延迟取最近一次完成事件的实测值 |
| `Agents`, `Plan`, `MCP`, `Skills` | Active children, plan progress, distinct MCP servers and skills observed in the current turn | 活跃子代理、计划进度和本轮记录中识别出的服务、技能去重数。日志不全时可能少计，未观察到就省略 |

The footer consumes the displayed thread's snapshot. Local Git and matching session logs enrich it asynchronously. A missing log never selects a different thread by directory. The provider honors `CODEX_HOME`, `CODEX_SESSIONS_PATH`, `CODEX_HUD_AGENT_INACTIVITY_TIMEOUT_MS` and `CODEX_HUD_HIDE_TITLES`. A managed pane supplies its own language, terminal theme, contrast, color and ASCII settings even when other panes share the daemon. Narrow splits drop the project or branch before the reasoning level. Low allowances turn amber at 25% left and red at 10% left.

原生快照提供当前线程、模型和用量。Git 分支和本地会话记录异步补充。只读匹配的线程，不按目录猜测。共享 Daemon 时，每个窗格分别使用自己的语言、主题、对比度、颜色及 ASCII 设置。窄屏会先隐藏目录或分支，尽量保留完整推理档位。额度剩余不超过 25% 时用橙色提醒，不超过 10% 时改用红色。

The optional Details shortcut requires an existing tmux `prefix S` binding to `codex-statusline --watch`. The launcher leaves the Details binding to the user. Only then does it publish formatted lines to `/tmp/codex-statusline-<uid>/<thread-id>.<pid>.json` (directory `0700`, file `0600`). A new thread in the same terminal replaces the previous file. On normal exit the provider removes only its own publications. These lines include the working directory and may include a session title. Set `CODEX_HUD_HIDE_TITLES=1` to omit titles.

在已绑定 `codex-statusline --watch` 的 tmux 中，按前缀键（默认 `Ctrl+B`），松开后按 `Shift+S`，按 `q` 返回。启动器不会安装详情快捷键。检测到绑定时才写入上面的临时文件，内容为详情文本，含工作目录和可选会话名，不保存原始快照或工具参数。切换会话或正常退出时仅删除自己发布的版本。设置 `CODEX_HUD_HIDE_TITLES=1` 隐藏会话名。

With [MCP discovery](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning), the Codex daemon can reuse one provider process for compatible sessions in the same directory. No extra setting is needed. Usage and quotas come from each request. Each thread has separate history, output speed and Details. A provider retains up to 64 views and releases a view after two minutes without reads. Legacy clients can still use `initialize`.

支持 MCP 服务发现的 Codex 可以让同目录、启动配置匹配的会话共用底栏进程，无需额外设置。用量和额度取自当次请求，历史、输出速度和详情按线程隔离。每个进程最多保留 64 个视图，两分钟未收到读取请求就释放对应视图。旧版客户端仍可用 `initialize`。

Managed providers share a 750 ms pane map for the same checkout, Codex data root and tmux socket. Queued frames share a single 30 ms wait for a slow refresh. A Git status for the same real directory is reusable for 3.5 seconds. Otherwise one reader checks HEAD without scanning the worktree. The embedded provider queries its own branch.

同一安装目录、Codex 数据目录和 tmux 服务下的原生底栏共享 750 毫秒内的窗格信息。刷新较慢时，同一进程排队的请求合计最多等 30 毫秒。同一实际目录可复用 3.5 秒内的 Git 状态，缺失时由一个进程查询 HEAD，无需扫描工作区。独立启动的内嵌底栏单独查询分支。

<a id="hot-switch"></a>
## Switch a running HUD / 运行中切换

```bash
codex-hud --switch native --all --dry-run
codex-hud --switch native --target SESSION
codex-hud --switch toggle
codex-hud --switch classic --all
codex-hud --reload-native --dry-run
codex-hud --reload-native
```

In a managed two-pane tmux window with a shared Codex CLI 0.180 daemon, press the prefix then `Shift+N` from the main pane. The companion stays alive behind tmux zoom. Automatic height changes pause while the window is zoomed. Switching back restores the split. An unbound `N` is installed on launch or first switch unless key installation is disabled. `--target` accepts a session name or pane ID. `--all` covers matching sessions on this tmux server, checkout and Codex data root. A blocked target yields a nonzero exit status.

在使用共享 Daemon 的双窗格会话中，从主窗格按 `Ctrl+b` 再按 `Shift+N`。首次切换或启动时在按键空闲且允许绑定时注册。旧 HUD 在后台保留，窗格放大期间暂停自动调高或调低，切回时恢复分屏。`--target` 可指定会话名或窗格编号。`--all` 按 tmux 服务、安装目录和 Codex 数据目录筛选，跨工作目录生效。有窗口受阻时返回非零退出码。

The first switch registers `[mcp_servers.codex-hud]` for this user and refreshes loaded threads. The switch uses the verified TUI's `/statusline` menu and restores the previous preference through version-checked configuration writes. A new client opened during selection may inherit the temporary setting. A later settings reload may restore the saved default. Repeat the switch if necessary. Keep the server registered while clients use it. Before uninstalling, return all clients to the default and remove the registration with `codex mcp remove codex-hud`.

首次启用会在用户配置中注册 `[mcp_servers.codex-hud]` 并刷新已加载的线程。命令通过 `/statusline` 选择服务，随即检查配置版本并恢复原来的偏好。切换瞬间新开的客户端可能读到临时选择。原窗口以后重新读取配置时可能恢复为默认底栏，可再次切换。回退后保留服务注册。彻底卸载前先让所有使用它的客户端切回默认，再用官方 CLI 执行 `codex mcp remove codex-hud`。

After an upgrade, use `--reload` for companion panes and `--reload-native` for the shared MCP provider. The latter requires an existing managed registration and verified panes. It checks the command, arguments, environment list and tmux socket against this installation. A version-checked write updates only `mcp_servers.codex-hud.args` with the build fingerprint. The daemon can then replace the provider across loaded threads. The command queries each verified thread for the build loaded at startup. It preserves drafts, zoom and the default provider. A preview checks registration and binding without writing settings or sending keys. Embedded `--native` launches use their own provider for the life of the process.

升级后用 `--reload` 重载分屏，用 `--reload-native` 重载共享的 MCP 底栏。后者要求已有托管注册和已确认归属的窗格，会校验启动命令、参数、环境变量列表及 tmux 套接字。仅在配置版本匹配时更新 `mcp_servers.codex-hud.args` 中的构建标识，让 Daemon 为已加载的线程替换服务。随后逐个核对已验证线程实际加载的版本。此操作保留草稿、缩放和默认底栏，不支持单线程重载。`--dry-run` 仅预检注册与归属，不写配置、不发按键。独立 `--native` 启动的内嵌服务随进程更新。

Prefix+N reports common blockers in the initiating tmux client. When Codex shows `enter copy & follow · esc clear`, Enter copies the selection. Press `Esc` to clear it before switching. The shortcut preserves the selection and drafts. Reload upgrades the exact old binding and leaves custom or removed keys alone.

快捷键会在触发切换的终端提示受阻原因。看到 `enter copy & follow · esc clear` 时，回车会复制所选文本。按 `Esc` 取消选择后再切换。快捷键会保留选区和草稿。重载时只升级完整匹配的旧绑定，保留用户自定义或已移除的快捷键。

Use an empty, focused composer and pause typing. Both directions wait for provider discovery to finish before moving the selection or confirming it. Drafts, approvals, ambiguous ownership, manual zoom and unsupported UI text can block switching. Codex 0.180 needs at least 60 columns to show the server and tool identifiers when selecting the native provider. Returning to the default works from 32 columns. Once selected, the footer adapts to smaller widths. With the managed native footer visible, Prefix+H points to Prefix+N and leaves the hidden overview alone. If interrupted in a menu, check the screen and close the menu before retrying. A forced inline transcript (`--no-alt-screen`) needs a full-screen client for a multi-row footer. Details use both TUI PID and thread ID.

请保持主窗格输入框为空并暂停键入。两个方向都会等 Codex 加载完服务列表再移动选项和确认。草稿、审批、归属不明、手动缩放或界面文案不匹配都可能阻止切换。Codex 0.180 选择原生底栏时需要至少 60 列才能核对服务和工具名，切回默认底栏支持 32 列起的窗口。切换成功后可以继续缩窄。原生底栏下按前缀再按 `Shift+H` 会提示切换方法，保留隐藏窗格的视图。若中途停在菜单，请确认界面后退出菜单再试。`--no-alt-screen` 启动的客户端需要重新以全屏模式打开才能显示多行。详情缓存按客户端 PID 和线程 ID 隔离。

## Data and privacy / 数据与隐私

The wrapper resolves the data roots for new sessions and checks their identity on reload. To switch accounts, launch a new Codex session with the desired data directories. An invalid explicit directory blocks launch. A missing default sessions tree can be created by the first turn.

新建会话时会保存实际数据目录，重载时会检查它与主进程使用的范围是否一致。要换账号，请在新目录配置下新开会话。自动标题、工具详情可分别隐藏，手动标签、项目名、路径与终端内的其他输出仍可能包含私人内容。请勿把凭据直接写入 `CODEX_HUD_NOTIFY_CMD`，建议调用独立脚本。

Automatic titles, tool summaries, provider errors and failure notifications share credential masking. Use `CODEX_HUD_HIDE_TITLES=1` together with `CODEX_HUD_TOOL_DETAILS=off` to hide automatic titles and tool targets. Manual labels, paths, project names and unrecognized free text can still identify a task. Existing private snapshots created by older versions expire through normal cache cleanup.

启动和定向重载时，`off` 会压过之前保存的 `full`，当前会话仍可按 `t` 切换。显式要求 `off` 复连时，若当前渲染器和偏好记录不能同时确认已隐藏，启动器会提示定向重载。错误摘要与失败通知共用凭据遮蔽规则。新总览缓存使用独立版本，旧文件按原有过期策略清理。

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
| `CODEX_HUD_TOOL_DETAILS` | `targets` | `targets` shows command heads, `full` shows sanitized summaries and `off` hides targets while retaining counts and outcomes. Press `t` or run `codex-hud --cycle-details` to cycle. Explicit `off` wins over saved preferences at launch. | `targets` 显示命令头，`full` 显示脱敏摘要，`off` 只保留计数与结果。按 `t` 或执行 `codex-hud --cycle-details` 切换。启动时显式 `off` 优先于保存的偏好。 |
| `CODEX_HUD_ANIMATION` | `1` | Set `0` for static activity glyphs. text status still updates | 设为 `0` 固定活动图标，保留文字状态变化 |
| `CODEX_HUD_MODE` | `single` | Initial display mode: `single` or `overview` | 初始显示模式：`single` 或 `overview` |
| `CODEX_HUD_THEME` | follows `CODEX_HUD_TMUX_STYLE` | `default`, `blue-purple` for dark terminals, or `blue-purple-light` for light terminals. Honors `NO_COLOR` | HUD 强调色可选 `default`、深色终端用的 `blue-purple` 和浅色终端用的 `blue-purple-light`，支持 `NO_COLOR` |
| `COLORFGBG` | terminal setting | The last color index hints at the terminal background. Explicit dark or light themes take precedence. | 默认按终端报告的背景色序号选择明暗，显式选择的深浅主题优先 |
| `CODEX_HUD_HIGH_CONTRAST` | `0` | `1` uses the terminal foreground for activity, model and auxiliary text. selected overview rows use reverse video and retain a `>` marker with `NO_COLOR` | `1` 用终端前景色显示活动、模型和辅助文字，取消淡化。概览选中行使用反显，`NO_COLOR` 下仍保留 `>` 选择标记 |
| `CODEX_HUD_HIDE_TITLES` | `0` | `1` hides prompt-derived session titles and uses separate overview snapshots without those titles. explicit `--label` values remain visible. Persists on reload. set `0` explicitly to disable | `1` 隐藏提示词生成的会话标题，使用不含这些标题的独立总览缓存。手动 `--label` 保留。重载沿用，显式设为 `0` 关闭 |
| `CODEX_HUD_LOG_FILE` | per-user default | Append HUD diagnostics (watcher/render/tracking errors) to this file. Defaults to `~/Library/Logs/codex-hud/hud.log` on macOS, `$XDG_STATE_HOME/codex-hud/hud.log` elsewhere. set `off` to discard them | 将 HUD 诊断信息（watcher/渲染/追踪错误）追加写入该文件。macOS 默认 `~/Library/Logs/codex-hud/hud.log`，其他平台为 `$XDG_STATE_HOME/codex-hud/hud.log`。设为 `off` 则丢弃 |
| `CODEX_HUD_NO_ATTACH` | `0` | Deprecated: force a new session instead of attaching | 已废弃：强制新建会话而不复用 |
| `CODEX_HUD_SHOW_OTHER_AGENT_SKILLS` | `0` | Legacy compatibility. `.agents` is included in Codex inventory, not counted separately | 保留兼容。`.agents` 已计入 Codex skill 清单，不再单列 |
| `CODEX_HUD_NOTIFY_CMD` | (unset) | Run a shell command for `approval-needed`, `turn-interrupted`, `limit-reached`, `turn-failed` and `turn-completed` (at least three minutes). The event name is in `CODEX_HUD_EVENT`. JSON goes to stdin and `CODEX_HUD_EVENT_JSON`. Finished turns can include `turnDurationMs` and sanitized failure `error`. First observation after startup or rebind is silent. Each approval has its own five-minute cooldown. | 需要审批、意外中断、额度耗尽、回合失败或完成时执行，正常完成要求至少三分钟。`CODEX_HUD_EVENT` 存放事件名，stdin 与 `CODEX_HUD_EVENT_JSON` 传递 JSON，结束时可附 `turnDurationMs` 和脱敏的 `error`。启动或换绑后的首次观测只记录基线。每个审批独立冷却五分钟。 |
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
