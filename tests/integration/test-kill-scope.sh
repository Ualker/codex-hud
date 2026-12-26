#!/usr/bin/env bash
# Exercise exact selection and concurrent session changes on a private server.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TEST_ROOT=$(mktemp -d /tmp/hud-kill.XXXXXX)
unset TMUX TMUX_PANE CODEX_HOME CODEX_SESSIONS_PATH
export HOME="$TEST_ROOT" TMUX_TMPDIR="$TEST_ROOT" XDG_CONFIG_HOME="$TEST_ROOT/.config" SHELL=/bin/sh
REAL_TMUX=$(command -v tmux)
export REAL_TMUX
cleanup() {
  "$REAL_TMUX" kill-server 2>/dev/null || true
  rm -rf "$TEST_ROOT"
}
trap cleanup EXIT

mkdir -p "$TEST_ROOT/prj" "$TEST_ROOT/bin"
cd "$TEST_ROOT/prj"
wrapper="$ROOT_DIR/bin/codex-hud"
old=codex-hud-old
new=codex-hud-new
other=codex-hud-other-project
tmux -f /dev/null new-session -d -s work 'exec sleep 120'

new_session() {
  tmux new-session -d -s "$1" 'exec sleep 120'
  tmux set-option -t "=$1:" @codex_hud_cwd "${2:-$PWD}"
}
sessions() {
  tmux list-sessions -F '#{session_name}' | LC_ALL=C sort
}
assert_sessions() {
  local expected actual
  expected=$(printf '%s\n' work "$@" | LC_ALL=C sort)
  actual=$(sessions)
  if [[ "$expected" != "$actual" ]]; then
    printf 'Expected sessions:\n%s\nActual sessions:\n%s\n' "$expected" "$actual" >&2
    exit 1
  fi
}

new_session "$old"
new_session "$new"
new_session "$other" "$HOME"
if out=$("$wrapper" --kill 2>&1); then
  echo "ambiguous directory must require --target" >&2
  exit 1
fi
[[ "$out" == *"--target"* && "$out" == *"$old"* && "$out" == *"$new"* ]]
if "$wrapper" --kill --target missing 2>/dev/null; then exit 1; fi
if "$wrapper" --kill --all --target "$old" 2>/dev/null; then exit 1; fi
assert_sessions "$old" "$new" "$other"

# The current pane wins even with a second candidate in the same directory.
pane=$(tmux display-message -pt "=$old:" '#{pane_id}')
socket=$(tmux display-message -pt "=$old:" '#{socket_path},#{pid},0')
out=$(TMUX="$socket" TMUX_PANE="$pane" "$wrapper" --kill)
[[ "$out" == *"$old"* ]]
assert_sessions "$new" "$other"
new_session "$old"
"$wrapper" --kill --target "$new"
assert_sessions "$old" "$other"
pane=$(tmux display-message -pt "=$old:" '#{pane_id}')
"$wrapper" --kill --target "$pane"
assert_sessions "$other"
new_session "$old"
"$wrapper" --kill
assert_sessions "$other"
new_session "$old"
new_session "$new"
out=$("$wrapper" --kill --all)
[[ "$out" != *"$other"* ]]
assert_sessions "$other"
if out=$("$wrapper" --kill 2>&1); then exit 1; fi
[[ "$out" == *"No codex-hud session"* ]]
assert_sessions "$other"

registered_hud() {
  new_session "$old"
  hud=$(tmux split-window -d -t "=$old:" -P -F '#{pane_id}' bash "$TEST_ROOT/bin/codex-hud-renderer")
  tmux set-option -t "=$old:" @codex_hud_pane "$hud"
}
cp "$wrapper" "$TEST_ROOT/bin/codex-hud"
printf 'exec sleep 120\n' > "$TEST_ROOT/bin/codex-hud-renderer"
registered_hud
"$wrapper" --kill --target "$old"
assert_sessions "$other"

# Interleave an exit or name reuse immediately before the wrapper's kill.
# The real tmux server still decides what the submitted command targets.
cat > "$TEST_ROOT/bin/tmux" <<'RACE'
#!/usr/bin/env bash
set -eu
if [[ "$1" == if-shell && "$*" == *kill-session* && "$CHANGE" == pane ]]; then
  "$REAL_TMUX" respawn-pane -k -t "$HUD" 'exec sleep 120'
  "$REAL_TMUX" display-message -pt "$HUD" '#{pane_pid}' > "$HOME/reused"
elif [[ "$1" == kill-session || ( "$1" == if-shell && "$*" == *kill-session* ) ]]; then
  "$REAL_TMUX" kill-session -t =codex-hud-t1
  if [[ "$CHANGE" == reuse ]]; then
    "$REAL_TMUX" new-session -d -s codex-hud-t1 'exec sleep 120'
  fi
  touch "$HOME/interleaved"
fi
exec "$REAL_TMUX" "$@"
RACE
chmod +x "$TEST_ROOT/bin/tmux"
registered_hud
if PATH="$TEST_ROOT/bin:$PATH" CHANGE=pane HUD="$hud" "$wrapper" --kill --target "$old" 2>/dev/null; then
  echo "a repurposed HUD pane must survive a concurrent kill" >&2
  exit 1
fi
[[ "$(tmux display-message -pt "$hud" '#{pane_pid}')" == "$(cat "$HOME/reused")" ]]
assert_sessions "$old" "$other"
tmux kill-session -t "=$old"
new_session codex-hud-t10 "$HOME"
for change in exit reuse; do
  new_session codex-hud-t1
  args=(--target codex-hud-t1)
  if [[ "$change" == reuse ]]; then args=(--all); fi
  rm -f "$HOME/interleaved"
  if out=$(PATH="$TEST_ROOT/bin:$PATH" CHANGE="$change" "$wrapper" --kill "${args[@]}" 2>&1); then
    echo "a changed session must not report a successful kill" >&2
    exit 1
  fi
  [[ -f "$HOME/interleaved" && "$out" != *"Killed session:"* ]]
  if [[ "$change" == exit ]]; then
    assert_sessions "$other" codex-hud-t10
  else
    assert_sessions "$other" codex-hud-t10 codex-hud-t1
  fi
done
echo "test-kill-scope: PASS"
