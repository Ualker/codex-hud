# Development / 开发与验证

[Codex HUD v2.0.1](../CHANGELOG.md)

## Release versions / 版本管理

`package.json` is the source of the stable HUD release number (`X.Y.Z`). Put release notes under `Unreleased / 待发布` in [CHANGELOG.md](../CHANGELOG.md). Run **one** of the following commands in the repository root. The command moves those notes under a new release heading and updates both npm manifests and the version links in every current guide. It leaves Git, builds and running sessions untouched.

HUD 版本以 `package.json` 为准，使用稳定版本号 `X.Y.Z`。先把变更写进 [更新记录](../CHANGELOG.md) 的 `Unreleased / 待发布`，然后按改动类型选择一条命令。脚本将待发布内容归入新版本，同步包清单、锁文件、四种语言的 README 和现役指南。它不会提交、打标签、构建或重载。历史记录及 Codex CLI、Node.js、tmux、协议版本保持原样。

New translations and Markdown guides directly under `doc/` and `docs/` inherit this check. Copy the version link from a sibling guide. The historical log in `docs/PROGRESS.md` and archived issues are excluded.

新增 README 译本或在 `doc/`、`docs/` 下新增一级 Markdown 指南时，沿用同目录指南开头的版本链接，后续升版会自动同步。历史日志 `docs/PROGRESS.md` 和旧问题归档不参与升版。

| Command / 命令 | Change / 适用范围 |
| --- | --- |
| `npm run bump -- patch` | Compatible fix / 兼容性修复 |
| `npm run bump -- minor` | Compatible feature / 向后兼容的新功能 |
| `npm run bump -- major` | Breaking change / 不兼容的改动 |

Run `npm run version:check` and the tests below before publishing. Release tags use `vX.Y.Z`. To check a proposed tag locally, pass it after `npm run version:check --`. CI validates the package, lockfile and guides on code changes. On pushes of `v*` tags it also verifies the exact tag name. This check never publishes an update. Keep checking the build fingerprint when deciding which running HUDs to reload.

发布前运行 `npm run version:check` 和下方测试。Git 标签统一用 `vX.Y.Z`，可在 `npm run version:check --` 后附上候选标签校验。CI 检查清单、锁文件和文档，推送 `v*` 标签时还会比对完整标签名。校验不会发布版本。升级仍跟随当前跟踪分支，是否重载依据实际构建指纹判断。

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

