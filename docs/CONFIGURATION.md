# Configuration / 配置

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

When two absolute Node paths resolve to the same running executable, recovery and reload keep the registered path. A different binary, custom arguments or another tmux socket will block the update.

如果两个 Node 绝对路径解析到当前运行的同一可执行文件，恢复和重载会保留原登记路径。不同的可执行文件、自定义参数或其他 tmux 套接字仍会阻止更新。

| Launch / 启动 | Behavior | 行为 |
| --- | --- | --- |
| `codex`, `codex-hud resume` | Shared provider with a panel. Falls back to an embedded provider if daemon setup fails or a personal registration conflicts. | 共享底栏服务及面板。共享服务不可用或同名注册冲突时，用内嵌服务。 |
| `codex-hud --no-daemon` | Embedded provider plus the panel. A profile or custom CLI config can also select this path. | 面板和内嵌底栏。指定配置档或临时配置也可能使用此路径。 |
| `codex-hud --native`, `codex-hud --native resume` | Local footer only, no managed panel or persistent registration. Put `--native` first. | 仅在本次启动内启用底栏，无托管面板，不写注册。把 `--native` 放在最前面。 |
| `--remote`, `--cloud` | Preserve the requested endpoint and authentication. The launcher does not install a provider on an external server. | 原样传递指定的远端和认证参数，不在外部服务上安装底栏。 |

| Field | Meaning | 口径 |
| --- | --- | --- |
| `CTX` | Used context. Counts appear beside the percentage only when the two agree, accounting for reserved tokens where applicable. Details retain the raw counts. | 已用上下文。只有在扣除预留空间后或按原始数值计算的比例和百分比一致时，才并列显示分子分母。原始用量可在详情查看 |
| `5h`, `7d` | Remaining allowance, followed by time to reset when known | 同一额度池中各窗口的剩余比例和重置倒计时。已过期或来源不明确的值会隐藏 |
| `Cache` | Cached input divided by total thread input | 本会话累计缓存读取占累计输入的比例 |
| `tok/s`, `TTFT` | Estimated output per elapsed second between observed counts, and the last reported time to first token | 按工作期间累计输出量的变化估算速度，包含等待工具的时间。完成时可保留末次估算。首字延迟取最近一次完成事件的实测值 |
| `Agents`, `Plan`, `MCP`, `Skills` | Active children, plan progress, distinct MCP servers and skills observed in the current turn | 活跃子代理、计划进度和本轮记录中识别出的服务、技能去重数。日志不全时可能少计，未观察到就省略 |

The footer consumes the displayed thread's snapshot. Local Git and matching session logs enrich it asynchronously. A missing log never selects a different thread by directory. The provider honors `CODEX_HOME`, `CODEX_SESSIONS_PATH`, `CODEX_HUD_AGENT_INACTIVITY_TIMEOUT_MS` and `CODEX_HUD_HIDE_TITLES`. A managed pane supplies its own language, terminal theme, contrast, color and icon settings even when other panes share the daemon. Narrow splits drop the project or branch before the reasoning level. Context turns amber at 75% used and red at 90%. Allowances turn amber at 25% left and red at 10%.

原生快照提供当前线程、模型和用量。Git 分支和本地会话记录异步补充。只读匹配的线程，不按目录猜测。共享 Daemon 时，每个窗格分别使用自己的语言、主题、对比度、颜色及图标设置。窄屏会先隐藏目录或分支，尽量保留完整推理档位。上下文已用达到 75% 时显示橙色，达到 90% 时显示红色。额度剩余不超过 25% 时用橙色提醒，不超过 10% 时改用红色。

## Panel and keys / 面板和按键

Press the tmux prefix, then `Shift+H` for Overview or `Shift+S` for Current. The installer leaves personal bindings intact, including an existing `codex-statusline --watch` details viewer. Key hints require the default `Ctrl+b` prefix and enough width. `codex-hud --panel` and `--details` take an optional `--target SESSION` or `--target %PANE`. The command waits for the popup to close. Use the shortcut on the intended terminal if more than one client is attached. One panel at a time can control a session.

