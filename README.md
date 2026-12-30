<p align="center">
  <a href="./README.md"><img src="https://img.shields.io/badge/lang-English-blue.svg" alt="English"></a>
  <a href="./README.zh.md"><img src="https://img.shields.io/badge/lang-中文-red.svg" alt="中文"></a>
  <a href="./README.ja.md"><img src="https://img.shields.io/badge/lang-日本語-green.svg" alt="日本語"></a>
  <a href="./README.ko.md"><img src="https://img.shields.io/badge/lang-한국어-orange.svg" alt="한국어"></a>
</p>

# Codex HUD [v2.0.1](./CHANGELOG.md)

See the model, reasoning level, context and remaining quotas below the Codex prompt. The footer uses up to three lines while working and two at rest with no active agents. Open the session panel when you need more, then close it to continue your draft.

![Sample native footer in wide, split and high-contrast single-row layouts](./doc/fig/native.svg)

## Install and start

Use `main` on macOS and Linux, including containers. You need Codex CLI with custom status line support, tmux, Node.js 20.19.0 or later, and the `sqlite3` CLI if built-in SQLite is unavailable. Tested with Codex CLI 0.180.0 and tmux 3.2a and 3.7c.

```bash
git clone --branch main https://github.com/Ualker/codex-hud.git
cd codex-hud
./bin/codex-hud-install
```

Windows supports the **native footer mode** (no `tmux` required, Node.js 20.19+):

```powershell
git clone --branch main https://github.com/Ualker/codex-hud.git
cd codex-hud
node scripts/windows-setup.mjs install
```

The Windows installer builds the runtime, registers `[mcp_servers.codex-hud]` and `tui.status_line_provider` in `%USERPROFILE%\.codex\config.toml` while preserving comments, and installs `codex-hud.cmd`, `codex-hud-sync.cmd` and `codex-hud-uninstall.cmd` into `%USERPROFILE%\.local\bin`. Running `codex` in any terminal then enables the HUD by default; manage it with `codex-hud --doctor`, `codex-hud --hud-version`, `codex-hud-sync` and `codex-hud-uninstall` (the `tmux` overview/details popup remains macOS/Linux only).

The installer writes shell aliases. Open a fresh terminal, change to a project and run `codex`. Use `codex help` for the CLI or `codex-hud --help` for the launcher. Commands such as `codex exec` and `codex --version` run directly.

Run `codex-hud --hud-version` for the HUD version, Git revision and installed build. Add `--json` for scripts. `codex-hud --version` reports the Codex CLI version.

```bash
codex-hud --new-session --label "Regression tests"
codex-hud resume
codex-hud --attach
```

On the **first managed launch**, Codex HUD tries to register `mcp_servers.codex-hud` in the active `CODEX_HOME/config.toml` for the local shared daemon. Footer selection and full-screen settings apply only to the launched CLI. A conflicting custom registration is left intact and the launcher uses an embedded provider instead. Use `codex-hud --no-daemon` for an embedded provider with the panel, or `codex-hud --native` for the footer alone without tmux. See [configuration](./docs/CONFIGURATION.md) for data scope and launch options.

Set `CHOKIDAR_USEPOLLING=1` in the launch environment if your container needs file polling. Use `CODEX_HUD_LANG=zh` for Chinese, `CODEX_HUD_THEME=blue-purple-light` on a light terminal.

Standard Unicode keeps colors and meters without a patched font. Over SSH the local terminal draws the icons. Try `CODEX_HUD_ICONS=ascii` for missing symbols or `CODEX_HUD_ICONS=nerd` with a Nerd Font. Use `CODEX_HUD_DEFAULT_ICONS=nerd` for new windows while preserving saved icon choices on reload.

The footer reports used context as `CTX` and remaining quota as `5h` and `7d`. Missing permissions and quota data are omitted or marked `?`. `CODEX_HUD_FOOTER_HEIGHT=stable` keeps three rows when the pane is tall enough. In Codex 0.180, panes under 15 rows show usage on a single line, and panes of 15–20 rows use two lines. `CODEX_HUD_METRICS=cache,speed` sets the optional metric order.

## Open the session panel

Press your tmux prefix (default `Ctrl+b`), release it, then press **`Shift+H` for Overview** or **`Shift+S` for Current**. Personal bindings take precedence. If `S` opens a separately installed `codex-statusline --watch` viewer, that binding remains in place.

![Overview with the local session selected](./doc/fig/overview.svg)

Click the `[me]` row or select it and press `Enter` to see the current session. Press `Enter` or double-click another live row to open its pane. If the target has changed, select it again. Press `i` to inspect log-only entries.

![Current session and page controls](./doc/fig/single.svg)

