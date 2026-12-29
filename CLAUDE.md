# Repository guidance

[Codex HUD v2.0.1](./CHANGELOG.md)

The Bash launcher starts a single managed tmux pane. The native footer consumes Codex status line snapshots through the MCP provider in `src/statusline/`. A supervised TypeScript observer maintains session state and feeds the optional tmux popup. SQLite and TUI logs establish ownership. The panel reads session activity from JSONL.

- Build with `npm run build` and check types with `npm run typecheck`. Install locked dependencies with `npm ci`. Generated `node_modules` and `dist` stay out of version control.
- Run `npm test` and `node tests/e2e/test-agent-status-hud.mjs` on a separate checkout with private home, temporary and tmux directories. Never run manual tmux or end-to-end scripts on an active user server.
- Verify input on a real PTY. Test selection with multiple attached clients, conflicting keys and a repurposed pane. Test native file events and polling in the same source tree. Observer reload must preserve the Codex process, pane and draft. Building alone leaves existing processes running.
- Keep the current commands and configuration in the translated READMEs and `docs/CONFIGURATION.md`. Regenerate terminal examples with `npm run docs:previews`.
- Add release notes to the Unreleased section in `CHANGELOG.md`. Use `npm run bump -- patch` (or `minor`, `major`) to update the package, lock and current guides together. Run `npm run version:check` before release.
