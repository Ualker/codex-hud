<p align="center">
  <a href="./README.md"><img src="https://img.shields.io/badge/lang-English-blue.svg" alt="English"></a>
  <a href="./README.zh.md"><img src="https://img.shields.io/badge/lang-中文-red.svg" alt="中文"></a>
  <a href="./README.ja.md"><img src="https://img.shields.io/badge/lang-日本語-green.svg" alt="日本語"></a>
  <a href="./README.ko.md"><img src="https://img.shields.io/badge/lang-한국어-orange.svg" alt="한국어"></a>
</p>

# Codex HUD

Codex HUD shows what Codex is doing in a companion tmux pane. Follow a command, check context and quota, or switch to the session that needs your approval.

![Single session](./doc/fig/single.svg)

## Install and start

Install the Codex CLI, tmux and Node.js 20.19.0 or later. Install the `sqlite3` CLI when native SQLite is unavailable. This fork supports macOS and Linux. For containers that need polling, use `74server`. Windows and WSL are unverified in this fork.

```bash
git clone --branch main https://github.com/Ualker/codex-hud.git
cd codex-hud
./bin/codex-hud-install
```

Open a new shell in your project and run `codex`. The installer registers shell aliases. For a separate session, a smaller layout or a Chinese interface, try one of these commands.

```bash
codex-hud --new-session --label "Regression tests"
codex-hud --layout coexist --new-session
CODEX_HUD_LANG=zh codex-hud --new-session
```

The HUD defaults to English. Interactive launches open a tmux split. Commands such as `codex exec` and `codex --version` keep their stdout and exit status. Use `codex help` for the CLI and `codex-hud --help` for wrapper options.

## Use the native Codex footer

Run `codex-hud --native` or `codex-hud --native resume`. With this repository's shell aliases, `codex --native` works too. Put `--native` first. The launcher selects the MCP footer for this invocation in the current terminal. It leaves `config.toml` and existing tmux panes alone. An ordinary `codex` launch keeps its usual behavior.

