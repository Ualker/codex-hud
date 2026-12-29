# Configuration / 配置

[Codex HUD v2.0.1](../CHANGELOG.md)

[English](../README.md) · [中文](../README.zh.md) · [Runtime / 运行机制](RUNTIME.md)

Set display options in the launching shell. Targeted and same-directory reloads preserve omitted display settings and the polling interval. Set an explicit value to override, or an empty string to clear. Use `0` to disable title privacy or polling. Notification commands, log destinations and external skills and hook paths come from the caller. Cross-directory reloads reuse each session's entire saved environment. Session preferences can supersede initial display options. Press `i` in the panel to inspect their sources.

定向和同目录重载会保留各窗口未显式指定的显示设置和轮询间隔。传入新值可覆盖，传空字符串可清除。关闭隐藏标题或轮询需显式设为 `0`。通知命令、日志路径、外部技能和钩子路径取自调用方。跨目录重载沿用各会话保存的整份环境。已保存的界面偏好可能覆盖初始值，按 `i` 可查看来源。

```bash
CODEX_HUD_LANG=zh codex-hud --new-session
CODEX_HUD_ANIMATION=0 CODEX_HUD_HIGH_CONTRAST=1 codex-hud --layout coexist
CODEX_HUD_HIDE_TITLES=1 CODEX_HUD_TOOL_DETAILS=off codex-hud --new-session
```

## Native Codex footer / 原生底栏

A normal launch starts one managed tmux pane. The launcher uses the local shared daemon and registers `mcp_servers.codex-hud` in the current user's `CODEX_HOME/config.toml` if missing. Only an exact registration for the same Node, checkout, environment list and tmux socket can be updated. The daemon checks the config version before writing. The footer provider and alternate-screen preference are passed to this CLI invocation. Existing global `tui` preferences stay intact.

普通启动创建一个托管 tmux 窗格，使用本机共享 daemon。首次需要时会在当前用户的 `CODEX_HOME/config.toml` 添加 `mcp_servers.codex-hud`。覆盖前会核对配置版本，只有 Node、安装目录、环境变量清单和 tmux 套接字都匹配时才更新托管参数。底栏选择和全屏偏好仅对本次 CLI 生效，保留全局 `tui` 设置。

When two absolute Node paths resolve to the same running executable, the HUD keeps the registered path on reload. A different binary, custom arguments or another tmux socket will block the update.

如果两个 Node 绝对路径解析到当前运行的同一可执行文件，重载会保留原登记路径。不同的可执行文件、自定义参数或其他 tmux 套接字仍会阻止更新。

| Launch / 启动 | Behavior | 行为 |
| --- | --- | --- |
| `codex`, `codex-hud resume` | Shared provider with a panel. Falls back to an embedded provider if daemon setup fails or a personal registration conflicts. | 共享底栏服务及面板。共享服务不可用或同名注册冲突时，用内嵌服务。 |
| `codex-hud --hud-version [--json]` | Print the HUD version, Git revision and build status without starting Codex. `--version` alone goes to the CLI. | 显示 HUD 版本、Git 提交和构建状态，不启动 Codex。单独的 `--version` 交由 Codex CLI 处理。 |
| `codex-hud resume --help`, `codex-hud fork -h` | Forward CLI help and version flags directly. Option values and text after `--` stay literal. | 帮助和版本查询直接交给 Codex，不新建 HUD。选项值与 `--` 后的文字按原样传递。 |
| `codex-hud --no-daemon` | Embedded provider plus the panel. A profile or custom CLI config can also select this path. | 面板和内嵌底栏。指定配置档或临时配置也可能使用此路径。 |
| `codex-hud --native`, `codex-hud --native resume` | Local footer only, no managed panel or persistent registration. Put `--native` first. | 仅在本次启动内启用底栏，无托管面板，不写注册。把 `--native` 放在最前面。 |
| `--remote`, `--cloud` | Preserve the requested endpoint and authentication. With `--native`, the launcher warns and continues without the local footer. | 保留指定的远端和认证参数。与 `--native` 合用时先提示，再继续连接，跳过本地底栏。 |