按前缀键后用 `Shift+H` 打开总览，`Shift+S` 打开当前页。已有的个人绑定会保留，包括独立的 `codex-statusline --watch`。前缀为默认 `Ctrl+b` 且宽度足够时，底栏会提示可用键位。`codex-hud --panel` 和 `--details` 可用 `--target` 指定完整会话名或窗格 ID，命令等到弹窗关闭才返回。多个客户端连接时请直接在目标终端按键，同一会话一次只接受一个面板的操作。

In the panel press `v` for a synthetic footer. Cycle `i` for icons, `t` for theme, `h` for height, `g` for actual glyphs and `c` for a 48-column split. `Esc`, `q` or `v` cancels. With a shared provider and color enabled, `Enter` saves icons, theme and height to this window. The simulated width stays in the preview. Embedded providers and color-disabled terminals show settings to use at launch. For simultaneous windows on the same thread the shared footer uses their common display options.

Outside the preview, `i` inspects the selected target. In Current press `r` to refresh or `R` to see recovery instructions. Neither sends input to Codex. In Overview `*` marks a pin and `+` an unread item. `f` opens live peers needing attention. `n` and `N` move through matching items, including log-only sessions.

在面板内按 `v` 用示例数据预览底栏。按 `i` 切换图标，`t` 切换主题，`h` 切换高度，`g` 查看实际字形，`c` 模拟 48 列。`Esc`、`q` 或 `v` 取消。在启用颜色的共享底栏上，`Enter` 把图标、主题和高度保存到当前窗口。模拟宽度仅供预览。内嵌底栏或禁用颜色时，请按预览给出的设置启动新窗口。多个窗口打开同一会话时，共享底栏取各窗口都能显示的设置。

平时按 `i` 查看选中目标。在当前窗口的检查页按 `r` 刷新，`R` 查看恢复步骤，两者均不会向 Codex 发送输入。总览中 `*` 表示置顶，`+` 表示未读。按 `f` 查看其他在线会话的待办，`n` 和 `N` 在匹配的待处理项之间跳转，包含纯日志会话。

In Current, the native snapshot supplies the model, reasoning level and service tier. Until it arrives, only values observed for the active session can appear. Global defaults can differ from this invocation. Explicit access warnings remain visible.

当前页的模型、推理档位和服务档位取自原生快照。快照还没到时，只展示当前会话已确认的值，避免把全局默认值误当成本次启动参数。已确认的完全访问警示仍会保留。

The local panel uses a private Unix socket under `/tmp/codex-hud-panels-UID`. Details are formatted text in `/tmp/codex-statusline-UID/THREAD.TUI_PID.json`. That file can contain the working directory, thread ID and title. It excludes raw snapshots, prompts and tool arguments. The panel rejects stale, mismatched and world-readable publications. The external viewer can consume the same data.

面板经 `/tmp/codex-hud-panels-UID` 下的私有套接字连接本机观察进程。详情以格式化文字写入 `/tmp/codex-statusline-UID/线程ID.TUI进程号.json`，可能含工作目录、线程标识和标题，不写入原始快照、提示词或工具参数。过期、身份不符或权限过宽的文件不会显示。独立详情查看器可读取同一份数据。

With [MCP discovery](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning), the Codex daemon can reuse one provider process for compatible sessions in the same directory. No extra setting is needed. Usage and quotas come from each request. Each thread has separate history, output speed and Details. A provider retains up to 64 views and releases a view after two minutes without reads. Legacy clients can still use `initialize`.

支持 MCP 服务发现的 Codex 可以让同目录、启动配置匹配的会话共用底栏进程，无需额外设置。用量和额度取自当次请求，历史、输出速度和详情按线程隔离。每个进程最多保留 64 个视图，两分钟未收到读取请求就释放对应视图。旧版客户端仍可用 `initialize`。