In an existing managed tmux session, press the prefix (normally `Ctrl+b`), release it, then press `Shift+N`. Alternatively use `codex-hud --switch native` or `codex-hud --switch classic`. The first switch registers a local MCP server and preserves the default provider. Start with an empty prompt and avoid typing during the switch. If Codex shows `enter copy & follow · esc clear`, press `Esc` to clear the selection first. Preview all matching sessions with `codex-hud --switch native --all --dry-run`. See [scope and rollback](./docs/CONFIGURATION.md#hot-switch).

After upgrading, use `codex-hud --reload-native --dry-run` to preview the registered provider update and `codex-hud --reload-native` to apply it to the shared daemon. This keeps drafts and the current layout in place.

![Native footer with wide, split and idle layouts using sample data](./doc/fig/native.svg)

The footer uses up to three rows during work and two when the thread and its agents are idle. Narrow splits prioritize the model version, reasoning level and state. `CTX` shows context used. `5h` and `7d` show the remaining allowance. Set `CODEX_HUD_THEME=blue-purple-light` for [light terminals](./doc/fig/native-light.svg). Use a Nerd Font for the icons or run `CODEX_HUD_ASCII=1 codex-hud --native`. When the Details hint appears, press your tmux prefix followed by `Shift+S`. See [data sources and shortcut requirements](./docs/CONFIGURATION.md).

## Find a task and act on it

Single view shows the task, model, directory, Git, context usage, tools and quota. Short panes keep exits, approvals, questions, failures and exhausted limits visible. Press `i` for the last five recorded tool failures, turn timing, recent binding changes, setting sources and collector health. Tool time counts overlapping calls once. Approval time covers waits observed by this HUD and can overlap tool time.

Press `a` to see the agent tree, each agent’s elapsed time, last action and active tool. A quiet agent may still be working.

![Multi-session overview](./doc/fig/overview.svg)

Click the HUD to focus it. In the main pane, the tmux prefix followed by `H` switches views when the key was free at setup. You can also run `codex-hud --toggle-mode`.

| Key | Action |
| --- | --- |
| `?` / `i` | Open help or inspect the selected target. Page with `j/k`, arrows, wheel, space or page keys |
| `Ctrl+T` / `[view]` | Toggle single view and overview |
| `a` / `P` | Browse agents or the plan. Long steps wrap and the plan opens at the current step |
| `j/k`, arrows, wheel | Select an overview row. Clicking the `[me]` row opens single view immediately. Clicking another row selects it |
| `/` | Search titles, labels, projects, session IDs and tmux targets. Preview with arrows, confirm with `Enter`, then press `Enter` again to open |
| `Enter` / double-click | With the HUD focused, press `Enter` on `[me]` for single view. Open other live sessions in their panes. Inspect log-only rows with `i`. Reselect a missing or changed target |
| `b` / `B` | Return to the last session or pick from up to eight recent live destinations for this client. Use `j/k` and `Enter` or double-click |
| `z` | Focus on the current task and urgent alerts. Press again, enter overview or reload to leave focus mode |
| `f` / `n` / `N` | Show attention items for other live sessions or filter the overview. Approvals come first, then questions and problems. Move to the next or previous item |
| `1` / `2` / `3` / `4` / `5` / `0` | Running, waiting, completed, live, active or all |
| `g` / `p` | Group by project or status, pin or unpin a row (`*`) |
| `u` / `m` | Show unread rows (`+`) or toggle read status |
| `r` | Rename this HUD. `Ctrl+U` clears the input and `Enter` saves |
| `t` / `d` / `c` | Cycle tool text, toggle history and detail density or switch between `standard` and `coexist` |
| `v` | Fold to one row or restore. If a split prevents safe resizing, the HUD releases the fold so you can drag the border |
| `Esc` / `q` | Back out one layer or close an overlay. `Esc` also returns focus to Codex |

[Attention](./doc/fig/attention.svg) · [History](./doc/fig/history.svg) · [Agents](./doc/fig/agents.svg) · [Focus](./doc/fig/focus.svg) · [Light](./doc/fig/single-light.svg) · [60 columns](./doc/fig/single-narrow.svg) · [Coexist](./doc/fig/coexist.svg) · [Alerts](./doc/fig/overview-compact.svg) · [Inspection](./doc/fig/inspection.svg) · [Help](./doc/fig/help.svg)

## Privacy and diagnostics

To hide automatic titles and tool targets when sharing a terminal, start a session with the settings below. Manual labels, project names and the main pane remain visible. Redaction covers common credential formats and can miss custom ones.

```bash
CODEX_HUD_HIDE_TITLES=1 CODEX_HUD_TOOL_DETAILS=off codex-hud --new-session
codex-hud --doctor --share
```

Explicit `CODEX_HUD_TOOL_DETAILS=off` takes priority over a saved display preference on startup or targeted reload. When a live pane cannot confirm this setting, reattachment asks you to reload the target first.

`--share` writes aggregate version, binding, collector and performance data to stdout. Nothing is uploaded. Keep `--doctor --json` local because it includes paths and per-pane identifiers. Use `--doctor --strict` for deployment checks or `--doctor --watch 30` to observe changes.

## Update or recover

| Command | Purpose |
| --- | --- |
| `codex-hud --list` / `--hud-version` | List sessions or check the installed revision |
| `codex-hud --attach` / `--new-session` | Reuse the oldest detached session in this directory or force a new one |
| `codex-hud-sync` | Rebuild this checkout and refresh aliases |
| `codex-hud-upgrade` | Stage and verify the tracking branch update before fast-forwarding |
| `codex-hud --reload --target SESSION` | Reload one HUD or restore a closed HUD split |
| `codex-hud --reload --all` | Reload HUD panes in the current directory |
| `codex-hud-uninstall` | Remove this installation’s aliases, HUD panes and registrations. Keep the main panes |
| `codex-hud --kill --target SESSION` | End the entire session, including the main process |

Cross-directory reload restores each pane’s saved `PATH`, launch options, directory, notification hook and layout. Preview reports whether Node and `PATH` differ. A legacy pane with no saved `PATH` is skipped. Reload it once from the original project environment with `codex-hud --reload --target SESSION`. It covers the same tmux server, checkout and Codex data scope. The preview checks the installed build. Rebuild pending source changes before selecting outdated renderers.

```bash
codex-hud --reload --all-dirs --outdated --dry-run
codex-hud --reload --all-dirs --outdated
codex-hud --doctor --strict
```

[Configuration](./docs/CONFIGURATION.md) · [Troubleshooting](./docs/TROUBLESHOOTING.md) · [Runtime](./docs/RUNTIME.md) · [Development](./docs/DEVELOPMENT.md) · [Changelog](./CHANGELOG.md)

[MIT](./LICENSE) · Inspired by [claude-hud](https://github.com/jarrodwatts/claude-hud) by Jarrod Watts. Built for [OpenAI Codex CLI](https://github.com/openai/codex).