| Field | Meaning | 口径 |
| --- | --- | --- |
| `CTX` | Used context. Counts appear beside the percentage only when the two agree, accounting for reserved tokens where applicable. Details retain the raw counts. | 已用上下文。只有在扣除预留空间后或按原始数值计算的比例和百分比一致时，才并列显示分子分母。原始用量可在详情查看 |
| `5h`, `7d` | Remaining allowance, followed by time to reset when known | 同一额度池中各窗口的剩余比例和重置倒计时。已过期或来源不明确的值会隐藏 |
| `Side` | The side chat’s own usage. Closing `/side` keeps the main HUD on the active thread, including a `/fork` branch. | 旁路会话自身的用量。关闭 `/side` 后，主窗格仍跟随原会话或当前 `/fork` 分支。 |
| `Cache` | Cached input divided by total thread input | 本会话累计缓存读取占累计输入的比例 |
| `tok/s`, `TTFT` | Estimated output per elapsed second between observed counts, and the last reported time to first token | 按工作期间累计输出量的变化估算速度，包含等待工具的时间。完成时可保留末次估算。首字延迟取最近一次完成事件的实测值 |
| `Agents`, `Plan`, `MCP`, `Skills` | Active children, plan progress, distinct MCP servers and skills observed in the current turn | 活跃子代理、计划进度和本轮记录中识别出的服务、技能去重数。日志不全时可能少计，未观察到就省略 |

The footer consumes the displayed thread's snapshot. Local Git and matching session logs enrich it asynchronously. A missing log never selects a different thread by directory. The provider honors `CODEX_HOME`, `CODEX_SESSIONS_PATH`, `CODEX_HUD_AGENT_INACTIVITY_TIMEOUT_MS` and `CODEX_HUD_HIDE_TITLES`. A managed pane supplies its own language, terminal theme, contrast, color and icon settings even when other panes share the daemon. Narrow splits drop the project or branch before the reasoning level. CTX shows usage. A divider separates it from the remaining allowances before the shared “left” label can appear. The Unicode meters use solid and hollow cells, and ASCII uses `#` and `-`. Context turns amber at 75% used and red at 90%. Allowances turn amber at 25% left and red at 10%.

原生快照提供当前线程、模型和用量。Git 分支和本地会话记录异步补充。只读匹配的线程，不按目录猜测。共享 Daemon 时，每个窗格分别使用自己的语言、主题、对比度、颜色及图标设置。窄屏会先隐藏目录或分支，尽量保留完整推理档位。CTX 表示已用，5h 和 7d 表示剩余。窄窗优先用分隔线区分两组数字，空间足够时再加上“剩余”。Unicode 进度条用实心和空心格，ASCII 用 `#` 和 `-`。上下文已用达到 75% 时显示橙色，达到 90% 时显示红色。额度剩余不超过 25% 时用橙色提醒，不超过 10% 时改用红色。

## Panel and keys / 面板和按键

Press the tmux prefix, then `Shift+H` for Overview or `Shift+S` for Current. The installer leaves personal bindings intact, including an existing `codex-statusline --watch` details viewer. Key hints require the default `Ctrl+b` prefix and enough width. `codex-hud --panel` and `--details` take an optional `--target SESSION` or `--target %PANE`. The command waits for the popup to close. Use the shortcut on the intended terminal if more than one client is attached. One panel at a time can control a session.

按前缀键后用 `Shift+H` 打开总览，`Shift+S` 打开当前页。已有的个人绑定会保留，包括独立的 `codex-statusline --watch`。前缀为默认 `Ctrl+b` 且宽度足够时，底栏会提示可用键位。`codex-hud --panel` 和 `--details` 可用 `--target` 指定完整会话名或窗格 ID，命令等到弹窗关闭才返回。多个客户端连接时请直接在目标终端按键，同一会话一次只接受一个面板的操作。