Managed providers share a 750 ms pane map for the same checkout, Codex data root and tmux socket. Queued frames share a single 30 ms wait for a slow refresh. A Git status for the same real directory is reusable for 3.5 seconds. Otherwise one reader checks HEAD without scanning the worktree. The embedded provider queries its own branch.

同一安装目录、Codex 数据目录和 tmux 服务下的原生底栏共享 750 毫秒内的窗格信息。刷新较慢时，同一进程排队的请求合计最多等 30 毫秒。同一实际目录可复用 3.5 秒内的 Git 状态，缺失时由一个进程查询 HEAD，无需扫描工作区。独立启动的内嵌底栏单独查询分支。

## Updates and migration / 更新与迁移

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

### One-way migration / 单向迁移

```bash
codex-hud --list
codex-hud --migrate --target SESSION --dry-run
codex-hud --migrate --target SESSION
codex-hud --doctor --strict
```

Replace `SESSION` with the exact session name or its main pane ID. Run from another terminal on the same tmux server. The initial migration requires a verified two-pane layout. Both migration and restoration require a shared Codex daemon and managed HUD registration. Keep the Codex prompt empty and focused. Avoid typing until the command finishes. A preview checks ownership and reads the current screen without sending input. With the default Codex 0.180 footer, allow 100 columns and 25 rows for Command Center. The migration checks its shortcuts, opens the session list and exits without selecting a session or sending Enter. This refreshes the live footer even when provider discovery times out. It sets `tui.status_line_provider` only for that refresh and restores the original value with a version check. An already visible HUD footer needs no input.

将 `SESSION` 换成完整会话名或主窗格编号，在同一 tmux 服务的另一个终端执行。首次迁移适用于归属可核实的旧双窗格。首次迁移和后续恢复都需要共享 Codex 服务和本项目托管的底栏注册。请聚焦主窗格，保持输入框为空，等命令结束再打字。预检只核对归属和界面。若显示 Codex 0.180 默认底栏，请留出至少 100 列和 25 行。迁移会核对 Command Center 快捷键，打开会话列表再退出，不按回车、不选择会话。即使服务列表查询超时，也能用这个方式刷新底栏。仅在刷新期间临时设置 `tui.status_line_provider`，随后核对版本并恢复原值。已有新版底栏时无需操作界面。

Drafts, selections, pending approvals, manual zoom and ambiguous ownership block migration. The old HUD stays in place until the new observer independently identifies the original connection, its panel responds and the native footer is visible. If the old client cannot meet these conditions, save your draft and use `codex-hud resume` after it exits.

有未发送的草稿、文本选区、待确认操作、手动缩放或归属不明确时会停止。新观察进程须独立确认原连接，面板须应答，底栏须已显示，随后才移除旧 HUD 窗格。若旧客户端不支持，先保存草稿，待它结束后用 `codex-hud resume` 恢复原对话。

New launches pin the provider with a process argument. An in-place migration preserves the running process, so it lacks that argument. Opening `/resume` (even cancelling it) or `/new` can reload the ordinary Codex preference. After the observer verifies a default footer at an empty prompt, a temporary tmux reading shows used context and remaining 5h/7d quotas. While `Binding` is visible, wait for the connection log and history to catch up before restoring the footer. `-` means no verified CTX reading. Expired quotas are omitted. No keys are sent for detection, fallback or normal reloads.

Automatic fallback requires a single unlinked window and pane, an ungrouped session, the standard bottom status layout, `status-right-length` of at least 38, and no session-local right override. After reserving the left budget, the smaller of pane and client width must leave 24 cells. The layout expands at 29 and 38 cells. The observer releases its temporary format when the native footer returns, ownership is lost or the layout changes. Repeat the migration preview above to restore the full footer. A migrated target keeps its observer.

