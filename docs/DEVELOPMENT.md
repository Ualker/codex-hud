# Development / 开发与验证

## Test the checkout / 验证源码

Use Node.js 20.19.0 or later, npm, tmux and Git. The integration suite also exercises the optional child CPU sampler with Python 3. Install `sqlite3` when Node cannot load `node:sqlite`. CI covers Linux on 20.19.0, 22.5.0, 22, 24 and 26, and macOS on 22, 24 and 26.

```bash
npm ci
npm test
node tests/e2e/test-agent-status-hud.mjs
npm run test:render
npm run docs:previews
```

`npm test` type-checks, rebuilds `dist`, and runs the unit and integration suites. The agent end-to-end test runs separately. Use `npm run test:unit` or `npm run test:integration` for a single suite. The preview generator uses synthetic data and the same renderer as a session.

With the native Codex 0.180 executable installed, run `npm run test:e2e:resume` separately. Set `CODEX_CLI_BIN` if the executable is outside PATH. This offline test starts its own daemon, TUI and tmux server with synthetic thread records in a private home. It covers selecting and cancelling `/resume`, `/new`, protection of drafts and in-place recovery with both unset and explicit default preferences. It also checks strict diagnostics and reloads the observer through a Node symlink while temporary usage is visible.

安装 Codex 0.180 后可另跑 `npm run test:e2e:resume`，必要时用 `CODEX_CLI_BIN` 指定原生可执行文件。测试用独立的临时目录、daemon、tmux 和合成记录驱动真实 CLI，无需模型请求。分别验证未配置和显式默认底栏的情况，覆盖会话切换、取消、新建、草稿保护和原地恢复。临时用量显示期间还会经 Node 符号链接重载观察进程，并核对严格诊断结果。

如果此工作树是正在使用的安装，测试会改动它的 `dist`。建议在单独副本中验证，分别设置 `HOME`、`TMPDIR`、`TMUX_TMPDIR` 和 XDG 目录，并清除继承的 `TMUX`、`TMUX_PANE`、`CODEX_HOME`、`CODEX_SESSIONS_PATH`。并行对比两个版本时用独立的依赖目录和 tmux 服务。macOS 的 Unix socket 路径有长度限制，临时目录名应简短。

The CI job summary records test filenames, elapsed seconds, exit status and a separate group for timing-sensitive cases. Reload preflight failures add pane dimensions, liveness and identity comparisons. The matrix report distinguishes jobs with no recorded steps from setup and test failures. The Linux Node 24 job compares the current build with the first parent when their dependency locks match. Timing deltas are informational.

CI 按文件记录耗时、退出码和时序敏感分组。重载预检失败时，保留窗格尺寸、存活状态和进程是否一致，不写入命令或会话名。矩阵摘要区分无步骤、准备失败和测试阶段失败。Linux Node 24 在依赖锁文件一致时对比首个父提交，计时差异仅供观察。

## Regression coverage / 回归场景

- The same final history must yield the same ownership and turn state across staggered reconnects, incremental appends, cold reads, malformed lines and file replacement. Verify the exit code and failed command after an intervening large record.
- Exercise both pipe snapshots and live tmux output. Include narrow CJK panes, presentation selectors, one-row controls, split escape sequences, stale search results, removed targets and changed session owners.
- Compare session, pane, PID, process birth time, data namespace and binding before and after reload. The main and unrelated processes must survive. A changed owner must abort replacement. Use synthetic secrets and assert that both rendered text and shared snapshots exclude them.
- 验证 20、21、32 和 64 个会话同时追加日志。检查更新顺序、积压是否最终清零、解析器数和每轮工作量。确认根日志损坏时旧的活跃计数撤下，修复后恢复。
- macOS 和 Linux 共用 `main`。在不继承个人配置的 tmux 服务里分别验证文件原生事件和 `CHOKIDAR_USEPOLLING=1`，再从没读取 shell 配置的入口重载，核对 `runtime.resources.subscriptions.pollMs`。
- Test real PTY input with `tests/integration/test-native-panel.mjs`, migration and key conflicts with `test-panel-bindings.sh`, and process replacement with `test-hud-control-commands.mjs` and `test-reload-all-dirs.mjs`. Keep the original Codex PID, pane ID and draft before and after the test.

### Real CLI compatibility / 真实 CLI 兼容性