Use `o`, `s`, `a`, `f` and `B` for Overview, Current, Agents, Attention and History. When several terminals share a session, the shortcut identifies the client by PID and creation time. Navigation checks the client again immediately before switching. If this cannot be verified, use the shortcut on the intended terminal.

Press `v` to preview sample data at the main pane’s real width and height. The popup may crop the right side. Press `s` to cycle through agents, weekly quota only, no quota, exhaustion, binding, log failure, disconnection and synchronization. On the glyph page, `u` selects standard Unicode and keeps the progress bars. Sample selection is temporary. Use `i` for icons, `t` for theme, `h` for height, `b` for high contrast, `g` for glyphs and `c` for a simulated 48-column split. In Overview, `V` previews another selected live HUD’s icons, theme, height, contrast and footer colors. `Enter` saves only these display settings to the current window when a shared provider and color are active. `Esc`, `q` or `v` cancels. Embedded providers and color-disabled terminals show settings for the next launch. Privacy, locale, paths, commands and the source window stay unchanged.

Outside the preview, `i` inspects the selected target. The overview can show `@branch` for similar projects using the branch recorded at startup. `CODEX_HUD_HIDE_TITLES=1` hides that hint and automatic titles. Manual labels stay visible. In Current press `r` to refresh or `R` to see recovery instructions. Neither sends input to Codex. In Overview `*` marks a pin and `+` an unread item. `f` opens live peers needing attention. `n` and `N` move through matching items, including log-only sessions.

用 `o`、`s`、`a`、`f`、`B` 直达总览、当前、子代理、待办和历史。多个终端同时连接时，快捷键会记录发起客户端的 PID 和创建时间，跳转前再核验一次。无法确认时请在目标终端直接按快捷键。

按 `v` 用示例数据预览主窗格实际宽高下的底栏，弹窗较窄时可能裁掉右侧。按 `s` 轮看子代理、仅周额度、无额度、额度耗尽、绑定中、日志读取失败、采集器未连接和同步中八种示例。字形页按 `u` 切回标准 Unicode，保留进度条。示例选择不会保存。按 `i` 切换图标，`t` 切换主题，`h` 切换高度，`b` 切换高对比度，`g` 检查真实字形和进度条，`c` 模拟 48 列分屏。总览中按 `V` 预览选中在线 HUD 的图标、主题、高度、对比度和底栏配色。共享底栏启用颜色时，`Enter` 只把这几项应用到当前窗口。不会复制语言、隐私、目录或命令，也不会改动来源窗口。`Esc`、`q` 或 `v` 取消。内嵌底栏或禁用颜色时，可按预览给出的设置启动新窗口。

平时按 `i` 查看选中目标。总览中 `@分支` 取自会话启动记录，供区分同名项目。`CODEX_HUD_HIDE_TITLES=1` 会隐藏分支与自动标题，保留手动标签。在当前窗口的检查页按 `r` 刷新，`R` 查看恢复步骤，两者均不会向 Codex 发送输入。总览中 `*` 表示置顶，`+` 表示未读。按 `f` 查看其他在线会话的待办，`n` 和 `N` 在匹配的待处理项之间跳转，包含纯日志会话。

In Current, the native snapshot supplies the model, reasoning level and service tier. Until it arrives, only values observed for the active session can appear. Global defaults can differ from this invocation. Explicit access warnings remain visible.

当前页的模型、推理档位和服务档位取自原生快照。快照还没到时，只展示当前会话已确认的值，避免把全局默认值误当成本次启动参数。已确认的完全访问警示仍会保留。

The local panel uses a private Unix socket under `/tmp/codex-hud-panels-UID`. Details are formatted text in `/tmp/codex-statusline-UID/THREAD.TUI_PID.json`. That file can contain the working directory, thread ID and title. It excludes raw snapshots, prompts and tool arguments. The panel rejects stale, mismatched and world-readable publications. The external viewer can consume the same data.

