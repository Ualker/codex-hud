<p align="center">
  <a href="./README.md"><img src="https://img.shields.io/badge/lang-English-blue.svg" alt="English"></a>
  <a href="./README.zh.md"><img src="https://img.shields.io/badge/lang-中文-red.svg" alt="中文"></a>
  <a href="./README.ja.md"><img src="https://img.shields.io/badge/lang-日本語-green.svg" alt="日本語"></a>
  <a href="./README.ko.md"><img src="https://img.shields.io/badge/lang-한국어-orange.svg" alt="한국어"></a>
</p>

# Codex HUD

Real-time statusline HUD for [OpenAI Codex CLI](https://github.com/openai/codex). Lightweight, zero-config, works inside tmux.

> Inspired by [claude-hud](https://github.com/jarrodwatts/claude-hud) for Claude Code.

![Codex HUD — Single Session](./doc/fig/single.svg)


## Quick Start

### macOS/Linux (this fork)

```bash
git clone --branch main https://github.com/Ualker/codex-hud.git
cd codex-hud
./bin/codex-hud-install

# Refresh your shell, then just type:
codex
```

This fork is maintained on `main` for macOS/Linux. Use `74server` when container polling compatibility is needed; that branch retains `CHOKIDAR_USEPOLLING=1`. Windows/WSL belongs to an upstream branch and is not a verified install path for this fork.

For an existing checkout, `codex-hud-upgrade` updates its current tracking branch; `codex-hud-sync` only builds the current source and refreshes aliases. Install/sync preserves RC symlinks, file modes and user overrides after the managed block; repeated runs do not accumulate blank lines. After building, use `codex-hud --reload --target EXACT_SESSION_NAME` for one HUD, or `--reload --all` for every HUD in the current directory. If the saved project directory is inaccessible, reload reports its path and keeps the original HUD running. Reload checks that the HUD Node process starts and stays alive; any failure, including partial failure, returns nonzero. Main Codex panes are preserved.

Cross-directory reloads keep each pane’s own command, directory, notification hook, label and layout. Preview with `codex-hud --reload --all-dirs --dry-run` to see pane IDs, running and installed builds, title privacy, height policy, notification enablement, Node path and any blockers. Preview leaves panes untouched and omits notification scripts. A real reload builds pending source changes first. The renderer launcher counts towards the build fingerprint. Add `--outdated` to select confirmed content mismatches. This skips current, dead and unknown builds. Rebuilding identical code does not flag running panes.

Before replacement the launcher checks the renderer script and settings and loads runtime dependencies with the Node executable it will use. If an internal module is missing, the old HUD keeps running. Run `codex-hud-sync` to repair the installation. A legacy command that starts Node directly cannot be replayed across directories. With complete launch metadata, use `codex-hud --reload --target SESSION_NAME` to update that pane.

Install and sync build the working tree, including local edits, in a staging directory. Startup verifies source, configuration, dependency and output fingerprints to reuse a verified staged upgrade. Automatic rebuilds reuse healthy dependencies when the package manifest and lockfile match the installed dependency tree. A failed dependency install or compilation preserves the previous dependencies and renderer. After an offline sync failure on an otherwise up-to-date checkout, you can open or reload a HUD. Bash integration uses the first login profile Bash actually reads and preserves its existing startup chain. The installer adds its own marked block and leaves existing aliases in place, including multiline declarations. A checkout taking over that block inherits any backups left by older installers.

Install, sync, upgrade and automatic rebuilds share one build lock. Upgrade verifies that the active revision, dependencies and renderer match its staged build. If runtime activation fails after the source fast-forward, upgrade attempts to restore the old dependencies and build. If recovery also fails, it retains the staging directory and backups, reports their paths and prints guarded restore commands. Resolve the filesystem error and recover the missing directories before running `codex-hud-sync`.

### Management Commands

After the first install, these are available in your shell:

| Command | Description |
|---------|-------------|
| `codex-hud-sync` | Rebuild and refresh aliases for the current checkout |
| `codex-hud-upgrade` | Build the current tracking-branch update in isolation, then fast-forward and refresh aliases |
| `codex-hud-uninstall` | Remove this checkout’s aliases, restore the shell’s original aliases and close its HUD panes |
| `codex-hud --doctor` | Check dependencies, build output and aliases. Use `--json` for per-pane details |
| `codex-hud --doctor --strict [--json]` | Verify the current deployment on this tmux server. Exit 1 on failure or if no matching HUD is running |
| `codex-hud --doctor --watch [SECONDS]` | Show resources and query deltas about every ten seconds. Omit the duration to watch until `Ctrl+C` |
| `codex-hud --kill` | Kill the current tmux session, or the unique session in this directory when outside tmux (`--all`: every session here) |
| `codex-hud --reload` | Rebuild when needed, then restart the current/unique HUD pane; `--target NAME` or `--target %ID` selects explicitly |
| `codex-hud --reload --all` | Same, but reload every codex-hud session in this directory |
| `codex-hud --reload --all-dirs` | Reload across directories on this tmux server for this checkout and Codex data scope |
| `--dry-run` / `--outdated` | Preview a reload or select only verified build mismatches. Combine either or both with `--reload` |
| `codex-hud --toggle-mode` | Toggle single/overview mode without moving focus |
| `codex-hud --cycle-details` | Cycle the tool-detail level without moving focus |
| `codex-hud --list` | Show each session’s directory, attachment and HUD liveness. `HUD: outdated` marks a verified build fingerprint mismatch. `(newest here)` marks the newest session in this directory |
| `codex-hud --hud-version` | Print the package version and checkout revision |

## Interaction and recovery

New sessions launch Codex once the split and attachment succeed. Commands such as `--cloud exec` and `--env NAME exec` go straight to the CLI with their output and exit status intact. `--reload` verifies the HUD entrypoint before replacement, then checks the new renderer, original main pane, binding and collector health. For a failed check, inspect `diagnosticsStatus`, `diagnosticsAgeMs` and `runtime.binding` in `codex-hud --doctor --json`.

If only the HUD split was closed, reconnect to the detached session with `codex` or use `codex-hud --reload --target SESSION_NAME`. The launcher restores the split when it can verify the checkout, data scope, live main pane, saved launch metadata and absence of the old split across the server. The main pane stays in place.

Titles and command summaries mask common authentication headers, URL credentials, sensitive query fields, command-line credentials and keys in JSON and variable assignments. Custom formats can escape detection. For shared screens, `CODEX_HUD_HIDE_TITLES=1` hides generated titles and `CODEX_HUD_TOOL_DETAILS=off` hides tool targets. Explicit labels remain visible. If you request hidden titles and the wrapper cannot verify that the running HUD already hides them, attachment stops before showing the pane. Run `CODEX_HUD_HIDE_TITLES=1 codex-hud --reload --target SESSION_NAME`, then attach again. If the launch metadata is incomplete and replay would keep titles visible, use `--new-session` with hidden titles enabled.

For `--remote-auth-token-env NAME`, export a dedicated, nonempty single-line variable. New sessions use a one-time hidden tmux variable to deliver the token to Codex in the main pane. The token stays out of the pane command. This option requires tmux support for hidden environment variables.

Open terminals can reconnect simultaneously after a Codex daemon update. The HUD checks each foreground process's PID, start time and previous session against the new daemon's initial resume, then follows subsequent `/new` and `/resume` selections on that connection. If two connections resume the same session, the HUD waits for further ownership evidence. Later connection records can correct startup-time inferences. Interleaved `/side` turns retain their fork origin.

HUD keys work while the HUD pane has focus. `Prefix+H` switches views from the main pane after verifying the target and its supervisor. Reload older HUDs once to register the supervisor.

| Key | Action |
| --- | --- |
| `?` | Show the shortcuts for the current view first. Use `j/k`, arrows, `Space`, or `PgUp`/`PgDn` to page and `Esc`/`q` to close |
| `i` | Inspect the target and faults. Single view includes binding source, confidence, check time, multi-pane list, compacts, TTFT, cache hit rate, top tools, plan progress, and quota plan/credits. Page with `j/k`, arrows, `Space`, `PgUp`/`PgDn`, or the wheel |
| `r` | Rename this HUD; supports cursor movement (`←`/`→`, `Home`/`End`, `Ctrl+A`/`E`), word edit (`Ctrl+W`/`Ctrl+K`/Option+Backspace), `Enter` saves, `Esc` cancels, `Ctrl+U` clears |
| `a` | Open the active agents in the current single-session view. Page with `j/k`, arrows, `Space`, `PgUp`/`PgDn`, or the wheel; `Esc`/`q` closes |
| `P` | Open the full plan checklist in single-session view. Page with `j/k`, arrows, `Space`, `PgUp`/`PgDn`, or the wheel; `Esc`/`q` closes |
| `Esc` | Dismiss one layer at a time, from editing or a panel through search, peer list and filters, then return to Codex (`q` also closes help/info/agents/plan overlays) |
| `Ctrl+T` | Switch single/overview |
| `t` / `d` | Cycle tool detail / toggle full HUD detail |
| `c` | Switch `standard` / `coexist` layout |
| Click, double-click, `j` / `k`, arrows, wheel | Select any overview row (double-click opens live targets), including sessions found only in logs. Active subagent counts appear beside the phase; the selected row stays visible alongside alerts |
| `Enter` | Open the selected session's live Codex pane or cmux tab. If the target changed or has no live HUD, the current terminal shows the reason. Use `i` for the session ID and rollout path |
| `/` | Search visible titles, labels, projects, session IDs or tmux targets within the filter. Supports cursor editing and `↑`/`↓` (`Ctrl+P`/`N`) result preview; `Enter` applies the search and selects the highlighted match. Press `Enter` again to open. `Ctrl+U` clears the input |
| `f` | From single view, show other live HUDs needing attention. In the regular overview, filter approvals, unanswered questions, failures, interruptions and unavailable logs, including log-only rows |
| `u` / `m` | Show unread rows / toggle the selected row’s read state. Reading an item in the unread list advances to the next one |
| `n` / `N` | Select the next / previous actionable row within the current search and filter. Press `Enter` to switch panes |
| `4` / `5` | Show live HUDs only / collapse quiet sessions. Active keeps working, actionable, pinned and unread rows |
| `g` | Group by project or return to status order, with pins first |
| `1` / `2` / `3` / `0` | Running / waiting for approval or a reply / completed / all. Repeat a filter key to show all |
| `p` | Pin or unpin the selected session. `*` marks a pin and `[me]` identifies this HUD |

A `+` marks a peer turn that finished while this HUD was tracking it. Click the row, inspect it with `i` or open its live pane to acknowledge it. Scrolling preserves the marker. Search respects title privacy. Search text stays in memory. Read and unread markers survive renderer reloads in the same tmux session for up to seven days and 128 sessions. Manual marks and unread completions take priority when the limit is reached, even for rows that temporarily disappear. Previously completed turns start as read.

In single view, click `[f] Other sessions` or its compact form `[f] 3` to open the temporary peer list. The count covers distinct other threads with recent live signals on this tmux server and data scope. The list prioritizes those that still need attention and includes newly discovered live issues. Press `f` or `Esc` to return to single view. Your regular overview keeps its filter, search and selection. The reminder can yield space to the current task. The `f` shortcut remains available.

Within a group and priority level, the selected task keeps its place when other tasks update. A new approval, a pin or a change of filter can move it. If a selected target disappears, select another row before pressing `Enter`.

Successful turns with a known duration and no pending question or error can show `✓ Completed in … · Idle` for eight seconds. With enough room the tool line reserves space for timers and counts to limit movement.

View, detail level, tool detail, layout, label, filter, grouping and the latest 32 pins are saved per tmux session and survive reloads. A failed save retries the latest snapshot once. A second failure shows a session-only warning. The HUD confirms a rename only after saving it. Changed explicit environment settings override saved defaults. A short label replaces the long prompt title in both views:

```bash
codex-hud --label "HUD review" --layout coexist --tmux-style blue-purple
codex-hud --label "HUD review" --reload --target SESSION_NAME
codex-hud --doctor --json
codex-hud --doctor --strict --json
codex-hud --doctor --watch 60
npm run bench
```

HUD launch flags can appear in any order before Codex arguments (both `--flag value` and `--flag=value` forms are accepted), for example `codex-hud --new-session --label="API debugging"`. `--attach` and `--new-session` cannot be combined.

Short panes prioritize approvals, unanswered questions and exhausted quota windows. For eight seconds after a turn, the HUD summarizes tool calls and agents still running. A pending script shows its cell ID separately from terminal session IDs. While binding is pending, press `i` to see the reason, main pane, TUI process, connection and last check. Automatic height adjustments work while the main pane has focus and retry after delayed configuration or a failed resize.

Compact permissions use short cells such as `Approval: ask · [workspace-write]`; `d` retains the full permission and environment inventory. Changing the view, detail level, tools or layout briefly shows the new setting. Focusing the HUD keeps the task title visible and shows shortcuts when space permits. Help reflects the installed toggle key. In a one-row pane, help and diagnostics page through individual entries. Overview fits the selected target and a short warning on the same line. Headers reserve space for clickable `[view]` and `[?]` from 25 columns. Compact overview addresses use live pane IDs (for example `%11`), which also work with `--target`; full details retain session names. Press `i` to inspect the full selected target, binding status, collector errors, log backlog and quota age. Warning rows also point to this key.

`--cd DIR` / `-C DIR` sets the HUD project, Git status and session directory as well as Codex’s working directory. Original Codex arguments retain their relative-path meaning. A validated runtime directory change, including a managed worktree, refreshes project/Git data and the directory used on HUD reload. Controls also work when the HUD is in another window of the same tmux session.

HUD options precede Codex arguments or control commands. `--layout standard` retains the regular layout. `coexist` prioritizes work, agents and warnings alongside Codex's native footer; calm context metrics move to full details, while context pressure stays visible. Static full-access badges use the information accent, distinct from yellow action warnings. Use `--tmux-style blue-purple` on a dark terminal or `--tmux-style blue-purple-light` on a light terminal. Each coordinates the HUD and tmux accents and preserves yellow warnings and red errors. `--tmux-style default` restores the default accents and clears those local tmux overrides. `CODEX_HUD_THEME=blue-purple` sets HUD accents independently and takes precedence over the tmux style. The session style survives reload from a shell without the style variable. Environment equivalents are `CODEX_HUD_LABEL`, `CODEX_HUD_LAYOUT`, and `CODEX_HUD_TMUX_STYLE`.

Protocol warnings are grouped by type in compact detail; `d` exposes the type names and unreadable-record count. Full details identify the quota source and age of each live window. Log-only rows with matching ID prefixes use distinguishing fragments. Press `i` for the full ID. `--doctor --json` includes live binding evidence, CLI/Node versions, parser offsets/backlog, collector health and preferences. Doctor also checks explicit `CODEX_HOME` and `CODEX_SESSIONS_PATH` with no tmux server running.

`--doctor` reports environment errors with a nonzero exit status. Plain `--doctor --json` returns 0 when it produces a report and lists faults in `errors`. For a post-reload check use `--doctor --strict --json`. Read `strict.checked` and `strict.issues` for this checkout and Codex data scope. A ready prompt is valid. Missing panes, stale diagnostics, conflicting process owners, an outdated build or repeated unresolved SQLite failures fail the check.

Fresh snapshots normally arrive every ten seconds and sooner when attention changes. The summary includes the busiest pane by CPU use, RSS, backlog, probe latency ranges, history scans, cache hits, SQLite failure stages and worker starts and retirements. Linux can also report PSS. `--watch` compares newer samples of the same pane and renderer process. See [runtime diagnostics](./docs/RUNTIME.md) for measurement windows and mixed-version reports.

Quota discovery includes recently active indexed rollouts and live bindings, even when their creation directory is old. When the session identifies a quota pool (`limit_id`), it reads the latest matching usage across sessions. The shared cache and forecast baseline are separate per pool. HUDs share a completed empty quota scan for up to one minute. Failed reads can be retried immediately. A new forecast needs two observations of the same window. Quota notifications are shared across HUD processes for the same data scope, quota window and notification command; windowless limits use a daily scope. The first observation still seeds silently. A delivery failure is logged and does not automatically repeat the same claimed window.

Reattachment and directory-scoped controls follow the saved current working directory and data scope; older sessions without a saved directory retain launch-name compatibility. Explicit `--target` selects an exact session or pane.

See [runtime and recovery details](./docs/RUNTIME.md) for protocol compatibility, binding evidence, collector budgets and failure handling.

## Why Codex HUD?

**Q: Codex CLI already works. Why do I need a HUD?**

Because you're flying blind without one. Codex HUD gives you a persistent dashboard at the bottom of your terminal:

- **Branch, model, permissions** — at a glance, no guessing
- **Token usage (including cache) and context remaining** — see when you're about to hit the wall
- **Current turn, tool, plan, and subagent state** — watch what Codex is actually doing
- **Rate-limit and collector-health warnings** — distinguish no data from stale or failed data
- **Approval, sandbox, Fast, MCP, and Codex skills** — security-critical state stays visible first
- **Reasoning effort level** — see the current thinking depth

**Q: I run multiple Codex sessions. Can I monitor them all?**

Yes. Click the visible `[view]` button, or run `codex-hud --toggle-mode` from the main pane;
`Prefix+H` toggles it from the Codex pane too — the wrapper installs that
binding whenever the key is unbound (`CODEX_HUD_BIND_TOGGLE=0` skips it, `1`
forces it), and the hint line names what this session actually has. The HUD
reports mouse events itself: the wheel selects rows in overview and turns help pages,
without changing display modes or entering tmux copy-mode. Overview lists open HUDs and sessions active in the last 30 minutes. Pins come first. Each group puts approvals and unanswered questions ahead of other work. Within each phase, recent activity takes priority, then context remaining breaks ties. It marks the session this HUD is bound to with `[me]`, and keeps that row
visible in a pinned footer when it leaves the scrolling window and both fit. Arrow keys and the wheel follow consecutive session rows. Pane findings the owning
HUD confirms — an approval wait, a stream-error-interrupted turn, an exited
Codex — travel with its published binding, so every dashboard shows
`Approval`/`Interrupted`/`Exited` instead of a stale `Thinking` or `Idle`;
exited sessions sort below idle ones. A confirmed `/clear` or `/new` session
travels the same way: the row reads `Ready` and drops the previous task's
title, context and activity. When multiple HUDs share a thread, approval and interruption signals are combined. Its row opens the current HUD’s own pane when available, otherwise it prefers the pane needing attention. Each live row shows its pane ID or the tail of its tmux session name. Rows marked `log` have no live jump target. Press `i` to inspect them. A model column appears when the listed sessions use different models. Both views use the first substantive prompt as the title and give manual labels priority. Search matches both labels and visible titles. Clipped titles keep both ends where space permits. A narrow overview shows a shared project name once when the rows have the same working directory.

Delivered async questions appear alongside the live phase as `1 to answer` (`Q1` in narrow overview) and qualify for the `f` attention filter. A structured reply settles its exact item. A reply that quotes a question's full title and adds an answer below it also settles that item when the title matches exactly one outstanding question. When Agent Fleet is installed, the HUD also honors individual questions Fleet has confirmed as answered, cancelled or superseded for the current transcript, including while the session is idle. Aborting the originating turn clears its outstanding questions. The count survives continued work and turn completion. Enter is scoped to the active view while help or diagnostics is open.

An account spending limit stays visible after the quota windows reset. The HUD adds `awaiting refresh` when the latest reading is at least five minutes old.

The account's quota window is
listed below the sessions, because it is the one number that applies to every
row at once; it takes a row from the list only once usage is high enough to be
a warning. The scan runs when the mode is entered, so the session this HUD is
bound to is listed immediately and the others join it a moment later. Press `t` with the HUD focused, or run `codex-hud --cycle-details` from the main pane, to cycle tool details (`targets` → `full` → `off`). Press `d` to switch HUD density independently.

![Codex HUD — Multi-Session Overview](./doc/fig/overview.svg)

**Q: Do I need to set up tmux manually?**

No. Codex HUD auto-activates tmux for you. Just type `codex` and the HUD appears. If tmux isn't installed, the installer handles that too.

The default view keeps context remaining, compact counts, quota, current activity and actionable approval/failure/interruption states. Press `d` to show token details, session IDs, environment inventory and tool history; `CODEX_HUD_DETAILS=full` sets that initial mode. `Last call` means one model request and `Total` is accumulated session usage. If only that total is available, context remaining is unknown until a request supplies usage. `t` changes only tool command detail. Concurrent calls keep an accurate running count even when older calls leave the recent-history list.

Control commands prefer the current tmux pane's session. Outside tmux, they auto-select only a unique candidate in the current directory; multiple candidates produce a list and require `--target <exact-session-name>` or `--target %<pane-id>`. `--all` is available only for `--kill` and `--reload`, scoped to the current directory. Clicks on content no longer switch views; use the visible `[view]` button or the existing keyboard controls.

Overview retains the address, phase and numeric context before decorative columns, and abbreviates optional titles to fit. Failed scans retain the last successful rows with a warning; unreadable sessions keep their identity with `Unknown` state. Missing/dead HUD panes no longer count as open bindings. Quota snapshots and burn-rate baselines are shared only between the same resolved `CODEX_HOME` and sessions directory; the first reading after upgrading starts a fresh baseline.

## What's on the HUD?

The default view uses the terminal foreground with a cyan accent, bold task titles, and quieter project/address labels, with completed tool history collapsed by default. Yellow marks permissions, approval waits or capacity pressure; red marks errors or critical capacity. Overview columns align with whitespace. At 5/8/12 rows, approval, failure and exhausted quota precede environment and history. `t` changes tool text, `d` expands history, environment inventory, Git file counts, token breakdown and session identity, and `c` switches standard/native-status-companion layouts; choices are saved for this HUD. Press `r` to rename the current HUD: `Enter` saves, `Esc` cancels, and `Ctrl+U` clears the label. An empty label restores the task title. The shell command `codex-hud --label NAME --reload --target SESSION_NAME` remains available; `--label` alone is a launch option. A single four-second confirmation shows the new setting when space permits. Titles in both views shorten absolute paths to their project/file names and use more space in wide windows; useful task text takes priority over uptime and long branches. Narrow panes shed the gauge and equivalent token count before the remaining percentage or bold compact count, and the header reserves space for `[view]` and `[?]`.

Previews: [target and diagnostics](./doc/fig/inspection.svg) · [light terminal](./doc/fig/single-light.svg) · [60-column pane](./doc/fig/single-narrow.svg) · [overview selection](./doc/fig/overview-narrow.svg) · [4-row overview with warnings](./doc/fig/overview-compact.svg) · [light overview](./doc/fig/overview-light.svg) · [inline rename](./doc/fig/label-edit.svg) · [paged help](./doc/fig/help-narrow.svg) · [5-row coexist with critical context](./doc/fig/coexist-pressure.svg). These are generated by the actual renderer with `npm run docs:previews`.

```text
my-project git:(main *)  gpt-5.6-sol high  fix the flaky e2e run  up 12m
[FULL ACCESS] · Fast: on
Ctx: ███████▁▁▁▁▁ 55% left (70.4K) · ↻3
● Thinking 42s · event 8s ago
● exec: npm test 1.4s · ✗ exec: rg pattern @other-repo exit 1
```

The context gauge is a fuel bar: filled cells show what remains, matching the
`% left` label, and the color reflects pressure (cyan → yellow → red). `Last call`
is the latest model request's token usage and `Total` the session's cumulative spend. The
title comes from the first substantive prompt. Every glyph comes from a set
verified against a terminal font that lacks the half-filled circles and light
shades (◐ ░ ⏸ rendered wide or at the wrong height there): the activity marker
is a dot that pulses once per painted frame, the gauge track is a low block,
and a paused call is marked `▲`.

Before a Codex session is bound the HUD says `○ Waiting for a Codex session…`
rather than rendering a short frame that could be mistaken for a failure.

| Line | Shows |
|------|-------|
| **Header** | Project, git branch, model + effort, and how long the bound Codex session has run. Before the first collector round the model reads `…` and the duration is absent, because neither is known yet |
| **Security/environment** | `[FULL ACCESS]`, approval, sandbox and Fast take priority; MCP, skills, hooks, AGENTS.md and config sources appear in `full` details. Approval and sandbox require current session records or explicit CLI overrides; absent evidence renders `?` / `[ACCESS ?]`. A plain exhaustive argv, a complete log scan or an exited Codex does not establish effective global config: project, profile and system policy may override it. A fresh prompt never borrows the previous session's permissions. |
| **Capacity** | Context percent/tokens remaining, input/cache/output, session total, compact count; the quota window and its reset time are stated whenever the pane has a row to spare — as what remains (`5h 6% left`), the direction the context gauge above and the Codex footer below already use — and highlighted from 70% usage onward, while a window whose reset time has already passed is dropped rather than replayed. Rate limits are shared across sessions using the same pool, so the figure comes from the newest matching snapshot with a reading — once a window is spent Codex writes windowless snapshots, and taking the newest of those blanked the row at exactly 100% used. A snapshot carrying no window at all but an empty credit pool reads `credits: 0`; during such an exhaustion stretch the scan keeps walking older files until it finds a reading that still states the reset time, instead of stopping at a fixed count of windowless ones. That reading's windows are retained on the exhaustion snapshot itself, so the row keeps the one number that says when work resumes: `5h 0% left · resets in 3h47m · credits: 0` — measured 2026-08-31, the 5h window's reset time (the Codex pane's own "try again at 9:18 PM") had otherwise left the HUD for the whole 3h47m. A reset less than a day away is stated as a countdown (`resets in 2h13m`); and once a window is half spent — or a full day of readings stands behind the pace, whichever comes first — two dated readings give its burn rate, so a pace that would exhaust it before its reset is stated on the row, named for its window (`→ 7d empty ~08/22`, `→ 5h empty in 40m`). Codex 0.150 turned the single weekly window into a 5h primary with the weekly demoted to secondary; the tracker keeps one baseline per window length, so the weekly forecast survives that swap — a single-series tracker read every 5h snapshot as a stale replay of the stored weekly one and silently stopped learning. The burn-rate baseline is shared through a small per-pool state file, so every HUD forecasts the same pool consistently — two panes used to disagree by a day — and a `--reload` no longer restarts the baseline clock |
| **Health** | Plain-language state for Git, session log, agents, project scan, config, overview, and the HUD's own display, plus counts of Codex response/event records this build does not recognize, named (`2 unrecognized Codex records: item_started`). Unknown *top-level* record types (Codex adds one with most releases, `token_usage_record` in 0.153) are a separate dim note that names them and is the first row to go, not a warning; the same note says `probes slow · tmux 5.4s` when a tmux/ps/git probe ran past two seconds, so a dashboard that is stale because the machine is loaded is not mistaken for a dead one. A collector that has not finished its first run is silent — only something that stopped working is a warning. When the installed runtime fingerprint changes, a dim `HUD updated on disk · codex-hud --reload` line appears here, because the pane keeps executing whatever build it was spawned with |
| **Activity** | Thinking/Running tool/Responding/Idle, tool duration/result, plan progress, and active subagents. An idle session also states how long its last turn took. A turn Codex itself ends on an error (`task_complete.error`: a usage-limit hit, a model at capacity, a stream that died) reads `✗ Turn failed · usage limit · after 16m17s` — the provider's verdict and the work it cost, never a completion: measured 2026-08-31, four of twelve turns across two live sessions ended this way, one after 35 minutes, and each had read `✓ Idle · waiting for you` and paged as a completed turn. Every wrapped shell command reads `exec` — one name for one kind of activity, whether Codex sent a single command or a script of several (a wrapped tool that is not a shell command, `web_search` or `update_plan`, still surfaces its own name). The `@dir` tag appears only on a command that ran outside the session's own directory; Codex sends a workdir on every call, and tagging the session cwd itself said nothing. A command that exits non-zero is marked `✗` with its exit code, including when Codex ran it inside a script that itself succeeded. A stream error is drawn only on the Codex TUI and never written to the session log, so a turn it kills would spin as `Thinking` forever; after minutes of silence the HUD checks the Codex pane for the error banner and, only if it is there, reads `✗ Turn likely interrupted`. When Codex itself exits — quit, crash, or a declined trust prompt — the wrapper hands the pane back to your shell and nothing on disk says so; a quiet session's pane is probed for a live Codex process (Codex runs as a grandchild, so tmux's own pane command still reads as the shell), and a pane without one reads `○ Codex exited · run codex to restart` instead of claiming to wait for input nothing will consume. After `/clear` or `/new`, the HUD follows successful thread creation on the current pane's process and connection. It shows `Session ready · no turns yet` even before the new thread ID or rollout arrives, independently of custom status-line fields. Incremental lifecycle checks run every two seconds; delayed old-request logs cannot restore the previous task. The previous title, context/tokens, tools, agents, plan and duration are cleared together, while the directory and account quota remain. Ordinary completion and `Ctrl+L` retain the current task. Older CLIs without lifecycle evidence keep the conservative `Context 100% left · Ready` footer fallback |
| **Session** | Working directory, session ID, and CLI version; shown after plan and tool history so small panes keep live state visible. The ID is printed in full whenever the row has room, because it is what `codex resume`, `fork`, `archive`, and `delete` take; narrower panes fall back to the abbreviated form |

Adaptive panes grow as soon as the task needs space, up to `CODEX_HUD_HEIGHT_MAX` and the physical window limit. A smaller target and its layout must stay stable for two minutes before the pane shrinks. Help, inspection and rename overlays leave the height unchanged. A manual height remains in effect until the content needs a different row count. Set `CODEX_HUD_HEIGHT_FIT=0` to disable automatic fitting.

Small panes prioritize the current task, approvals and questions. Plan changes take effect after a successful tool result or an explicit plan event. Failures leave the preceding plan in place. Completed plans move to `d` details while idle and on the next turn. The tool count covers the current turn, with `≥` for incomplete history. The latest tool failure remains visible for up to 60 seconds during that turn. Expanded history groups consecutive calls with the same target and outcome. Group times sum the displayed calls and can exceed elapsed time when calls overlap.
Terminal resizes preserve that manual height within the available window. Layout
updates keep the selected pane. New sessions initially focus the Codex pane.
The wrapper also inherits the existing tmux server's `escape-time` setting.

Narrow panes budget for controls, hidden rows and the input cursor before
fitting approvals, question counts and exit codes. Full details wrap permissions
and environment entries as whole cells, including MCP, Skills and Hooks when space
permits. A four-row overview can fit quota and collector alerts on one line
to leave room for more targets.

Tool activity stays on one physical line by default. With the default
`CODEX_HUD_TOOL_DETAILS=targets`, execution tools show only a privacy-preserving
command head — the program name plus one known subcommand or script basename,
such as `npm test` or `sed && rg` — never flags, paths, or argument values.
Heredoc bodies are data, not commands: `python3 <<PY` reads as `python3`, its
body lines neither mint fake heads nor spend the segment budget that later real
commands need.
File tools show only sanitized targets. `full` enables sanitized, bounded
command summaries; `off` keeps running counts and failures while hiding targets. Raw stdout/stderr and raw tool
arguments are never retained or displayed.

Codex CLI 0.147 runs every tool through a single `exec` tool whose argument is a
JavaScript program rather than JSON, and reports the command's exit status only
in a separate record. The HUD reads both, so commands, working directories,
patched file names, plan steps, and non-zero exits are recovered from that shape
as well as from the older one.

The renderer measures terminal cells for CJK text, emoji, combining characters,
and ANSI. Initial height is one sixth of the terminal (5–12 rows), with up to three extra rows for narrow panes. After two quiet minutes the fitted minimum is four rows in standard, two in coexist and five in overview. Overview keeps `+N hidden` in the heading to leave room for the destination and remaining percentage.

An explicit `CODEX_HUD_HEIGHT` overrides a manual resize and saved height. It is fixed unless `CODEX_HUD_HEIGHT_AUTO=1` allows narrow-pane growth. Without a new height, reattach and `--reload` preserve a manual resize first, then the saved fixed height. Use `CODEX_HUD_HEIGHT_MIN=auto codex-hud --reload` to move an adaptive session with a saved numeric minimum to layout defaults.

Set `NO_COLOR=1` or use `TERM=dumb` to
disable color, and set `CODEX_HUD_ASCII=1` for ASCII status glyphs.

### Subagent activity

Expanded mode shows one icon-first row per visible direct child, such as `◐ codex_cli_explore 2m14s ↳2`. The name is the leaf of the typed agent path, and `↳N` is the number of visible active descendants at any depth. A completed or aborted turn disappears immediately unless an active descendant keeps its direct-child aggregate visible. Authoritative rollout or metadata failures remain visible as `✗ <name> tracking error` and retry the same typed child path until it recovers (retries back off from 1s to at most 10s between attempts).

Compact mode shows `Agents: N`, where `N` counts all visible tracked agent nodes in the root-owned tree rather than only the displayed direct-child rows. Multi-session overview excludes typed subagent sessions because their activity is already represented by the owning root session.

`CODEX_HUD_AGENT_INACTIVITY_TIMEOUT_MS` controls the running-turn inactivity window. It defaults to `900000` ms (15 minutes) and accepts only a positive safe integer in milliseconds; invalid, empty, zero, negative, decimal, or unsafe values fail at startup. The timeout hides stale presentation only. It does not interrupt an agent and cannot prove that an agent is hung or has crashed. `starting` and `tracking error` entries do not time out.

## Usage

```bash
codex                        # Launch with HUD
codex --model gpt-5          # Pass any Codex CLI args
codex "help me debug this"   # With prompt
cx                           # Short alias for codex
codex-resume                 # Resume last session
```

Running `codex` without Codex CLI arguments reconnects to the oldest **detached**
HUD tmux session in the current directory. Repeated launches reuse each detached
session before creating a new one; sessions with a connected client and sessions
from other directories are skipped. Concurrent launches reserve distinct sessions
and wait for pending attachments before creating more. Failed or interrupted
launches release their reservations, and abandoned reservations are recovered.
If another launch remains pending for 30 seconds, the command reports a timeout
instead of creating an extra session.

`codex-hud --attach` uses the same policy. Use `codex-hud --new-session` to force
a separate session. A prompt, `resume`, or other Codex CLI arguments still start
a new session by default, so those arguments take effect; `CODEX_HUD_AUTO_ATTACH=1`
explicitly opts into reusing a detached session even with arguments.

The install aliases `codex` to this wrapper, so it has to be careful about what
it hosts. A prompt, the interactive flags, `resume`, and `fork` start a session
with a HUD. Codex subcommands that do not open a session — `exec`, `login`,
`mcp`, `completion`, `apply`, `doctor`, `update`, `queue`, `migrate-rollouts`,
`agents`, `--version`, and the rest — run in place and keep their own stdout,
so `codex exec "…" | jq`, `codex queue "…"`, and
`codex completion zsh >> ~/.zshrc` behave exactly as they would without the
wrapper. `codex help` reaches the Codex CLI's own help; `codex-hud --help`
documents the wrapper.

<details>
<summary>More commands</summary>

```bash
codex-hud --kill             # Kill the current/unique session (--all: every session here)
codex-hud --list             # List HUD sessions and their saved working directories
codex-hud --attach           # Reuse oldest detached session here, otherwise create
codex-hud --new-session      # Force a new session
codex-hud --doctor           # Run diagnostics (--self-check alias)
codex-hud --reload           # Restart the current/unique HUD pane
codex-hud --reload --all     # Restart the HUD pane of every session here
codex-hud --reload --all-dirs --outdated --dry-run  # Preview confirmed build mismatches
codex-hud --toggle-mode      # Toggle single/overview mode
codex-hud --cycle-details    # Cycle the tool-detail level
codex-hud --hud-version      # Print version and revision
```
</details>

## Configuration

`thread_goal_updated` records from Codex `/goal` are recognized metadata and
do not trigger protocol warnings. Agent tracking streams complete log records,
including histories larger than 64 MiB; the memory guard applies to a single
record. The health row shows a brief reason when known. Session-log and agent
tracking failures are recorded for `codex-hud --doctor`; JSONL read errors
include the file and byte offset. Repeated identical failures are logged once
until the cause changes or the collector recovers.

Known main panes require process/connection or valid pane-snapshot ownership evidence; missing evidence stays unbound instead of guessing by cwd or launch time. Bound-log appends parse directly without waiting for binding probes; new files, removal and periodic checks still rebind. Cross-file quota scans retain the latest exhaustion signal with unexpired window information.

When connection spans have been pruned, a TUI's own app-server message-processing or outgoing-message log targets still identify its in-process server. Another process's server logs and client-side messages do not qualify. This lets long-running sessions bind again after a HUD reload without relying on a previous renderer's memory.

Overview deduplicates by session ID, preferring a validated live pane binding, and filters subagents before scheduling parsers so eviction cannot resurrect placeholder rows. Native SQLite runs in a Worker with an 8-second deadline; older Node versions retain the asynchronous CLI fallback. Small query results are shared for up to 750 ms, invalidated by database/WAL versions. Process birth-time facts are shared briefly without persisting process command lines.

Notifier failures, launch errors and timeouts are logged with up to 4 KiB of redacted stderr. The 10-second deadline kills the command's process group; HUD shutdown cleans up notifications still running.

State directories use `0700`; shared snapshots, quota trends and diagnostics use `0600`. Reading legacy caches tightens their permissions and refuses symlinks. The temporary fallback directory includes the user ID. `CODEX_HUD_HIDE_TITLES=1` hides prompt-derived titles in the HUD and its new shared snapshots; it does not delete Codex logs or caches written by HUDs without this option.

A missing default Codex home or `sessions` directory is a normal first-run state: the HUD keeps watching and binds when the first rollout appears. Invalid explicit `CODEX_HOME` / `CODEX_SESSIONS_PATH` overrides still fail instead of falling back to another account. Non-interactive commands with leading global options, such as `codex -c ... exec ...` and `codex --profile ... completion ...`, retain their original argv, pipe output and exit status.

### Environment Variables

HUD display variables are captured from your shell when a session starts and
re-captured by `codex-hud --reload`. A running HUD never sees a later `export`
on its own: tmux panes inherit the tmux server's environment, not your
shell's, so the wrapper bakes every consumed variable into the pane command.

| Variable | Default | Description |
|----------|---------|-------------|
| `CODEX_HUD_POSITION` | `bottom` | HUD pane position (`top` / `bottom`) |
| `CODEX_HUD_HEIGHT` | initial `5–12` | One sixth of terminal height, or an explicit fixed row count |
| `CODEX_HUD_MOUSE` | `1` | Enable tmux mouse mode for the session; click `[view]` to switch views or `[?]` for help. The wheel selects overview rows or pages through help, diagnostics and agents without changing modes |
| `CODEX_HUD_TOOL_DETAILS` | `targets` | Tool detail: `off`, `targets`, or `full`; press `t` with the HUD focused |
| `CODEX_HUD_DETAILS` | `compact` | HUD density: `compact` or `full`; press `d` with the HUD focused |

<details>
<summary>All environment variables</summary>

| Variable | Default | Description |
|----------|---------|-------------|
| `CODEX_HUD_HEIGHT_AUTO` | adaptive: `1`; explicit height: `0` | Add up to three rows on narrow panes |
| `CODEX_HUD_HEIGHT_MIN` | `auto` | Follow the current layout minimum or set a row count |
| `CODEX_HUD_HEIGHT_MAX` | `12` | Max height in auto mode |
| `CODEX_HUD_HEIGHT_FIT` | `1` | In adaptive height mode, let the HUD grow the pane to the rows its content needs and shrink it back after two quiet minutes; an explicit `CODEX_HUD_HEIGHT` disables it |
| `CODEX_HUD_AUTO_ATTACH` | `0` | Auto-attach even when Codex CLI args are provided |
| `CODEX_HUD_ALTERNATE_SCREEN` | `0` | tmux alternate-screen for codex pane |
| `CODEX_HUD_BIND_TOGGLE` | `auto` | Check the full tmux prefix table and preserve existing user bindings for `Prefix+H`. `1` allows replacement and `0` skips installation |
| `CODEX_HUD_CLEAR_SCROLLBACK` | `0` | Clear scrollback on first render |
| `CODEX_HUD_HISTORY_LIMIT` | `10000` | Scrollback lines for the HUD pane only; the main pane keeps its inherited value |
| `CODEX_HUD_TOOL_DETAILS` | `targets` | Show command heads (`npm test`) for execution tools by default; `full` shows sanitized summaries and `off` retains running counts and failures, hiding targets (the `t` key or `codex-hud --cycle-details` cycles this at runtime). Shell builtins never count as the command: `ffmpeg … ; echo ; exit` reads `ffmpeg` |
| `CODEX_HUD_ANIMATION` | `1` | Set `0` for static activity glyphs; text status still updates |
| `CODEX_HUD_MODE` | `single` | Initial display mode: `single` or `overview` |
| `CODEX_HUD_THEME` | follows `CODEX_HUD_TMUX_STYLE` | `default`, `blue-purple` for dark terminals, or `blue-purple-light` for light terminals. Honors `NO_COLOR` |
| `CODEX_HUD_HIGH_CONTRAST` | `0` | `1` uses the terminal foreground for activity, model and auxiliary text; selected overview rows use reverse video and retain a `>` marker with `NO_COLOR` |
| `CODEX_HUD_HIDE_TITLES` | `0` | `1` hides prompt-derived session titles and uses separate overview snapshots without those titles; explicit `--label` values remain visible. Persists on reload; set `0` explicitly to disable |
| `CODEX_HUD_LOG_FILE` | per-user default | Append HUD diagnostics (watcher/render/tracking errors) to this file. Defaults to `~/Library/Logs/codex-hud/hud.log` on macOS, `$XDG_STATE_HOME/codex-hud/hud.log` elsewhere; set `off` to discard them |
| `CODEX_HUD_NO_ATTACH` | `0` | Deprecated: force a new session instead of attaching |
| `CODEX_HUD_SHOW_OTHER_AGENT_SKILLS` | `0` | Legacy compatibility; `.agents` is included in Codex inventory, not counted separately |
| `CODEX_HUD_NOTIFY_CMD` | (unset) | Shell command run when a session starts needing a human — an approval wait, an interrupted turn, or a hit limit (`approval-needed` / `turn-interrupted` / `limit-reached`) — or finishes a turn of three minutes or longer (`turn-completed`, whose payload carries `turnDurationMs`; shorter turns end with you already watching); a turn Codex ends on an error fires `turn-failed` instead, whatever its length, with `turnDurationMs` and the provider's `error` (`code`, `message`) in the payload. The event JSON arrives on stdin and in `CODEX_HUD_EVENT_JSON`, the bare name in `CODEX_HUD_EVENT`. Fires on transitions only — the first observation after start or rebind seeds silently, and repeated observations of the same approval are limited to one notification per five minutes. Different pending calls/prompts in the same turn have independent approval identities. Example: `CODEX_HUD_NOTIFY_CMD='osascript -e "display notification \"$CODEX_HUD_EVENT\" with title \"codex-hud\""'` |
| `CODEX_HUD_ASCII` | `0` | Use ASCII progress and status glyphs |
| `CODEX_HUD_HYPERLINKS` | `1` | Set `0` to disable OSC 8 clickable terminal hyperlinks (also disabled automatically on basic terminals or `TERM=dumb`) |
| `NO_COLOR` | (unset) | Disable ANSI colors when nonempty |
| `CODEX_HUD_AGENT_INACTIVITY_TIMEOUT_MS` | `900000` | Running-agent presentation timeout; positive safe integer milliseconds only |
| `CODEX_HUD_CWD` | (unset) | Override working directory |
| `CODEX_HOME` | `~/.codex` | Codex home directory |
| `CODEX_SESSIONS_PATH` | (unset) | Override sessions directory |

`CODEX_HUD_SESSION_START`, `CODEX_HUD_MAIN_PANE`, and `CODEX_HUD_TMUX_SESSION`
are internal wrapper→HUD plumbing and are not meant to be set manually.

New sessions capture `CODEX_HOME` and `CODEX_SESSIONS_PATH` for both Codex and the HUD, even with an existing tmux server. Reload keeps those data roots aligned with the running Codex, while refreshing HUD display settings from the caller. Empty/unset display settings explicitly clear inherited server values, including `NO_COLOR`.

</details>

### config.toml

The HUD reads from `CODEX_HOME/config.toml`:

```toml
model = "gpt-5.2-codex"
approval_policy = "on-request"
sandbox_mode = "workspace-write"

[mcp_servers.my-server]
command = ["node", "server.js"]
enabled = true
```

## System Support

Runtime requires Node.js `>=20.19.0` (matching Chokidar 5's engine contract) and
tmux. Installation checks and both doctor formats probe the actual SQLite backend. Node 22.5–22.12 needs the CLI unless its experimental API is enabled. Node.js 22 LTS (`>=22.13`) or 24+ is recommended: session binding then uses the built-in
`node:sqlite` instead of spawning the `sqlite3` CLI (which must be installed
separately on 20.x).
CI pins the 20.19.0 and 22.5.0 compatibility boundaries alongside current 22/24 releases.

| Platform | Status |
|----------|--------|
| Linux | Supported |
| macOS (Apple Silicon) | Supported |
| macOS (Intel) | Testing pending |
| Windows (WSL) | Supported on `feature/windows-support-dual-entry` |

The previews above use synthetic data rendered by the current HUD. Regenerate them with `npm run docs:previews`.

## Development

See [runtime and recovery details](./docs/RUNTIME.md) for protocol compatibility, binding evidence, collector budgets and failure handling.

```bash
npm ci                         # Install dependencies
npm run typecheck              # Typecheck only
npm run test:unit              # Build and run unit tests
npm run test:integration       # Build and run isolated integration tests
npm test                       # Typecheck, build, and run all tests
npm run test:render            # Run the render examples
```

## Changelog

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

## License

[MIT](./LICENSE)

## Credits

Inspired by [claude-hud](https://github.com/jarrodwatts/claude-hud) by Jarrod Watts. Built for [OpenAI Codex CLI](https://github.com/openai/codex).