新启动的 `codex-hud` 用进程参数固定底栏。原地迁移的旧进程没有这个参数，打开 `/resume`（包括取消）或执行 `/new` 都可能让 Codex 重读普通底栏设置。输入框为空且观察进程确认回退后，tmux 临时显示已用 CTX 和 5h、7d 剩余额度。看到 `Binding` 时请等连接记录和历史读取跟上再恢复完整底栏。`-` 表示还没有可核实的 CTX，过期额度会隐藏。自动检测、临时显示和普通重载都不发送按键。

自动回退要求未分组的会话、单个未链接窗口和单窗格、标准底部状态栏、`status-right-length` 至少 38 列，且会话没有自定义 `status-right`。取客户端与窗格的较小宽度，扣除左侧预留后，至少还要有 24 列。可用宽度达到 29、38 列时依次恢复更多说明。原生底栏恢复、归属失效或布局改变时会撤下临时格式。用前述迁移命令预检并恢复完整底栏，保留已有观察进程。

### Interrupted preference changes / 底栏偏好恢复

Only explicit migration or recovery can temporarily select the status line provider. The HUD records the previous value, target, operation ID, process ID and versions in `$CODEX_HOME/.codex-hud-preference.json` with mode `0600`. A lost reply triggers a fresh read and a guarded restore. If the process exits first, run `codex-hud --recover-preference --dry-run` in the same Codex home. If the preview confirms the original preference or a safe restore, repeat without `--dry-run`. A live owner, unknown write version or intervening edit can prevent automated restoration. Check `tui.status_line_provider` in the user configuration, then rerun the preview. Leave the record intact until the preference is verified.

只有显式迁移和恢复命令可能临时切换底栏服务。写入前，HUD 在 `$CODEX_HOME/.codex-hud-preference.json` 用 `0600` 权限记录原值、目标、操作 ID、进程号及配置版本。写入回执丢失时会重新读取配置并核对后恢复。若进程意外退出，在同一 Codex 数据目录下运行 `codex-hud --recover-preference --dry-run`。预检确认可以恢复或原值已经生效时，再去掉 `--dry-run` 执行。原进程仍在、写入版本未确认或配置被另行编辑时，工具不会强行覆盖。请核对用户配置中的 `tui.status_line_provider` 后重新预检，确认前保留恢复记录。

## Uninstall / 卸载

`codex-hud-uninstall` stops verified HUD processes and removes managed aliases. It keeps the Codex panes and MCP settings. After those sessions exit, use `codex mcp get codex-hud` to verify the entry still points to this checkout. Only remove a matching entry with `codex mcp remove codex-hud` before deleting the checkout.

`codex-hud-uninstall` 停止已核验归属的 HUD 进程，移除托管别名，保留 Codex 主窗格和 MCP 设置。等相关会话退出后，先用 `codex mcp get codex-hud` 核对路径。仅当登记仍指向本目录时，才用 `codex mcp remove codex-hud` 移除它，再删除安装目录。

## Data and privacy / 数据与隐私

The wrapper resolves the data roots for new sessions and checks their identity on reload. To switch accounts, launch a new Codex session with the desired data directories. An invalid explicit directory blocks launch. A missing default sessions tree can be created by the first turn.

新建会话时会保存实际数据目录，重载时会检查它与主进程使用的范围是否一致。要换账号，请在新目录配置下新开会话。自动标题、工具详情可分别隐藏，手动标签、项目名、路径与终端内的其他输出仍可能包含私人内容。请勿把凭据直接写入 `CODEX_HUD_NOTIFY_CMD`，建议调用独立脚本。

`CODEX_HUD_TOOL_DETAILS=off` overrides saved tool text on launch and targeted reload. A private attach checks live observer preferences. Set `CODEX_HUD_HIDE_TITLES=1` before launching an embedded provider. Its inherited privacy settings cannot be tightened in place. Keep credentials out of `CODEX_HUD_NOTIFY_CMD`. Session settings are visible to the owner of the tmux server.