面板经 `/tmp/codex-hud-panels-UID` 下的私有套接字连接本机观察进程。详情以格式化文字写入 `/tmp/codex-statusline-UID/线程ID.TUI进程号.json`，可能含工作目录、线程标识和标题，不写入原始快照、提示词或工具参数。过期、身份不符或权限过宽的文件不会显示。独立详情查看器可读取同一份数据。

With [MCP discovery](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning), the Codex daemon can reuse one provider process for compatible sessions in the same directory. No extra setting is needed. Usage and quotas come from each request. Each thread has separate history, output speed and Details. A provider retains up to 64 views and releases a view after 45 seconds without reads or when another verified thread replaces it on the same TUI generation. Legacy clients can still use `initialize`.

支持 MCP 服务发现的 Codex 可以让同目录、启动配置匹配的会话共用底栏进程，无需额外设置。用量和额度取自当次请求，历史、输出速度和详情按线程隔离。每个进程最多保留 64 个视图，45 秒未收到读取请求，或同一终端进程已确认切换线程时，释放原视图。旧版客户端仍可用 `initialize`。

Managed providers share a 750 ms pane map for the same checkout, Codex data root and tmux socket. Queued frames share a single 30 ms wait for a slow refresh. A Git status for the same real directory is reusable for 3.5 seconds. Otherwise one reader checks HEAD without scanning the worktree. The embedded provider queries its own branch.

同一安装目录、Codex 数据目录和 tmux 服务下的原生底栏共享 750 毫秒内的窗格信息。刷新较慢时，同一进程排队的请求合计最多等 30 毫秒。同一实际目录可复用 3.5 秒内的 Git 状态，缺失时由一个进程查询 HEAD，无需扫描工作区。独立启动的内嵌底栏单独查询分支。

In Overview, `/` previews matches. `Enter` saves the selection and a second `Enter` opens it. When the selected window changes or disappears, choose again with `j` or `k`. `Esc` from Help or inspection restores the previous page and cursor. With a custom tmux prefix, use that prefix for the configured shortcuts. The footer hides the literal `Ctrl+b` hint.

在总览用 `/` 预览搜索结果，`Enter` 确认选择，再按一次打开。目标换绑或消失后用 `j`、`k` 重选。从帮助或检查页按 `Esc` 返回时保留原页码和光标。自定义 tmux 前缀时，使用实际前缀触发已绑定的快捷键，底栏会隐藏 `Ctrl+b` 提示。

## Updates and session recovery / 更新与会话恢复

```bash
codex-hud --list
codex-hud --reload --all-dirs --outdated --dry-run
codex-hud --reload --all-dirs --outdated
codex-hud --reload-native --dry-run
codex-hud --reload-native
codex-hud --doctor --strict
```

`--reload` verifies the environment, observer and thread, then replaces the observer while Codex continues. `--reload-native` probes the shared provider on each verified thread. If a worker still reports an old build, it refreshes the managed registration and checks again. Embedded providers update on the next launch. Reattaching preserves the layout. Cross-directory reloads skip old splits.

`--reload` 核验归属、环境、运行依赖和原线程后仅替换观察进程。`--reload-native` 逐线程检查共享底栏正在执行的构建。若仍有进程报告旧版，会刷新托管的注册并再次核验。内嵌底栏随下次启动更新。复连保留原布局，跨目录重载跳过旧分屏。

### Reopen a saved conversation / 重新打开已保存的对话

The launcher supplies `tui.status_line_provider` to the foreground Codex process. This keeps the HUD selected across `/resume` and `/new` without changing the ordinary Codex default. A HUD reload cannot add arguments to a running CLI. If an older process lacks the override, save your draft and finish any active work before exiting Codex. In a fresh terminal in the original project and Codex home, run `codex-hud resume` and select the saved conversation.

启动器把 `tui.status_line_provider` 作为本次 Codex 进程的参数传入。`/resume` 和 `/new` 会沿用原生底栏，普通 Codex 的默认设置保持不变。重载 HUD 无法给正在运行的 CLI 补启动参数。旧进程缺少该参数时，先保存草稿、等任务结束后退出 Codex。再用新终端进入原项目，沿用原来的 `CODEX_HOME`，运行 `codex-hud resume` 选择已保存的对话。

