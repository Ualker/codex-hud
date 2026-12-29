# Troubleshooting / 排障

[Codex HUD v2.0.1](../CHANGELOG.md)

[English](../README.md) · [中文](../README.zh.md) · [Configuration / 配置](CONFIGURATION.md)

## Which diagnostic should I use? / 如何选择诊断命令

| Command | Use | 适用场景 |
| --- | --- | --- |
| `codex-hud --hud-version [--json]` | Compare source and installed versions without starting Codex | 查看源码版本、Git 提交及磁盘构建，无需启动 Codex |
| `codex-hud --doctor` | Check runtime imports, SQLite, shell aliases, build status and recent errors | 环境自检，检查依赖、别名、构建和近期错误 |
| `codex-hud --doctor --share` | Print a local aggregate JSON report for sharing | 只导出汇总，不含会话名、路径、原始日志、命令或逐窗格详情 |
| `codex-hud --doctor --json` | Inspect individual panes and errors locally | 本地排查单个窗格，输出包含私有标识，退出码为零也可能有错误 |
| `codex-hud --doctor --strict --json` | Check `strict.ok`, `checked`, `processScan` and `issues` | 验收本安装和当前数据目录，发现异常或没有匹配 HUD 时返回失败 |
| `codex-hud --doctor --watch 30` | Compare successive measurements for 30 seconds | 查看 30 秒内 CPU、内存、SQLite 等变化。切换进程后重新建立基线 |

`--hud-version --json` reports the checkout's `version`, Git `revision` and `dirty` status, and the installed `buildVersion`, `buildId` and `buildPending` flag. Archives may have no Git information. Missing or older builds may have no recorded version. For a live observer, check `panes[].runtime.build.version` and `buildStatus` in `--doctor --json`. A provider's last request is separate evidence.

`--hud-version --json` 的 `version` 对应源码，`revision` 和 `dirty` 表示 Git 提交及本地改动，`buildVersion`、`buildId` 和 `buildPending` 对应磁盘构建及是否待构建。归档可能没有 Git 信息，旧构建可能没有版本记录。用 `--doctor --json` 的 `panes[].runtime.build.version` 和 `buildStatus` 核对在跑的观察进程。底栏服务的最近请求另行核验。

To save a report, use `codex-hud --doctor --share > hud-summary.json`. The report includes build and platform details, counts of sessions and collectors by status, resource usage and probe timings. Review it before sharing. A missing metric means the running builds supplied no comparable samples. No command here uploads a report.

使用 `codex-hud --doctor --share > hud-summary.json` 在本地保存汇总。文件保留平台、版本和构建摘要、会话与采集器状态计数、资源和耗时统计。分享前请检查内容。没有样本时不要把缺失的指标当成零。旧构建不支持 `--share` 时，先更新构建再导出。

Compare saved reports locally with `node scripts/health-summary.mjs Mac=mac.json Train=train.json`. Add `--json` for machine-readable totals. The names you choose are printed. The script shows source and installed versions when available, compares 12-digit build prefixes and keeps missing measurements separate from zero.

多环境汇总可用 `node scripts/health-summary.mjs Mac=mac.json Train=train.json`，加 `--json` 可导出结构化结果。脚本只读取本地报告，显示指定的别名、可用的源码及构建版本、构建指纹前 12 位和汇总指标。完整的 `--json` 报告含私有信息，跨机器收集请用 `--share`。

## Symptoms / 常见现象