启动和定向重载时 `CODEX_HUD_TOOL_DETAILS=off` 优先于已保存的工具偏好。带隐私要求复连时会核验实际观察进程。内嵌底栏继承启动环境，需要隐藏标题时请在新建会话前设置 `CODEX_HUD_HIDE_TITLES=1`。tmux 服务的拥有者可以读取会话设置。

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
| `CODEX_HUD_HIGH_CONTRAST` | `0` | `1` uses the terminal foreground for activity, model and auxiliary text. selected overview rows use reverse video and retain a `>` marker with `NO_COLOR` | `1` 用终端前景色显示活动、模型和辅助文字，取消淡化。概览选中行使用反显，`NO_COLOR` 下仍保留 `>` 选择标记 |
| `CODEX_HUD_HIDE_TITLES` | `0` | `1` hides prompt-derived session titles and uses separate overview snapshots without those titles. explicit `--label` values remain visible. Persists on reload. set `0` explicitly to disable | `1` 隐藏提示词生成的会话标题，使用不含这些标题的独立总览缓存。手动 `--label` 保留。重载沿用，显式设为 `0` 关闭 |
| `CODEX_HUD_LOG_FILE` | per-user default | Append HUD diagnostics (watcher/render/tracking errors) to this file. Defaults to `~/Library/Logs/codex-hud/hud.log` on macOS, `$XDG_STATE_HOME/codex-hud/hud.log` elsewhere. set `off` to discard them | 将 HUD 诊断信息（watcher/渲染/追踪错误）追加写入该文件。macOS 默认 `~/Library/Logs/codex-hud/hud.log`，其他平台为 `$XDG_STATE_HOME/codex-hud/hud.log`。设为 `off` 则丢弃 |
| `CODEX_HUD_NO_ATTACH` | `0` | Deprecated: force a new session instead of attaching | 已废弃：强制新建会话而不复用 |
| `CODEX_HUD_SHOW_OTHER_AGENT_SKILLS` | `0` | Legacy compatibility. `.agents` is included in Codex inventory, not counted separately | 保留兼容。`.agents` 已计入 Codex skill 清单，不再单列 |
| `CODEX_HUD_NOTIFY_CMD` | (unset) | Run a shell command for `approval-needed`, `turn-interrupted`, `limit-reached`, `turn-failed` and `turn-completed` (at least three minutes). The event name is in `CODEX_HUD_EVENT`. JSON goes to stdin and `CODEX_HUD_EVENT_JSON`. Finished turns can include `turnDurationMs` and sanitized failure `error`. First observation after startup or rebind is silent. Each approval has its own five-minute cooldown. | 需要审批、意外中断、额度耗尽、回合失败或完成时执行，正常完成要求至少三分钟。`CODEX_HUD_EVENT` 存放事件名，stdin 与 `CODEX_HUD_EVENT_JSON` 传递 JSON，结束时可附 `turnDurationMs` 和脱敏的 `error`。启动或换绑后的首次观测只记录基线。每个审批独立冷却五分钟。 |
| `CODEX_HUD_ICONS` | `standard` | Portable Unicode and color blocks. Use `nerd` for a terminal with a patched font, or `ascii` for plain symbols. | 默认保留彩色色块和 Unicode 进度条。终端已配置 Nerd Font 时可用 `nerd`，需要简单符号时用 `ascii`。 |
| `CODEX_HUD_DEFAULT_ICONS` | unset | Sets a launch default when `CODEX_HUD_ICONS` is absent. Reload keeps each window's selection. | 只为未指定图标的新窗口设置默认值，重载时保留各窗口的选择。 |
| `CODEX_HUD_FOOTER_HEIGHT` | `auto` | Use `stable` for three rows when space permits. Codex 0.180 allows one row below 15 pane rows, two at 15–20 and three at 21 or more. | `stable` 在工作和空闲时都尽量保留三行。Codex 0.180 的窗格不足 15 行时，底栏用一行优先显示用量，15～20 行时显示两行，达到 21 行后恢复三行。 |
| `CODEX_HUD_METRICS` | `speed,ttft,cache` | Order or omit optional telemetry. Use `cache,speed` for two metrics or `none` to hide all three. | 按顺序显示可选指标。可用 `cache,speed` 只显示缓存与速度，或用 `none` 隐藏三项。 |
| `CODEX_HUD_ASCII` | `0` | `1` overrides the icon mode. Explicitly reloading with only `CODEX_HUD_ICONS` clears a previous ASCII override. | `1` 优先使用 ASCII 进度条和状态符号。重载时单独指定 `CODEX_HUD_ICONS` 会清除继承的 ASCII 开关。 |
| `CODEX_HUD_HYPERLINKS` | `1` | Set `0` at launch or reload to disable OSC 8 links. Basic terminals and `TERM=dumb` disable links automatically | 启动或重载时设为 `0` 可禁用 OSC 8 终端超链接。基础终端与 `TERM=dumb` 下自动禁用 |
| `NO_COLOR` | (unset) | Disable ANSI colors when nonempty | 设置非空值后禁用 ANSI 颜色 |
| `CODEX_HUD_AGENT_INACTIVITY_TIMEOUT_MS` | `900000` | Running-agent presentation timeout. positive safe integer milliseconds only | running agent 的界面 timeout。只接受正 safe integer 毫秒值 |
| `CODEX_HOME` | `~/.codex` | Codex home directory | Codex home 目录 |
| `CODEX_SESSIONS_PATH` | (unset) | Override sessions directory | 覆盖 sessions 目录 |