Run `npm run test:e2e:resume` with Codex CLI 0.180.0 on PATH or set `CODEX_CLI_BIN` to its native executable. The manual [Codex CLI compatibility workflow](../.github/workflows/codex-compatibility.yml) pins that version. This test uses private homes, synthetic threads and a local offline endpoint. It exercises direct launches and migrated windows with the preference absent and explicitly set to `default`. For each it cancels the picker, switches to another thread and starts a new one. The recovery view must leave the process, draft and temporary reading alone.

在独立副本中使用 Codex CLI 0.180.0 运行 `npm run test:e2e:resume`，或用 `CODEX_CLI_BIN` 指定原生可执行文件。GitHub Actions 的 Codex CLI compatibility 工作流可手动触发。测试使用私有目录、合成会话和离线端点，覆盖直接启动与旧窗口、未配置与显式 `default`、取消/切换/新建共 12 种组合。更新界面识别时须保留草稿、选区和未知菜单的拒绝测试。

## Benchmarks / 性能测量

```bash
npm run bench -- --file-mib 32 --iterations 1800
npm run bench:runtime -- --instances 1,5 --seconds 8 --history-mib 2 --idle-seconds 8 --wake-seconds 8
npm run bench:runtime -- --instances 5 --seconds 10 --history-mib 2 --mode mixed --active 1 --reconnect --background-logs --history-rows 40001 --idle-seconds 8 --wake-seconds 8
```

Add `--child-cpu` to the runtime benchmark to sample exited subprocesses on macOS or Linux with Python 3. This optional sampler runs in the harness. `cpuMs` measures the renderer, `reapedChildCpuMs` measures exited children, and `subprocesses` counts launches by command. The sample just before shutdown excludes still-running children. Phase samples can include work started in a previous phase. The HUD itself has no Python dependency.

运行时基准可加 `--child-cpu` 分开统计已退出子进程的 CPU 时间。该选项及其集成测试需要 Python 3。采样在各阶段边界与关闭前进行，无法计入当时仍在运行的子进程。子进程按回收时刻归入相应阶段。

The native benchmark includes private popup file writes. `phases.deepMinute` requires `--idle-seconds 675` or longer. / 原生基准包含私有详情文件写入。空闲至少 675 秒时，`phases.deepMinute` 单列最后一分钟。

The default native run measures a shared MCP provider and observer processes separately. See `runs[].footer` for first response, routing, completed frames and latency. / 默认原生基准分别统计共享 MCP 和观察进程。`runs[].footer` 区分首帧、路由就绪、完整帧和响应延迟。

Use the same fixture, Node version and host load for both builds. Report wall time, CPU, main-thread delay and memory separately. A background worker can reduce visible pauses while increasing total work. See [Performance](PERFORMANCE.md) for previous runs.

同机交错运行多轮，区分冷读和无变化的增量读取。后台线程有启动与内存开销。运行时基准使用隔离的模拟会话，生产部署要另查实时归属与原有进程。

## Source map / 代码入口

| Area | Files |
| --- | --- |
| Boot, management, installation | `bin/codex-hud`, `bin/lib/`, `install.sh`, `uninstall.sh` |
| Observer lifecycle and popup | `bin/codex-hud-observer`, `src/observer/`, `src/panel/`, `src/render/panel-chrome.ts` |
| Native MCP footer, measurements, activity and details | `src/statusline/`, `tests/fixtures/statusline.mjs`, `tests/unit/test-statusline*.mjs`, `tests/integration/test-statusline.mjs` |
| Ownership and history | `src/collectors/session-finder.ts`, `codex-daemon.ts`, `database-ledger.ts` |
| Log records and agents | `src/protocol/`, `src/collectors/rollout.ts`, `agent-activity.ts`, `agent-jsonl-worker.ts` |
| Scheduling and file changes | `src/index.ts`, `src/utils/idle-policy.ts`, `src/collectors/file-watcher.ts` |
| Input, views and language | `src/ui/`, `src/render/`, `src/render/locale.ts` |
| Verification | `src/doctor.ts`, `src/utils/diagnostics-contract.ts`, `src/utils/strict-doctor.ts` |

[Runtime / 运行机制](RUNTIME.md) · [Configuration / 配置](CONFIGURATION.md) · [Troubleshooting / 排障](TROUBLESHOOTING.md)