| Symptom | First action | 首先检查 |
| --- | --- | --- |
| Waiting for ownership | Press `i` for evidence and the last check. Let a reconnect finish. | 按 `i` 看归属依据、最近检查和等待原因。多个连接同时匹配时会暂停绑定，等待可区分的记录 |
| Session ready, no turns | Send the first message in the main pane. | 主窗格已就绪时，首条消息前可能没有日志文件 |
| Agent tracking error | Check `--doctor` for a missing file or invalid JSONL byte offset. | 检查缺失日志、权限和报错字节位置。跟踪异常时暂停显示旧计时，修复后自动重试 |
| Missing quota | Inspect source, update age, reset and forecast baseline in `i`. | 过期的窗口会隐藏，额度可能来自同一账号的其他会话。数据不足时不会显示预测 |
| Target changed | Select the row again with arrows. Only a live, verified destination can open. | 重新选择在线目标。只有日志、窗口已复用或线程已变化时，查看详情后再操作 |
| H or S opens something else | Use the default tmux prefix followed by uppercase H or S, or run `--panel --target %ID` or `--details --target %ID` in a shell. Personal bindings are preserved. | 确认 tmux 前缀和大写 H、S。已有个人绑定不会被覆盖，可从另一个 shell 指定窗格 ID 打开面板。 |
| Another terminal has the panel | Close it there with `q` first. With multiple clients open the panel from the intended terminal. | 在原终端用 `q` 关闭。多个终端连接时从目标终端按快捷键打开。 |
| `EMFILE` or `ENOSPC` while subscribing | Check `configPolling`, `shellPolling` and `pollMs` in `runtime.resources.subscriptions`. A reload retries the saved watcher mode after capacity recovers. | 在诊断的 `runtime.resources.subscriptions` 下查看配置、快照和会话日志的轮询状态。资源恢复后，重载会按保存的设置重新尝试。 |
| Delayed file updates in containers | Try `CHOKIDAR_USEPOLLING=1 codex-hud --reload --target SESSION`. Check the live polling interval. | 定向重载时打开轮询，用 `--doctor --json` 核对当前间隔。 |
| Missing alias or dependency | Run `./bin/codex-hud-sync` from the intended checkout. Reopen your shell. | 先确认安装目录。同步后重新打开终端。只有注释标记不代表别名可用 |
| Wrong session after switching accounts | Compare the main process’s original data root with your current `CODEX_HOME` and `CODEX_SESSIONS_PATH`. | 检查符号链接是否改指其他账号。保留原主进程，需要切换账号时单独新建会话 |
| `B` is empty | It lists this client’s live destinations from the last 24 hours. A detached or replaced client starts a new history. | 只列出这个客户端最近 24 小时内访问且仍在线的目标。断开重连后历史分开保存。 |
| Approval time seems short | Timing starts on the first confirmed pane prompt. A cold read cannot recover earlier waits. | 从实际观察到提示时开始计时，重开 HUD 无法补回此前的等待。 |
| `legacy split` in `--list` | Finish the active work, save drafts and exit Codex. Use `codex-hud resume` in a new terminal in the original project. | 旧分屏会保留原布局。等任务结束、保存草稿并退出 Codex 后，从新终端进入原项目，用 `codex-hud resume` 恢复已保存的会话。 |
| Default footer after `/resume` or `/new` | Check `--doctor`, `/statusline` and the launch options. If the original CLI lacks the provider argument, [reopen the conversation](CONFIGURATION.md#reopen-a-saved-conversation--重新打开已保存的对话). | 先用 `--doctor` 检查底栏，再核对 `/statusline` 和启动参数。原进程缺少底栏参数时，按[会话恢复步骤](CONFIGURATION.md#reopen-a-saved-conversation--重新打开已保存的对话)重新打开。 |
| Panel says Copy mode | Close the panel, exit tmux copy mode and reopen. The HUD leaves your selection intact. If the screen check times out, press `r`. | 关面板后先退出 tmux 复制模式，再重新打开。HUD 会保留原有选区。若窗格核验超时，按 `r` 重试。 |
| `!`, `~` or `M` in a narrow pane | A failure, a pending sync or multiple windows share the same thread. Widen the pane or inspect with `i` for details. | 分别代表异常、正在同步和多窗口共享。加宽窗格或在当前页按 `i` 查看详情。 |
| `Side` in the second column | A confirmed `/side` chat shows its own usage. Closing it keeps the main HUD on the original thread or the active `/fork` branch. | 旁路会话只显示自身用量。关闭 `/side` 后主窗格仍跟随原会话或当前 `/fork` 分支。 |
| `Binding` persists after closing `/side` | After upgrading, run `codex-hud --reload --target PANE --outdated --dry-run` in the original environment. Check the pane and settings. If it reports `foreground thread reverified`, repeat without `--dry-run`, then update the shared provider below. If ownership cannot be verified, run `codex-hud --doctor --strict`. | 升级后在原环境中把 `PANE` 换成窗格号（如 `%5`）并执行左侧预览命令。确认窗格、设置和 `foreground thread reverified` 提示后去掉 `--dry-run` 再执行，随后按下文更新共享底栏。无法确认归属时运行 `codex-hud --doctor --strict`。 |
| `Binding` after `/resume` or `/fork` | The new snapshot appears in one ASCII usage row. After `/fork` the file may appear several seconds before the connection log identifies the foreground branch. When that marker is visible, the panel hides old details and waits for confirmation. If it persists, press `r` or run `codex-hud --doctor --strict`. | 正在确认新会话。底栏先用一行 ASCII 显示实时快照。`/fork` 的分支文件可能比可确认归属的连接日志早几秒出现。面板检测到切换标记时隐藏上一会话的详情，确认后自动恢复。若持续等待，按 `r` 或运行严格诊断。 |
| `Syncing` or `Ready` with `CTX -` | A verified session can be reading history, waiting for a complete log entry or waiting for its first turn. Inspect the history timeline with `i`. | 归属已确认，可能正在读历史、等待一条日志写完，或还没有首轮消息。快照未提供上下文时显示占位符。按 `i` 查看状态变化。 |
| `Log error` | The observer confirmed the thread but could not read its history. Check the collector error in `i` and verify that the current log is readable. | 观察进程已确认会话，但读取历史失败。按 `i` 查看采集错误，检查当前日志能否读取。 |
| `Unlinked` | The activity endpoint did not respond successfully. In Current use `i`, then `r` to recheck or `R` for recovery steps. Check `codex-hud --doctor --strict` before reloading. | 实时活动通道无法正常通信。在当前页按 `i`，再用 `r` 重新检查或 `R` 查看恢复步骤。重载前先检查严格诊断。 |
| Privacy check blocks a relaunch | The running HUD could still show titles or tool details. Use `CODEX_HUD_HIDE_TITLES=1 CODEX_HUD_TOOL_DETAILS=off codex-hud --new-session resume` in a separate terminal. | 原观察进程无法确认符合隐私要求时会阻止复用。从独立终端带上这两个选项启动新窗口，原窗口保持不变。 |
| Different quota sources | Current shows native remaining percentages and sample age separately from the log reading. Expired windows are hidden. | 检查页分别标出原生快照剩余额度、请求时间和日志来源。过期读数不会用于补齐窗口。 |
| One line of usage in a short pane | Below 15 rows Codex 0.180 shows one line. Increase the pane height for more detail. | 窗格不足 15 行时，单行 `CTX` 用量栏表示 HUD 正常工作，拉高即可恢复多行。 |
| Boxes or missing icons over SSH | Press `v`, then `g` to check the client font. On that page, press `u` for standard Unicode, or cycle `i` to ASCII. Use `Enter` when offered. | 字形由连接端绘制。按 `v`、`g` 检查实际字符，在字形页按 `u` 选标准 Unicode，或用 `i` 切到 ASCII，出现应用提示时按 `Enter`。 |
| Multiple windows on one thread | The footer uses the minimum width and height and a common style. Activity from a specific pane, private details and shortcuts stay hidden until there is one owner. | 显示“多窗口”时按各窗口的最小宽度、最小高度及共用样式排版，暂停窗格专属活动、私有详情和快捷键，避免串窗。 |
| `settings-drift` | Compare `--reload --target SESSION --dry-run` against your launch settings. Keep the correct home and privacy options. | 运行设置与保存值不一致。先预检，核对数据目录、显示和隐私选项。 |

`footer-default` means the default Codex footer was observed. `footer-failed` means Codex could not render a complete HUD. `footer-outdated` means a recent request reached an older provider. Menus, selections, drafts and unrecognized screens can yield `unknown`. A successful provider probe alone cannot confirm visibility.

`footer-default` 表示 Codex 已回到默认底栏。`footer-failed` 表示 HUD 显示失败或不完整。`footer-outdated` 表示最近一次请求来自其他构建。菜单、选区、草稿和无法识别的界面可能显示 `unknown`。先回到空输入框，再用 `--doctor --strict` 验收。

`--kill` ends the entire selected session including Codex. Unverified targets are refused. To change the HUD on a running process, use `--reload` for the observer and `--reload-native` for the shared provider.

`--kill` 会结束整个目标会话及其中的 Codex，归属不明时会拒绝。要保留 Codex 进程，用 `--reload` 重载观察进程，用 `--reload-native` 更新共享底栏服务。

## A reload failed / 重载失败

For a native footer that still shows an older layout, run `codex-hud --reload-native --dry-run` and then `codex-hud --reload-native`. The preview compares disk and registration only. The second command checks the provider serving each verified thread. A different registration, checkout or socket blocks the update. Check the original launch environment and leave any custom registration intact.

原生底栏仍显示旧布局时，先运行 `codex-hud --reload-native --dry-run`，再运行 `codex-hud --reload-native`。预览只比对磁盘与注册配置，实际重载才逐个核验已绑定线程的运行版本。发现不同注册、安装目录或套接字时会停止。请核对启动环境，保留已有自定义配置。

1. Find the exact session in `codex-hud --list` and run `codex-hud --reload --target SESSION --dry-run`. Check the directory, watcher mode, running build, privacy settings and Node path.
2. Wait for binding verification after launch. If the observer is missing or the pane has been reused, inspect `codex-hud --doctor --strict --json` before taking action. Leave the foreground process and draft alone.
3. A cross-directory batch skips old split layouts. A stale native observer, a different thread or invalid settings are errors. Explicit targets fail closed on an ownership mismatch. If a supervisor has stopped, save unsent input and resume the original conversation in a fresh session after closing the previous CLI.

先用 `--list` 找到完整会话名，运行 `--reload --target SESSION --dry-run` 核对目录、轮询方式、构建、隐私选项和 Node 路径。刚启动时等归属确认后再验收。没有观察进程、窗格已复用或线程变化时，用 `--doctor --strict --json` 核实原因。监督进程已停止时，请先保留未发送的输入，待旧 CLI 结束后用新会话恢复原对话。

For `No saved observer PATH`, open the original project environment and run `codex-hud --reload --target SESSION`. Confirm the next `--all-dirs --dry-run` shows the saved PATH comparison. If a privacy check blocks reconnection, run `CODEX_HUD_TOOL_DETAILS=off codex-hud --reload --target SESSION` there first.

遇到 `No saved observer PATH` 时，在原项目的 shell 环境执行一次 `codex-hud --reload --target SESSION`，再用跨目录预览核对 PATH。若因显式隐藏工具详情被拦截，请先在原环境执行 `CODEX_HUD_TOOL_DETAILS=off codex-hud --reload --target SESSION`。

See [Runtime / 运行机制](RUNTIME.md) for recovery of older sessions, log rotation, attachment checks and private data roots.