## Uninstall / 卸载

Preview the affected observers, shortcuts and aliases with `codex-hud-uninstall --dry-run` or `./uninstall.sh --dry-run`. Install, sync, upgrade and uninstall commands accept `--help` and reject unknown options before making changes.

用 `codex-hud-uninstall --dry-run` 或 `./uninstall.sh --dry-run` 预览涉及的观察进程、快捷键和别名。安装、同步、升级和卸载命令都支持 `--help`，遇到未知参数会在修改前退出。

`codex-hud-uninstall` stops verified HUD processes and removes managed aliases. It keeps the Codex panes and MCP settings. After those sessions exit, use `codex mcp get codex-hud` to verify the entry still points to this checkout. Only remove a matching entry with `codex mcp remove codex-hud` before deleting the checkout.

`codex-hud-uninstall` 停止已核验归属的 HUD 进程，移除托管别名，保留 Codex 主窗格和 MCP 设置。等相关会话退出后，先用 `codex mcp get codex-hud` 核对路径。仅当登记仍指向本目录时，才用 `codex mcp remove codex-hud` 移除它，再删除安装目录。

Installation and sync record custom zsh and fish configuration paths in `~/.codex-hud-backup-aliases.paths` so removal can find the right files even if `ZDOTDIR` or `XDG_CONFIG_HOME` changes. For older installations without a record, run the uninstaller with the original environment. Open a new shell to pick up restored aliases.

安装或同步时，自定义 zsh、fish 配置文件的实际路径会登记在 `~/.codex-hud-backup-aliases.paths`。之后即使 `ZDOTDIR` 或 `XDG_CONFIG_HOME` 改变，卸载也能定位原文件。老版本未登记过的自定义路径需在原环境卸载。卸载后新开终端即可使用恢复的别名。

## Data and privacy / 数据与隐私

The wrapper resolves the data roots for new sessions and checks their identity on reload. To switch accounts, launch a new Codex session with the desired data directories. An invalid explicit directory blocks launch. A missing default sessions tree can be created by the first turn.

新建会话时会保存实际数据目录，重载时会检查它与主进程使用的范围是否一致。要换账号，请在新目录配置下新开会话。自动标题、工具详情可分别隐藏，手动标签、项目名、路径与终端内的其他输出仍可能包含私人内容。请勿把凭据直接写入 `CODEX_HUD_NOTIFY_CMD`，建议调用独立脚本。

`CODEX_HUD_TOOL_DETAILS=off` overrides saved tool text on launch and targeted reload. Private reattachment and relaunching inside the managed pane check the live observer. If its privacy settings cannot be confirmed, the launcher stops. Use the same privacy options with `--new-session` in a separate terminal. Set `CODEX_HUD_HIDE_TITLES=1` before launching an embedded provider. Its inherited privacy settings cannot be tightened in place. Keep credentials out of `CODEX_HUD_NOTIFY_CMD`. Session settings are visible to the owner of the tmux server.

启动和定向重载时 `CODEX_HUD_TOOL_DETAILS=off` 优先于已保存的工具偏好。带隐私要求复连或在原主窗格重新启动时，都会核验正在运行的观察进程。无法确认时停止复用。请在独立终端用相同隐私选项和 `--new-session` 启动。内嵌底栏继承启动环境，需要隐藏标题时请在新建会话前设置 `CODEX_HUD_HIDE_TITLES=1`。tmux 服务的拥有者可以读取会话设置。

## Environment / 环境变量

