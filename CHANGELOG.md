# Changelog / 更新记录

## Unreleased / 待发布

- Add Windows native footer support (`scripts/windows-setup.mjs`, `bin/codex-hud-win.mjs`), extended-path normalization (`\\?\`), and dynamic parent-console size tracking so Windows Terminal width and height resizes reflow the footer instead of staying fixed at `120x30`.
- Fall back to the verified thread's observed runtime permission (`sandbox_policy` / `permission_profile` or live CLI policy before the first turn) when Codex omits `thread.permissions` on shared remote daemons (`--remote unix://` with `--sandbox danger-full-access`).
- 新增 Windows 原生底栏支持（`scripts/windows-setup.mjs`、`bin/codex-hud-win.mjs`）、`\\?\` 扩展路径兼容，以及父控制台动态宽高探测，修复 Windows Terminal 拉宽/拉窄时底栏锁死在 `120×30` 布局的问题。
- 当 Codex 在共享 daemon（`--remote unix://`）配合 `--sandbox danger-full-access` 下省略 `thread.permissions` 时，回退显示当前已核验会话观测到的运行期权限（rollout 权限或首轮前的实时 CLI 权限参数），并在原生快照提供权限时保持原生值优先。

## v2.0.1

- Keep the main HUD visible when Codex archives a persisted `/side` chat. Follow normal `/fork` branches, including after a nested side chat, observer reload or daemon reconnect.
- Show the side chat’s own usage with a `Side` marker when its type is confirmed. Keep side chats out of the project overview.
- Allow an explicit `--reload --target` upgrade to recover a missing binding when the foreground thread and process can be independently verified.
- 修复 `/side` 归档后主会话 HUD 消失的问题。普通 `/fork` 会切换到新分支，在分支里开关 `/side`、重载观察进程或重连 daemon 后仍能跟随该分支。
- 已确认的旁路会话显示 `Side` 和自身用量，项目总览只列主任务。
- 旧版丢失绑定时，可用 `--reload --target` 定向升级。新版须独立核实前台会话和进程才能恢复绑定。

## v2.0.0

- After `/resume`, recheck thread ownership and the current log before showing details. Keep overlapping providers and late snapshots from restoring an older selection.
- Keep quota windows, spending decisions and observation times isolated by pool across long tool outputs. Match late events to the right turn and avoid counting a tool result twice.
- Retire stalled agent starts, reduce idle file reads and keep active descendants visible. Improve meter contrast and separate context from quota on narrow footers.
- Keep the selected target through search and restore the previous page after Help or inspection. Preserve pane IDs in narrow views. Preview removal with `codex-hud-uninstall --dry-run` and remember nonstandard shell paths.
- `/resume` 切换后重新核验归属和日志路径。多个底栏进程交接或采集结果迟到时，保留新会话的详情。
- 长工具输出后分池保留额度窗口、支出控制状态和观测时间。迟到的用量归回原回合，同一次工具回执只计一次。
- 清理卡在启动中的子代理状态，减少空闲文件读取，保留活跃后代。提高进度条对比度，窄窗分隔上下文与额度。
- 搜索期间固定预览目标，退出帮助和检查页时恢复之前的位置。窄窗保留窗格号。新增 `codex-hud-uninstall --dry-run` 卸载预览，记住非默认 shell 配置路径。

- Codex HUD now uses a native footer and one managed tmux pane. The legacy split and its migration commands are retired. Save any draft before reopening a conversation with `codex-hud resume`.
- `codex-hud --hud-version [--json]` distinguishes the source release, Git revision and installed build. The window inspector shows the running observer's release. The release command updates the lockfile and all current guides together.
- Codex HUD 现使用原生底栏和单个托管窗格。旧分屏和原地迁移命令已移除。旧窗口请先保存草稿，再用 `codex-hud resume` 恢复对话。
- `codex-hud --hud-version [--json]` 区分源码版本、Git 提交和磁盘构建。窗口检查页显示观察进程启动时的版本。升版命令同步更新锁文件和现役文档。

## 2026-12-29

- Recheck the active thread on panel open and on `r`. Hide previous details in narrow splits and copy mode. Cancel delayed detail writes on a rejected binding and isolate account quotas across thread changes.
- Keep alerts, remaining weekly quota and full-access indicators legible. Preview eight scenarios with `s` and return to standard Unicode with `g` then `u`. Overview counts distinct sessions and disambiguates similar projects by pane and recorded branch.
- Keep config and shell snapshot updates working when native file watches run out. Reduce idle discovery work, release closed panel data, pass CLI help through directly, and distinguish saved registration from live provider evidence. Run a real Codex smoke test on code changes.
- 打开面板和按 `r` 时重新核验当前会话。修复窄窗、复制模式下短暂显示旧详情的问题。归属被拒绝后立即撤销待写入的详情，切换会话时隔离额度池。
- 窄窗优先保留告警，优化单周额度和完全访问权限的显示。预览页按 `s` 切换八种示例，按 `g`、`u` 选标准 Unicode。总览按会话统计状态，用窗格编号和启动时分支区分同名项目。
- 文件监听资源耗尽时，配置文件和 shell 快照可自动转为轮询。减少空会话后台查询，释放长期关闭的面板数据。帮助和版本查询直接交给 Codex，诊断分开报告注册和运行证据。代码更新自动运行真实 Codex 冒烟测试。

- Keep verified new threads connected before the first message. Empty sessions no longer show `Unlinked` after five seconds or trigger a fallback history scan.
- 修复新会话空闲 5 秒后误报 `Unlinked` 的问题。已核实归属的空会话保持就绪，首条消息前省去底栏的额外历史扫描。
- Retire in-place split migration, temporary provider changes and the tmux usage fallback. Reopen saved conversations with `codex-hud resume`. Footer reports now count only visible states and provider builds.
- 移除旧分屏原地迁移、临时修改底栏偏好和 tmux 用量回退。已保存的对话可通过 `codex-hud resume` 重新打开。底栏汇总只统计显示状态和服务构建。

## 2026-12-28

- Fit the native footer to the available rows. Short panes keep context and remaining quota visible on one line and restore the multi-line layout when enlarged.
- 原生底栏随窗格高度调整。矮窗口用单行优先显示上下文和剩余额度，拉高后自动恢复多行。
- Recover interrupted temporary footer preferences with version checks. Stage observer reloads until the replacement proves the same Codex connection. Check effective settings, visible fallback width and duplicate-window routing.
- Add window health and recovery guidance, a glyph test, window-specific themes and icons, fixed footer height and ordered metrics. Load the panel on demand and coalesce detail writes. Preserve label suffixes and guard Enter after view changes.
- 临时底栏偏好支持版本核对与中断恢复。重载时先核实候选进程的连接，诊断会检查生效配置、临时用量的实际宽度及多窗口归属。
- 新增窗口健康检查、恢复指引、字形检查、窗口级主题与图标、稳定高度和指标排序。面板按需加载，详情写入合并。标签满长时保留原文，切页后拦截紧邻的回车。

- Detect default footers after `/resume` and `/new` in migrated sessions. Show temporary tmux usage where supported and guard manual recovery on macOS and Linux. Keep the ordinary Codex preference intact.
- Keep recovery available after a reload resolves the same Node executable through a different symlink.
- Use portable icons by default. Preview themes, widths and icon sets with `v`. Align context, remaining quota and active agent counts across views.
- Reuse verified observer activity for shared footers, preserve display preferences on reload and reject unverified session termination. Add per-footer diagnostics, local report comparison and a native runtime benchmark.
- 旧窗口在 `/resume` 或 `/new` 后回退时，可在 tmux 临时查看用量，按需在 macOS 和 Linux 原地恢复。普通 Codex 的默认设置保持不变。
- 定向重载使用指向同一 Node 的其他符号链接时，仍可恢复完整底栏，保留原注册路径。
- 默认使用无需专用字体的图标，按 `v` 可预览配色、宽度和图标。统一已用上下文、剩余额度及活跃子代理的口径。
- 共享底栏复用已核实的观察进程数据，重载保留显示偏好，结束会话前核实归属。新增逐窗格诊断、跨环境汇总和原生运行时基准。

- Migrate a verified split in place with `--migrate --target SESSION`. The same command restores the native footer if the migrated client later reloads its preferences. Recheck stale shared footer workers even when their version tag is current.
- Release the panel when its terminal disconnects on macOS. Report panel opening and closing on the next diagnostic tick.
- 用 `--migrate --target SESSION` 原地升级指定旧分屏，保留前台 Codex 和原线程。若旧进程重读设置后恢复默认底栏，可用同一条命令修复。即使底栏服务登记的版本号正确，重载时也会检查实际运行版本。
- 修复 macOS 终端意外断开后面板仍被占用的问题。面板打开和关闭会在下一次状态采样时上报。

- Use one native footer and an on-demand panel for managed sessions. Prefix H opens Overview. Prefix S opens Current if available. A click or Enter on the first visible `[me]` row works while other sessions are still loading. The new launcher retires the previous split toggle described below.
- Reload the observer without restarting Codex. Retain the original thread and draft, preserve an explicit polling choice and skip older split sessions in cross-directory sweeps.
- 默认使用一个原生底栏，按需打开总览或当前会话。首帧即可点击 `[me]` 或按回车进入当前页。单独重载观察进程时保留主窗格、原线程和轮询选择。下列旧分屏切换方式已退役。

- Switch an existing tmux HUD with `Prefix+N` or `--switch native|classic`. Verify the original client and footer before changing the layout. / 为现有 tmux 会话增加原生底栏热切换，核对客户端和底栏后再切换布局，支持按会话预检和回退。

## 2026-12-27

- Add `codex-hud --native` for an adaptive MCP footer in the current Codex terminal. The default launcher and existing tmux sessions keep their behavior. / 新增 `codex-hud --native`，在 Codex 输入框下显示随宽度调整的原生状态栏，默认启动方式和已有 tmux 会话保持原样。

## 2026-12-26

- Separate daemon generations, keep per-database recovery progress and reject conflicting PID evidence. / 区分同秒重启的进程，分别保留日志库分页进度，PID 复用且证据冲突时等待复核。
- Isolate navigation history per client (`B`), verify search targets, add temporary focus (`z`) and order attention items by urgency and wait time. / 按客户端保留跳转历史，核对搜索目标，新增临时专注，待办按优先级和等待时间排列。
- Recover large failures and guard replayed turn endings. Add five recent failures, timing, agent hierarchy, settings and binding history. / 修复长回执与过期终态，补充最近失败、耗时、子代理树、配置来源和归属历史。
- Honor explicit tool privacy and mask more credential forms. Reject non-regular inputs without blocking. / 显式隐藏工具详情优先，扩充凭据脱敏，防止特殊文件阻塞。
- Preserve renderer PATH on bulk reload, protect reused panes, recover from split changes and ignore activity-only updates during identity checks. / 批量重载保留 PATH，保护复用窗格，支持分屏后恢复，避免实时状态变化干扰身份检查。
- Correct quota resets, align tail reads and deduplicate notifications. Reuse inactive quota scans and expose rendering and CPU metrics. / 按额度窗口判断重置，修正尾读边界和通知去重，复用冷日志核验，增加绘制及 CPU 统计。

- Recheck inferred connection ownership after a daemon restart. Page through older logs and busy subagent histories. / 服务重启后重新验证推导的归属，分页处理长历史和大量子代理。
- Guard reload and uninstall operations with pane identity and data scope. / 重载前复核进程与数据范围，卸载后保留主窗格并撤销管理登记。
- Keep failure evidence and question state across log replay. Withdraw stale agent activity on tracking errors. / 重放日志时保留失败证据与问题状态，跟踪失败时撤销旧的子代理计时。
- Redact quoted credentials and signed URLs. Add `--doctor --share`. / 补充复杂引号、凭据和签名链接脱敏，支持本地导出诊断汇总。
- Add `b`, `v` and `CODEX_HUD_LANG=zh`. Improve narrow layouts, failure details, agent activity and plan navigation. / 新增返回、收起和可选中文界面，优化窄窗、失败详情、子代理活动与计划阅读。
- Update changed terminal rows only. Adapt polling, rotate overview work and move large agent scans off the main thread. / 按行更新终端，动态调整轮询间隔，公平调度总览，将大日志的子代理扫描移到后台。

## Earlier changes

| Date | Change |
|------|--------|
| 2026-09-24 | Managed daemon: a TUI's startup probe connection (`experimentalFeature/list` only) no longer takes its pane's pairing, which left new panes unbound for 15 minutes; the daemon connection now decides before the pane's own log rows, and the agents overview's rows no longer bind a pane to another pane's session; HUDs hand the daemon connection ledger on through a state file, so a reloaded HUD keeps a long session whose early log rows Codex has pruned (it showed the thread the pane had left, or nothing); a TUI running its own app-server beside a daemon binds by its own rows again and stays out of the daemon's pairing |
| 2026-09-23 | codex 0.156 managed daemon (`features.daemon_auto_start`): each pane binds through its own daemon connection (`app_server.connection_id`, paired by the TUI's connect time, else by launch order) instead of the pane process tree, which held no thread for most panes and every pane's threads for the one that launched the daemon; daemon clients never fall back to shell snapshots or the cwd guess |
| 2026-09-10 | Cold binding prefers established sessions; stale working phases probe process liveness; list shares one process snapshot; reload/startup failures return nonzero; RC symlinks, modes and repeat installs preserved; compact HUD with independent `d` details, no wheel mode changes, title before uptime; CI includes 74server |
| 2026-09-05 | Rollout changes paint at once (fs.watch + wake re-arms the render tick); row budget rebuilt as fill-back with the environment row merging onto row 1; content-fitted pane height; mouse reporting (click toggles, wheel cycles details, no more copy-mode freeze); session title from the first prompt on row 1 and in the overview; verified-safe glyph set and a per-frame spinner; `Turn:` label; unknown-record note names the type; slow-probe note; builtins dropped from command heads; process-tree and Codex-pid caches replace most `ps` spawns; git refresh on tool completion; shared account-quota/git snapshots across HUDs; slow collectors in-process (no worker isolate); `Prefix+H` installed while unbound; `--cycle-details`; `--list` marks the newest session; `--doctor` reports the notify hook |
| 2026-09-03 | codex 0.153 `token_usage_record` whitelisted |
| 2026-09-02 | Failed-turn phase and `turn-failed` notification; exhaustion snapshots keep their windows; quota row states what remains; 24h-baseline forecast gate |
| 2026-08-28 | Per-window burn-rate series (0.150 5h/weekly swap); `exec` display name; session row dims under a fresh prompt; same-directory workdir omitted; argv certification |
| 2026-08-24 | Token carry-over across batches; every consumed variable baked into the pane command; `/new` fresh-prompt detection; 0.149 subcommands passed through; `turn-completed` notification; shared burn-rate baseline; launch flags read off the live process |
| 2026-08-20 | Quota scan walks past degenerate snapshots; `HUD updated on disk` notice; `CODEX_HUD_NOTIFY_CMD`; reset countdown; burn-rate forecast; `Codex exited` detection |
| 2026-08-19 | Quota row survives exhaustion; `Fast: ?` resolves on a complete scan; `--kill` scoped to the newest session; last-turn duration; `--doctor` shows the log; stream-error interruption detection |
| 2026-08-13 | 0.147 code-mode tool details and exit codes; `codex` subcommands passed through; full session id; overview quota and cold-start row |
| 2026-08-12 | Quota expiry and account-wide source; row-budget layout; overview lists open HUDs; bounded first read; provisional frame; calm quota; overview addresses; `--list` details |
| 2026-08-05 | Ctrl+C in the pane; remain-on-exit; `--reload --all`; first frame before collectors; render memoization; worker respawn |
| 2026-08-04 | Command heads for execution tools in `targets` mode, parse-queue/malformed-line freeze fixes, chokidar 5 watcher repair (midnight-safe), async session probes, tracking-error backoff, OSC 8 hyperlinks, aligned overview columns |
| 2026-07-30 | Incremental protocol parsing, async collector caches, health/rate/turn state, Unicode width, privacy, and HUD controls |
| 2026-07-12 | Document authoritative subagent activity, timeout semantics, and overview filtering |
| 2026-04-09 | Add quick install/sync/upgrade/uninstall commands |
| 2026-04-09 | Bind HUD session to current tmux pane; display reasoning effort |
| 2026-02-09 | Keep Codex pane focused after resize; refine mouse-scroll defaults |
| 2026-02-09 | Update session attach defaults and scrollback config |

## 历史更新

| 日期 | 变更 |
|------|------|
| 2026-09-24 | managed daemon：TUI 启动时的探测连接（只调 `experimentalFeature/list`）不再抢走 pane 的配对——新开的 pane 曾因此 15 分钟不显示会话；daemon 连接先于 pane 自己的日志行决定绑定，agents 概览列出的线程行不再把 pane 绑到别的 pane 的会话；HUD 之间通过状态文件传递 daemon 连接账本，重载后的 HUD 不会因 Codex 裁掉了长会话的早期日志而显示 pane 早已离开的会话或干脆不绑定；与 daemon 并存、自带 app-server 的 TUI 重新按自己的日志绑定，不再参与 daemon 连接配对 |
| 2026-09-23 | 适配 codex 0.156 managed daemon（`features.daemon_auto_start`）：各 pane 改按自己的 daemon 连接绑定会话（`app_server.connection_id`，先按 TUI 连上 daemon 的时刻配对、再按启动先后），不再扫 pane 进程树——那里多数 pane 一个会话都看不到，拉起 daemon 的那个 pane 却能看到所有 pane 的会话；daemon 客户端不再回退到 shell 快照或按目录猜 |
| 2026-09-10 | 冷启动优先绑定真实会话；静默工作状态检查进程存活；列表共用进程快照；重启失败/启动即退出如实报错；RC 符号链接、权限和重复安装保护；默认收起静态详情，`d` 独立展开，滚轮不切换模式，标题优先于运行时长；74server 纳入 CI |
| 2026-09-05 | rollout 变化即时上屏（fs.watch + 唤醒重排渲染 tick）；版面改为回填式行预算、环境行并入第 1 行；pane 高度跟随内容；鼠标上报（点击切视图、滚轮切详情，不再进 copy-mode 冻结）；首条提示词作会话标题上第 1 行与概览；验证安全字形集与逐帧 spinner；`Turn:` 标签；未识别记录备注写明类型；探测慢备注；命令头过滤 shell 内建；进程树与 Codex pid 缓存替代大部分 `ps`；工具完成触发 git 刷新；多 HUD 共享账号配额/git 快照；慢采集器进程内异步执行（不再有 worker isolate）；`Prefix+H` 未占用即安装；`--cycle-details`；`--list` 标注最新会话；`--doctor` 报告通知钩子 |
| 2026-09-03 | 白名单收录 codex 0.153 的 `token_usage_record` |
| 2026-09-02 | 回合失败相位与 `turn-failed` 通知；耗尽快照保留窗口；配额行改剩余语义；24h 基线预报放行 |
| 2026-08-28 | 按窗口分序列的燃速追踪（0.150 5h/周窗口换位）；`exec` 展示名；fresh 提示下 Session 行降暗；同目录 workdir 省略；argv 认证 |
| 2026-08-24 | 跨批次 token 保留；全部消费变量烘焙进 pane 命令；`/new` 新提示符探测；0.149 子命令透传；`turn-completed` 通知；共享燃速基线；活体进程读取启动 flag |
| 2026-08-20 | 配额扫描越过退化快照；`HUD updated on disk` 提示；`CODEX_HUD_NOTIFY_CMD`；reset 倒计时；燃速预报；`Codex exited` 探测 |
| 2026-08-19 | 耗尽后配额行不消失；完整扫描后 `Fast: ?` 转正；`--kill` 只杀最新会话；上一轮耗时；`--doctor` 显示日志；stream error 中断探测 |
| 2026-08-13 | 0.147 code-mode 工具细节与退出码；`codex` 子命令透传；完整 session id；概览配额与冷启动自身行 |
| 2026-08-12 | 限额时效与账号级来源；行预算版面；概览列出在开 HUD；有界首读；占位首帧；平静配额；概览地址列；`--list` 详情 |
| 2026-08-05 | pane 内 Ctrl+C；remain-on-exit；`--reload --all`；首帧不等采集器；渲染记忆化；worker 重建 |
| 2026-08-04 | targets 模式显示执行命令头部、parse-queue/坏行永久冻结修复、chokidar 5 watcher 修复（跨午夜安全）、会话探测异步化、tracking-error 退避、OSC 8 超链接、概览列对齐 |
| 2026-07-30 | 增量协议解析、异步采集缓存、健康/限流/turn 状态、Unicode 宽度、隐私和 HUD 控制命令 |
| 2026-07-12 | 记录权威 subagent 活动、timeout 语义与概览过滤行为 |
| 2026-04-09 | 新增快速安装/同步/升级/卸载命令 |
| 2026-04-09 | HUD 按 tmux pane 绑定会话；显示 reasoning effort |
| 2026-02-09 | 修复 resize 后主 pane 焦点漂移；优化鼠标滚动默认行为 |
| 2026-02-09 | 更新会话复用默认策略与滚动配置 |