With Codex 0.180 installed, also run `npm run test:e2e:resume`. See [real CLI compatibility](#real-cli-compatibility--真实-cli-兼容性).

安装 Codex 0.180 后另跑 `npm run test:e2e:resume`，详见下方的真实 CLI 兼容性测试。

如果此工作树是正在使用的安装，测试会改动它的 `dist`。建议在单独副本中验证，分别设置 `HOME`、`TMPDIR`、`TMUX_TMPDIR` 和 XDG 目录，并清除继承的 `TMUX`、`TMUX_PANE`、`CODEX_HOME`、`CODEX_SESSIONS_PATH`。并行对比两个版本时用独立的依赖目录和 tmux 服务。macOS 的 Unix socket 路径有长度限制，临时目录名应简短。

The CI job summary records test filenames, elapsed seconds, exit status and a separate group for timing-sensitive cases. Reload preflight failures add pane dimensions, liveness and identity comparisons. The matrix report distinguishes jobs with no recorded steps from setup and test failures. The Linux Node 24 job compares the current build with the first parent when their locked dependencies match, including HUD version changes. Timing deltas are informational.

CI 按文件记录耗时、退出码和时序敏感分组。重载预检失败时，保留窗格尺寸、存活状态和进程是否一致，不写入命令或会话名。矩阵摘要区分无步骤、准备失败和测试阶段失败。Linux Node 24 在锁定的依赖一致时对比首个父提交，只修改 HUD 版本号仍可对比，计时差异仅供观察。

## Regression coverage / 回归场景

- The same final history must yield the same ownership and turn state across staggered reconnects, incremental appends, cold reads, malformed lines and file replacement. Verify the exit code and failed command after an intervening large record.
- Exercise both pipe snapshots and live tmux output. Include narrow CJK panes, presentation selectors, one-row controls, split escape sequences, stale search results, removed targets and changed session owners.
- Compare session, pane, PID, process birth time, data namespace and binding before and after reload. The main and unrelated processes must survive. A changed owner must abort replacement. Use synthetic secrets and assert that both rendered text and shared snapshots exclude them.
- 验证 20、21、32 和 64 个会话同时追加日志。检查更新顺序、积压是否最终清零、解析器数和每轮工作量。确认根日志损坏时旧的活跃计数撤下，修复后恢复。
- macOS 和 Linux 共用 `main`。在不继承个人配置的 tmux 服务里分别验证文件原生事件和 `CHOKIDAR_USEPOLLING=1`，再从没读取 shell 配置的入口重载，核对 `runtime.resources.subscriptions.pollMs`。
- Test real PTY input with `tests/integration/test-native-panel.mjs`, shortcut ownership and key conflicts with `test-panel-bindings.sh`, and process replacement with `test-hud-control-commands.mjs` and `test-reload-all-dirs.mjs`. Keep the original Codex PID, pane ID and draft before and after the test.

### Real CLI compatibility / 真实 CLI 兼容性

Use Codex CLI 0.180.0 on PATH or set `CODEX_CLI_BIN` to its native executable. The [compatibility workflow](../.github/workflows/codex-compatibility.yml) pins that version. Code pushes to `main` and pull requests run `npm run test:e2e:resume -- --smoke`. This checks all three actions with automatic height and the default preference unset, captures the first panel output at 19, 24, 27 and 32 columns, and invokes the real prefix shortcut in tmux copy mode. An offline shell turn creates paginated history for `/side`. The test runs a local command in the side chat, cancels an archive, then archives it. It repeats on a new `/fork` branch, reloads the observer and uses `/resume` to return to the original thread. Each return requires a fresh footer request and a visible usage row. Manual dispatch runs the full matrix. The test runs the real launcher with private homes, a private daemon, tmux, synthetic threads and an offline endpoint. It checks cancelling and selecting in `/resume` and starting `/new` with both `auto` and `stable` footer height and with the provider unset or set to `default`. After `/new`, it waits for a live request past the five-second startup period and checks that the empty thread stays `Ready` without an `Unlinked` warning. It also verifies height changes at 15 and 21 rows, reloads through a Node symlink with a draft present, and checks the original Codex process, tmux status line and user preferences.

在独立副本中使用 Codex CLI 0.180.0，或用 `CODEX_CLI_BIN` 指定原生可执行文件。影响代码的 `main` 推送和 PR 运行 `npm run test:e2e:resume -- --smoke`，自动高度且未设置默认底栏。覆盖三种会话操作、19/24/27/32 列的面板首帧和复制模式下的真实 tmux 快捷键。离线 shell 命令创建分页历史后，测试用 `/side` 打开旁路会话并执行本地命令，先取消归档再确认归档，随后到 `/fork` 分支重复操作，重载观察进程并用 `/resume` 返回原会话。每次返回都检查新的底栏请求和屏幕上的用量行。手动触发执行完整矩阵。测试通过实际启动器、独立目录、私有 daemon、tmux、合成会话和离线端点驱动真实 CLI。两种高度策略（`auto`、`stable`）、两种用户底栏设置（未设置、`default`）和三种操作（取消选择、切换会话、新建会话）共 12 种组合。执行 `/new` 后等待 5 秒启动期结束后的真实底栏请求，检查空会话显示 `Ready` 且没有 `Unlinked` 警告。另检查 15 行和 21 行附近的布局变化，带草稿经 Node 符号链接重载观察进程，确认 Codex 进程、草稿、tmux 状态栏和用户偏好均保留。

## Benchmarks / 性能测量

```bash
npm run bench -- --file-mib 32 --iterations 1800
npm run bench:runtime -- --instances 1,5 --seconds 8 --history-mib 2 --idle-seconds 8 --wake-seconds 8
npm run bench:runtime -- --instances 5 --seconds 10 --history-mib 2 --mode mixed --active 1 --reconnect --background-logs --history-rows 40001 --idle-seconds 8 --wake-seconds 8
```

Add `--child-cpu` to the runtime benchmark to sample exited subprocesses on macOS or Linux with Python 3. This optional sampler runs in the harness. `cpuMs` measures the renderer, `reapedChildCpuMs` measures exited children, and `subprocesses` counts launches by command. The sample just before shutdown excludes still-running children. Phase samples can include work started in a previous phase. The HUD itself has no Python dependency.

运行时基准可加 `--child-cpu` 分开统计已退出子进程的 CPU 时间。该选项及其集成测试需要 Python 3。采样在各阶段边界与关闭前进行，无法计入当时仍在运行的子进程。子进程按回收时刻归入相应阶段。

Use `--idle-seconds 45` to include panel cache release. Compare `rssEndMiB` and `mainHeapUsedEndMiB` at the end of each phase, then `rssChangeMiB` and `mainHeapUsedChangeMiB` against its preceding checkpoint. RSS includes shared pages. Heap use fluctuates with garbage collection.

用 `--idle-seconds 45` 覆盖面板缓存释放。每个阶段分别列出末尾的 RSS、主线程已用堆及相对上一检查点的变化量。RSS 包含共享页，堆会受垃圾回收时机影响。

The native benchmark includes private popup file writes. `phases.deepMinute` requires `--idle-seconds 675` or longer. / 原生基准包含私有详情文件写入。空闲至少 675 秒时，`phases.deepMinute` 单列最后一分钟。

The default native run measures a shared MCP provider and observer processes separately. See `runs[].footer` for first response, routing, completed frames and latency. / 默认原生基准分别统计共享 MCP 和观察进程。`runs[].footer` 区分首帧、路由就绪、完整帧和响应延迟。

Use the same fixture, Node version and host load for both builds. Report wall time, CPU, main-thread delay and memory separately. A background worker can reduce visible pauses while increasing total work. See [Performance](PERFORMANCE.md) for previous runs.

同机交错运行多轮，区分冷读和无变化的增量读取。后台线程有启动与内存开销。运行时基准使用隔离的模拟会话，生产部署要另查实时归属与原有进程。

## Source map / 代码入口

| Area | Files |
| --- | --- |
| Boot, management, installation | `bin/codex-hud`, `bin/lib/codex-cli.sh`, `bin/lib/`, `install.sh`, `uninstall.sh` |
| Observer lifecycle and popup | `bin/codex-hud-observer`, `src/observer/project.ts`, `src/observer/overview.ts`, `src/panel/`, `src/render/panel-chrome.ts` |
| Native MCP footer, measurements, activity and details | `src/statusline/render.ts`, `usage.ts`, `cells.ts`, `views.ts`, `tests/fixtures/statusline.mjs`, `tests/unit/test-statusline*.mjs`, `tests/integration/test-statusline.mjs` |
| Ownership and history | `src/collectors/session-finder.ts`, `thread-facts.ts`, `discovery-cadence.ts`, `session-snapshot.ts`, `session-processes.ts`, `codex-daemon.ts`, `database-ledger.ts` |
| Log records and agents | `src/protocol/`, `src/collectors/rollout.ts`, `rollout-events.ts`, `rollout-history.ts`, `agent-activity.ts`, `agent-lifecycle.ts`, `agent-jsonl-worker.ts` |
| Scheduling and file changes | `src/index.ts`, `src/utils/frame-scheduler.ts`, `src/utils/idle-policy.ts`, `src/collectors/file-watcher.ts` |
| Input, views and language | `src/ui/`, `src/render/`, `src/render/lines/tool-display.ts`, `src/render/locale.ts` |
| Binding state and guarded updates | `src/observer/session-state.ts`, `src/observer/publication.ts`, `src/panel/transition.ts`, `src/statusline/telemetry.ts` |
| Verification | `src/doctor.ts`, `src/utils/diagnostics-contract.ts`, `src/utils/strict-doctor.ts` |

[Runtime / 运行机制](RUNTIME.md) · [Configuration / 配置](CONFIGURATION.md) · [Troubleshooting / 排障](TROUBLESHOOTING.md)