| Key | Action |
| --- | --- |
| `Tab` / `Shift+Tab` | Cycle Overview, Current, Agents, Attention and History. You can also click a tab |
| `j/k`, arrows, wheel | Select a row or page through long content |
| `/` | Search titles, labels, projects, session IDs and tmux targets. Preview with arrows, confirm with `Enter`, press again to open |
| `?` / `i` | Help or inspect a target. On this window, `r` refreshes the footer, binding, build, CPU and memory checks. `R` shows recovery instructions without sending keys to Codex. |
| `o` / `s` / `a` / `f` / `B` | Jump to Overview, Current, Agents, Attention or History. |
| `v` | Preview the main pane with `s` for eight examples, `i` for icons, `g` for glyphs and `u` on the glyph page for standard Unicode. Use `t` for theme, `b` for contrast, `h` for height and `c` for a 48-column split. |
| `V` | In Overview, preview the appearance of another selected live HUD. When offered, `Enter` applies it to this window only. Press `Esc` to cancel. |
| `a` / `P` | Browse agents or the current task plan |
| `f` / `n` / `N` | `f` shows issues in other live sessions. `n` / `N` select the next or previous issue in the current list, including log-only entries in Overview |
| `b` / `B` | Return to the previous destination or browse this client's recent live targets |
| `1` to `5` / `0` | Running, waiting, completed, live, active or all |
| `g` / `p` / `u` / `m` | Group rows, pin, filter unread or toggle read status |
| `r` | Rename this session. `Ctrl+U` clears the field and `Enter` saves |
| `z` / `t` / `d` / `c` | Focus mode, tool text, detail density or compact layout |
| `Esc` / `q` | Go back one layer or close the panel. Use `Esc` to cancel editing |

During `/resume` the shared footer keeps one ASCII usage row while it verifies the new thread. `Binding` means ownership is pending. `Syncing` means the history is still loading or a log entry is incomplete. Press `i` in Current to check the timeline and quota sources. If tmux is in copy mode, close the panel and exit copy mode before reopening. A narrow pane may abbreviate a warning to `!`, synchronization to `~` or multiple windows to `M`.

Overview counts sessions by state. When similar projects have different branches, `@branch` shows the branch recorded at session start. Press `i` to read the full title and label.

To customize the native footer, try `CODEX_HUD_COLORS='ctx=#71DDFF,5h=#84EECC,7d=#C6ACFF'`. Meters use solid and hollow cells even with the default palette. High contrast makes the empty cells more visible and uses the terminal foreground for labels. See [Configuration](docs/CONFIGURATION.md).

From another shell, use `codex-hud --panel --target %15` or `codex-hud --details --target %15` with the actual pane ID or exact session name. If multiple clients are attached, use the shortcut in the intended terminal. Only one client can interact with a session panel at a time.

[Weekly quota and alerts](./doc/fig/weekly.svg) · [Light footer](./doc/fig/native-light.svg) · [Narrow panel](./doc/fig/overview-narrow.svg) · [Agents](./doc/fig/agents.svg) · [Attention](./doc/fig/attention.svg) · [History](./doc/fig/history.svg) · [Focus](./doc/fig/focus.svg)

## Privacy and diagnostics

Hide generated titles and tool targets before sharing. Manual labels, project names, paths and Codex output can still be visible. Redaction cannot recognize all custom formats.

```bash
CODEX_HUD_HIDE_TITLES=1 CODEX_HUD_TOOL_DETAILS=off codex-hud --new-session
codex-hud --doctor --share
```

`--share` prints a summary locally without uploading it. `--doctor --json` includes per-pane details and may contain paths and session identifiers. Check ownership and builds with `--doctor --strict` or observe changes with `--doctor --watch 30`.

## Update or recover

`codex-hud-sync` rebuilds this checkout and refreshes aliases. `codex-hud-upgrade` verifies a staged copy of the tracking branch before fast-forwarding. `codex-hud --list` shows sessions and observer health.

```bash
codex-hud --reload --all-dirs --outdated --dry-run
codex-hud --reload --all-dirs --outdated
codex-hud --reload-native --dry-run
codex-hud --reload-native
codex-hud --doctor --strict
```

- `--reload --target SESSION` replaces the observer while keeping Codex and its pane alive. Omitted display preferences carry over. `--all` is directory-scoped. `--all-dirs` uses each session's saved environment and directory within this installation, tmux server and Codex data home. `--outdated` selects only proven stale builds.
- `--reload-native` refreshes the shared provider. An embedded provider loads the new version on the next CLI launch.
- If an older window loses the HUD after `/resume`, save any draft, wait for work to finish and exit Codex. From a fresh terminal in the same directory, run `codex-hud resume` and select the conversation. New launches keep the provider on that process and preserve the ordinary `codex` default.
- Preview removal with `codex-hud-uninstall --dry-run`. `codex-hud-uninstall` removes managed aliases and stops verified observers while keeping the main panes. `codex-hud --kill --target SESSION` closes the whole session including Codex.

[Configuration](./docs/CONFIGURATION.md) · [Troubleshooting](./docs/TROUBLESHOOTING.md) · [Runtime](./docs/RUNTIME.md) · [Development](./docs/DEVELOPMENT.md) · [Changelog](./CHANGELOG.md)

[MIT](./LICENSE) · Inspired by Jarrod Watts' [claude-hud](https://github.com/jarrodwatts/claude-hud) for [OpenAI Codex CLI](https://github.com/openai/codex).
