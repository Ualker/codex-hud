# Troubleshooting / 排障

[English](../README.md) · [中文](../README.zh.md) · [Configuration / 配置](CONFIGURATION.md)

## Which diagnostic should I use? / 如何选择诊断命令

| Command | Use | 适用场景 |
| --- | --- | --- |
| `codex-hud --doctor` | Check runtime imports, SQLite, shell aliases, build status and recent errors | 环境自检，检查依赖、别名、构建和近期错误 |
| `codex-hud --doctor --share` | Print a local aggregate JSON report for sharing | 只导出汇总，不含会话名、路径、原始日志、命令或逐窗格详情 |
| `codex-hud --doctor --json` | Inspect individual panes and errors locally | 本地排查单个窗格，输出包含私有标识，退出码为零也可能有错误 |
| `codex-hud --doctor --strict --json` | Check `strict.ok`, `checked`, `processScan` and `issues` | 验收本安装和当前数据目录，发现异常或没有匹配 HUD 时返回失败 |
| `codex-hud --doctor --watch 30` | Compare successive measurements for 30 seconds | 查看 30 秒内 CPU、内存、SQLite 等变化。切换进程后重新建立基线 |

To save a report, use `codex-hud --doctor --share > hud-summary.json`. The report includes build and platform details, counts of sessions and collectors by status, resource usage and probe timings. Review it before sharing. A missing metric means the running builds supplied no comparable samples. No command here uploads a report.

使用 `codex-hud --doctor --share > hud-summary.json` 在本地保存汇总。文件保留平台、版本和构建摘要、会话与采集器状态计数、资源和耗时统计。分享前请检查内容。没有样本时不要把缺失的指标当成零。旧构建不支持 `--share` 时，先更新构建再导出。

## Symptoms / 常见现象

| Symptom | First action | 首先检查 |
| --- | --- | --- |
| Waiting for ownership | Press `i` for evidence and the last check. Let a reconnect finish. | 按 `i` 看归属依据、最近检查和等待原因。多个连接同时匹配时会暂停绑定，等待可区分的记录 |
| Session ready, no turns | Send the first message in the main pane. | 主窗格已就绪时，首条消息前可能没有日志文件 |
| Agent tracking error | Check `--doctor` for a missing file or invalid JSONL byte offset. | 检查缺失日志、权限和报错字节位置。跟踪异常时暂停显示旧计时，修复后自动重试 |
| Missing quota | Inspect source, update age, reset and forecast baseline in `i`. | 过期的窗口会隐藏，额度可能来自同一账号的其他会话。数据不足时不会显示预测 |
| Target changed | Select the row again with arrows. Only a live, verified destination can open. | 重新选择在线目标。只有日志、窗口已复用或线程已变化时，查看详情后再操作 |
| HUD height unchanged | Check explicit height, an earlier drag, adjacent pane geometry and the remaining Codex rows. | 手动调整和固定高度会影响自动布局。只有确认不会挤压其他窗格时才能收起和恢复 |
| Missing alias or dependency | Run `./bin/codex-hud-sync` from the intended checkout. Reopen your shell. | 先确认安装目录。同步后重新打开终端。只有注释标记不代表别名可用 |
| Wrong session after switching accounts | Compare the main process’s original data root with your current `CODEX_HOME` and `CODEX_SESSIONS_PATH`. | 检查符号链接是否改指其他账号。保留原主进程，需要切换账号时单独新建会话 |
| `B` is empty | It lists this client’s live destinations from the last 24 hours. A detached or replaced client starts a new history. | 只列出这个客户端最近 24 小时内访问且仍在线的目标。断开重连后历史分开保存。 |
| Approval time seems short | Timing starts on the first confirmed pane prompt. A cold read cannot recover earlier waits. | 从实际观察到提示时开始计时，重开 HUD 无法补回此前的等待。 |
| Folded after a split | Press `v` once to release or restore. Drag the border if the HUD cannot identify a safe resize. | 再按 `v` 恢复或解除锁定。提示无法安全恢复时可直接拖动边界。 |

## A reload failed / 重载失败

For a native footer that still shows an older layout, run `codex-hud --reload-native --dry-run` and then `codex-hud --reload-native`. A different registration, checkout or socket blocks the update. Check the original launch environment and leave any custom registration intact.

原生底栏仍显示旧布局时，先运行 `codex-hud --reload-native --dry-run`，再运行 `codex-hud --reload-native`。发现不同注册、安装目录或套接字时会停止。请核对启动环境，保留已有自定义配置。

1. Run `codex-hud --list`. Identify the exact session and use `codex-hud --reload --target SESSION --dry-run`. Check its directory, privacy setting, Node version, `PATH` comparison and build IDs. A preview leaves the running process unchanged.
2. If a preflight or ownership check failed, keep the main pane open. Correct the reported dependency, checkout or data directory. A failed check after replacement may mean the new renderer started but has yet to establish ownership. Check its PID, build and binding with `--doctor --json` before trying again.
3. For a closed HUD split, use `codex-hud --reload --target SESSION` from the verified directory. This also works when the original launch command is too old for cross-directory replay. Check `--doctor --strict` and repeat the outdated preview.

先执行 `codex-hud --list` 确认目标，再执行 `codex-hud --reload --target SESSION --dry-run` 核对目录和构建。预检失败会保留原 HUD。若已替换后验收超时，请先用 `--doctor --json` 查看实际运行的 PID、版本和归属。仅 HUD 窗格关闭时，可在确认过的目录运行定向重载来恢复。`--kill` 会关闭整个会话，包括 Codex 主进程。

For `No saved renderer PATH`, open the original project environment and run `codex-hud --reload --target SESSION`. Confirm the next `--all-dirs --dry-run` shows the saved PATH comparison. If a privacy check blocks reconnection, run `CODEX_HUD_TOOL_DETAILS=off codex-hud --reload --target SESSION` there first.

遇到 `No saved renderer PATH` 时，在原项目的 shell 环境执行一次 `codex-hud --reload --target SESSION`，再用跨目录预览核对 PATH。若因显式隐藏工具详情被拦截，请先在原环境执行 `CODEX_HUD_TOOL_DETAILS=off codex-hud --reload --target SESSION`。

See [Runtime / 运行机制](RUNTIME.md) for recovery of older sessions, log rotation, attachment checks and private data roots.
