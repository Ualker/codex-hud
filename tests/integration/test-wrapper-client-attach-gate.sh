#!/usr/bin/env bash
# Run the wrapper on a private server. A first launch is allowed only after
# its layout and its own client attachment both succeed.
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TEST_ROOT="$(mktemp -d)"
FAKE_BIN_DIR="$TEST_ROOT/bin"
TMUX_DIR="$TEST_ROOT/tmux"
mkdir "$FAKE_BIN_DIR" "$TMUX_DIR" "$TEST_ROOT/home"
unset TMUX TMUX_PANE CODEX_HOME CODEX_SESSIONS_PATH
export TMUX_TMPDIR="$TMUX_DIR" HOME="$TEST_ROOT/home" SHELL=/bin/sh
while IFS= read -r name; do
  case "$name" in CMUX_*|CODEX_HUD_*) unset "$name" ;; esac
done < <(compgen -e)
cleanup() {
  "${HUD_TEST_REAL_NODE:-node}" "$ROOT_DIR/tests/helpers/stop-tmux.mjs" "$TMUX_DIR"
  rm -rf "$TEST_ROOT"
}
trap cleanup EXIT

cat > "$FAKE_BIN_DIR/codex" <<'SH'
#!/bin/sh
if [ "$1" = app-server ]; then exit 1; fi
printf '%s\n' "$*" >> "$HOME/launched"
exec sleep 90
SH
cat > "$FAKE_BIN_DIR/tput" <<'SH'
#!/bin/sh
case "$1" in lines) echo "$TEST_LINES" ;; cols) echo 100 ;; esac
SH
chmod +x "$FAKE_BIN_DIR/codex" "$FAKE_BIN_DIR/tput"
export TEST_LINES=24
tmux -f /dev/null new-session -d -s bootstrap 'exec sleep 90'
tmux set-hook -g client-attached 'set-option -q @user_hook_ran yes'
initial_pid=$(tmux display-message -pt bootstrap '#{pane_pid}')

assert_cancelled() {
  local lines="$1" message="$2"
  if env PATH="$FAKE_BIN_DIR:$PATH" TEST_LINES="$lines" "$ROOT_DIR/bin/codex-hud" \
      --new-session "must never run" </dev/null >"$TEST_ROOT/log" 2>&1; then
    echo 'Expected the first launch to fail' >&2
    exit 1
  fi
  grep -Eq "$message" "$TEST_ROOT/log" || { cat "$TEST_ROOT/log" >&2; exit 1; }
  [[ ! -e "$HOME/launched" ]]
  # No dormant process can execute the prompt later, even on a manual attach.
  [[ "$(tmux list-sessions -F '#{session_name}')" == bootstrap ]]
  [[ "$(tmux display-message -pt bootstrap '#{pane_pid}')" == "$initial_pid" ]]
}
# Even two rows now reach the attach gate. No split needs to fit first.
assert_cancelled 2 'not a terminal'
assert_cancelled 24 'not a terminal'

source "$ROOT_DIR/tests/helpers/attached-wrapper.sh"
start_attached_wrapper
for _ in $(seq 1 200); do
  [[ -s "$HOME/launched" ]] && break
  sleep 0.05
done
[[ -f "$HOME/launched" && "$(wc -l < "$HOME/launched")" -eq 1 ]]
[[ -z "$(tmux show-option -qv -t "$hud_session" @codex_hud_attach_owner)" ]]
[[ "$(tmux show-option -qv -t "$hud_session" @user_hook_ran)" == yes ]]
tmux detach-client -s "=$hud_session"
tmux has-session -t "=$hud_session"
[[ "$(tmux display-message -pt "$hud_session" '#{session_attached}')" == 0 ]]
trap - EXIT
cleanup
echo 'test-wrapper-client-attach-gate: PASS'