| Variable | Default | English | 中文 |
| --- | --- | --- | --- |
| `CODEX_HUD_LANG` | `en` | Use `zh` for Chinese HUD text. Tool names, models and diagnostic keys stay unchanged. | 设为 `zh` 后使用中文界面，工具、模型和诊断字段保留原名。 |
| `CODEX_HUD_LAYOUT` | `standard` | Use `coexist` for more compact details. Press `c` to switch. | 选择 `coexist` 使用紧凑详情，按 `c` 切换。 |
| `CODEX_HUD_LABEL` | unset | Manual title, also set with `--label` or `r`. | 手动标签，也可用 `--label` 或 `r` 设置。 |
| `CODEX_HUD_TMUX_STYLE` | `default` | Per-session tmux style, also set with `--tmux-style`. | 该会话的 tmux 风格，也可用 `--tmux-style` 指定。 |
| `CHOKIDAR_USEPOLLING` | `0` | Set `1` for polling. An explicit `0` restores native file events. Saved across reloads. | 设为 `1` 开启轮询。重载保留原选择，显式 `0` 恢复系统监听。 |
| `CHOKIDAR_INTERVAL` | adaptive | A positive millisecond interval overrides the adaptive polling schedule. | 在轮询模式下，正整数毫秒值覆盖自动间隔。 |
| `CODEX_SYSTEM_SKILLS_DIR` | system | System skill directory override. | 覆盖系统技能目录。 |
| `CODEX_ADMIN_SKILLS_DIR` | system | Admin skill directory override. | 覆盖管理员技能目录。 |
| `CODEX_SYSTEM_HOOKS_FILE` | system | System hooks file override. | 覆盖系统钩子文件。 |
| `CODEX_ADMIN_HOOKS_FILE` | system | Admin hooks file override. | 覆盖管理员钩子文件。 |
| `CODEX_HUD_MOUSE` | `1` | Enable mouse mode in this tmux session. | 允许此 tmux 会话接收鼠标事件。 |
| `CODEX_HUD_DETAILS` | `compact` | HUD density: `compact` or `full`. press `d` with the HUD focused | HUD 信息量：`compact` / `full`，聚焦后按 `d` 切换 |
| `CODEX_HUD_AUTO_ATTACH` | `0` | By default only bare interactive launches reattach automatically. `1` also permits reattachment with arguments. | 默认仅无参数时自动复连。设为 `1` 后带参数也可复连。 |
| `CODEX_HUD_ALTERNATE_SCREEN` | `1` | Allow the tmux alternate screen in the managed window. | 托管窗口的 tmux 备用屏幕。 |
| `CODEX_HUD_BIND_TOGGLE` | `auto` | Install free H and S bindings. `0` skips installation. `1` can replace H only. | 默认仅使用空闲的 H 和 S。`0` 跳过安装，`1` 仅允许覆盖 H。 |
| `CODEX_HUD_TOOL_DETAILS` | `targets` | Show command heads, `full` for sanitized summaries, `off` to hide targets. Press `t` to cycle. | 默认只显示命令头，`full` 显示脱敏摘要，`off` 隐藏目标。按 `t` 切换。 |
| `CODEX_HUD_ANIMATION` | `1` | Set `0` for static activity glyphs. text status still updates | 设为 `0` 固定活动图标，保留文字状态变化 |
| `CODEX_HUD_THEME` | follows `CODEX_HUD_TMUX_STYLE` | `default`, `blue-purple` for dark terminals, or `blue-purple-light` for light terminals. Honors `NO_COLOR` | HUD 强调色可选 `default`、深色终端用的 `blue-purple` 和浅色终端用的 `blue-purple-light`，支持 `NO_COLOR` |
| `COLORFGBG` | terminal setting | The last color index hints at the terminal background. Explicit dark or light themes take precedence. | 默认按终端报告的背景色序号选择明暗，显式选择的深浅主题优先 |
| `CODEX_HUD_HIGH_CONTRAST` | `0` | `1` increases contrast for empty meter cells and uses the terminal foreground for activity, model and auxiliary text. Selected overview rows use reverse video and retain a `>` marker with `NO_COLOR` | `1` 增强空心格的对比度，用终端前景色显示活动、模型和辅助文字。概览选中行使用反显，`NO_COLOR` 下仍保留 `>` 选择标记 |
| `CODEX_HUD_HIDE_TITLES` | `0` | `1` hides prompt-derived session titles and uses separate overview snapshots without those titles. explicit `--label` values remain visible. Persists on reload. set `0` explicitly to disable | `1` 隐藏提示词生成的会话标题，使用不含这些标题的独立总览缓存。手动 `--label` 保留。重载沿用，显式设为 `0` 关闭 |
| `CODEX_HUD_LOG_FILE` | per-user default | Append HUD diagnostics (watcher/render/tracking errors) to this file. Defaults to `~/Library/Logs/codex-hud/hud.log` on macOS, `$XDG_STATE_HOME/codex-hud/hud.log` elsewhere. set `off` to discard them | 将 HUD 诊断信息（watcher/渲染/追踪错误）追加写入该文件。macOS 默认 `~/Library/Logs/codex-hud/hud.log`，其他平台为 `$XDG_STATE_HOME/codex-hud/hud.log`。设为 `off` 则丢弃 |
| `CODEX_HUD_NO_ATTACH` | `0` | Deprecated: force a new session instead of attaching | 已废弃：强制新建会话而不复用 |
| `CODEX_HUD_SHOW_OTHER_AGENT_SKILLS` | `0` | Legacy compatibility. `.agents` is included in Codex inventory, not counted separately | 保留兼容。`.agents` 已计入 Codex skill 清单，不再单列 |
| `CODEX_HUD_NOTIFY_CMD` | (unset) | Run a shell command for `approval-needed`, `turn-interrupted`, `limit-reached`, `turn-failed` and `turn-completed` (at least three minutes). The event name is in `CODEX_HUD_EVENT`. JSON goes to stdin and `CODEX_HUD_EVENT_JSON`. Finished turns can include `turnDurationMs` and sanitized failure `error`. First observation after startup or rebind is silent. Each approval has its own five-minute cooldown. | 需要审批、意外中断、额度耗尽、回合失败或完成时执行，正常完成要求至少三分钟。`CODEX_HUD_EVENT` 存放事件名，stdin 与 `CODEX_HUD_EVENT_JSON` 传递 JSON，结束时可附 `turnDurationMs` 和脱敏的 `error`。启动或换绑后的首次观测只记录基线。每个审批独立冷却五分钟。 |
| `CODEX_HUD_ICONS` | `standard` | Portable Unicode and color blocks. Use `nerd` for a terminal with a patched font, or `ascii` for plain symbols. | 默认保留彩色色块和 Unicode 进度条。终端已配置 Nerd Font 时可用 `nerd`，需要简单符号时用 `ascii`。 |
| `CODEX_HUD_DEFAULT_ICONS` | unset | Sets a launch default when `CODEX_HUD_ICONS` is absent. Reload keeps each window's selection. | 只为未指定图标的新窗口设置默认值，重载时保留各窗口的选择。 |
| `CODEX_HUD_FOOTER_HEIGHT` | `auto` | Use `stable` for three rows when space permits. Codex 0.180 allows one row below 15 pane rows, two at 15–20 and three at 21 or more. | `stable` 在工作和空闲时都尽量保留三行。Codex 0.180 的窗格不足 15 行时，底栏用一行优先显示用量，15～20 行时显示两行，达到 21 行后恢复三行。 |
| `CODEX_HUD_COLORS` | unset | Optional native footer colors, for example `'accent=#8BC9FF,ctx=#71DDFF,5h=#84EECC,7d=#C6ACFF'`. Use a unique subset of these keys and six hex digits per color. Warnings, high contrast and `NO_COLOR` take priority. | 可选的原生底栏配色。四个键分别控制强调色、上下文、5 小时和 7 天额度。可只填部分键，不能重复。使用 `#RRGGBB`，告警、高对比度和禁色优先。 |
| `CODEX_HUD_METRICS` | `speed,ttft,cache` | Order or omit optional telemetry. Use `cache,speed` for two metrics or `none` to hide all three. | 按顺序显示可选指标。可用 `cache,speed` 只显示缓存与速度，或用 `none` 隐藏三项。 |
| `CODEX_HUD_ASCII` | `0` | `1` overrides the icon mode. Explicitly reloading with only `CODEX_HUD_ICONS` clears a previous ASCII override. | `1` 优先使用 ASCII 进度条和状态符号。重载时单独指定 `CODEX_HUD_ICONS` 会清除继承的 ASCII 开关。 |
| `CODEX_HUD_HYPERLINKS` | `1` | Set `0` at launch or reload to disable OSC 8 links. Basic terminals and `TERM=dumb` disable links automatically | 启动或重载时设为 `0` 可禁用 OSC 8 终端超链接。基础终端与 `TERM=dumb` 下自动禁用 |
| `NO_COLOR` | (unset) | Disable ANSI colors when nonempty | 设置非空值后禁用 ANSI 颜色 |
| `CODEX_HUD_AGENT_INACTIVITY_TIMEOUT_MS` | `900000` | Timeout for an active turn in milliseconds. Use a positive safe integer. A pending start has a separate two-minute limit. | 运行中的子代理超过该时长无活动后隐藏。只接受正安全整数，单位为毫秒。等待首次启动另有两分钟上限。 |
| `CODEX_HOME` | `~/.codex` | Codex home directory | Codex home 目录 |
| `CODEX_SESSIONS_PATH` | (unset) | Override sessions directory | 覆盖 sessions 目录 |