## Polling / 轮询

Use the same `main` code on macOS and Linux. If the filesystem drops events or inotify runs out of watches, set `CHOKIDAR_USEPOLLING=1` in the shell or service that launches the HUD. Include it in a non-interactive launch if that shell does not read your rc file. Check `watcher polling` in a reload preview and `runtime.resources.subscriptions.pollMs` in `--doctor --json`.

macOS 和 Linux 共用 `main`。挂载目录漏事件或 inotify 资源不足时，在启动 HUD 的 shell 或服务中设置 `CHOKIDAR_USEPOLLING=1`。非交互入口可能不读 shell 配置，需要显式传入。重载预览中可看 `watcher polling`，运行中可用 `--doctor --json` 查看 `runtime.resources.subscriptions.pollMs`。

```bash
CHOKIDAR_USEPOLLING=1 codex-hud --new-session
CHOKIDAR_USEPOLLING=0 codex-hud --reload --target SESSION --dry-run
```

If the OS reports a watch limit or unsupported file notifications, the affected log subscriptions automatically switch to polling and recheck their files. The bound session and overview fall back independently. Inspect `pollMs` and `overviewPollMs` under `runtime.resources.subscriptions`. A reload retries native notifications unless polling was requested. Mounts that silently lose events still need an explicit `CHOKIDAR_USEPOLLING=1`.

当系统报告监听资源不足或不支持文件通知时，受影响的日志会自动改用轮询并立即补查一次。当前会话和总览独立处理，实际间隔分别看 `runtime.resources.subscriptions` 下的 `pollMs` 和 `overviewPollMs`。未指定轮询时，重载会重试系统监听。挂载目录静默丢事件时仍需主动设置 `CHOKIDAR_USEPOLLING=1`。

For tracked rollout files, the interval is 250 ms while working, 500 ms for the first 30 seconds of quiet, 1.5 s thereafter and 4 s after ten idle minutes. Peer files use at least 1 s unless explicitly configured. A change of cadence preserves the last file identity. Discovery of new paths uses separate directory watches.

正在工作的日志每 250 毫秒检查一次，安静后的前 30 秒为 500 毫秒，随后为 1.5 秒。空闲 10 分钟后为 4 秒。总览中其他会话的轮询默认至少间隔 1 秒。自动间隔切换时保留上次文件状态。目录发现使用独立监听。