## Polling / 轮询

Use the same `main` code on macOS and Linux. If the filesystem drops events or inotify runs out of watches, set `CHOKIDAR_USEPOLLING=1` in the shell or service that launches the HUD. Include it in a non-interactive launch if that shell does not read your rc file. Check `watcher polling` in a reload preview and `runtime.resources.subscriptions.pollMs` in `--doctor --json`.

macOS 和 Linux 共用 `main`。挂载目录漏事件或 inotify 资源不足时，在启动 HUD 的 shell 或服务中设置 `CHOKIDAR_USEPOLLING=1`。非交互入口可能不读 shell 配置，需要显式传入。重载预览中可看 `watcher polling`，运行中可用 `--doctor --json` 查看 `runtime.resources.subscriptions.pollMs`。

```bash
CHOKIDAR_USEPOLLING=1 codex-hud --new-session
CHOKIDAR_USEPOLLING=0 codex-hud --reload --target SESSION --dry-run
```

If the OS reports a watch limit or unsupported file notifications, affected subscriptions switch to polling independently. This includes `config.toml` and shell snapshots. See `runtime.resources.subscriptions.configPolling` and `shellPolling`. File changes during config and log handoff trigger a recheck. The next reload still uses the original polling preference. The bound session and overview fall back independently. Inspect `pollMs` and `overviewPollMs` under `runtime.resources.subscriptions`. A reload retries native notifications unless polling was requested. Mounts that silently lose events still need an explicit `CHOKIDAR_USEPOLLING=1`.

当系统报告监听资源不足或不支持文件通知时，受影响的订阅会独立改用轮询，配置与日志会补查一次。`runtime.resources.subscriptions` 下的 `configPolling` 和 `shellPolling` 分别表示配置文件和 shell 快照是否在轮询。当前会话和总览独立处理，实际间隔分别看 `runtime.resources.subscriptions` 下的 `pollMs` 和 `overviewPollMs`。未指定轮询时，重载会重试系统监听。挂载目录静默丢事件时仍需主动设置 `CHOKIDAR_USEPOLLING=1`。

For tracked rollout files, the interval is 250 ms while working, 500 ms for the first 30 seconds of quiet, 1.5 s thereafter and 4 s after ten idle minutes. Peer files use at least 1 s unless explicitly configured. A change of cadence preserves the last file identity. Discovery of new paths uses separate directory watches.

正在工作的日志每 250 毫秒检查一次，安静后的前 30 秒为 500 毫秒，随后为 1.5 秒。空闲 10 分钟后为 4 秒。总览中其他会话的轮询默认至少间隔 1 秒。自动间隔切换时保留上次文件状态。目录发现使用独立监听。
