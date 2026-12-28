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
cp -R "$ROOT_DIR/bin/." "$TEST_ROOT/bin/"
ln -s "$ROOT_DIR/dist" "$TEST_ROOT/dist"
wrapper="$TEST_ROOT/bin/codex-hud"
printf 'exec sleep 120\n' > "$TEST_ROOT/bin/codex-hud-renderer"
printf '#!/bin/sh\nexec sleep 120\n' > "$TEST_ROOT/bin/codex"
chmod +x "$TEST_ROOT/bin/codex"
old=codex-hud-old
new=codex-hud-new
other=codex-hud-other-project
tmux -f /dev/null new-session -d -s work 'exec sleep 120'

new_session() {
  main=$(tmux new-session -d -s "$1" -P -F '#{pane_id}' bash -c \
    "cd $PWD && env -u CMUX_SOCKET_CAPABILITY $TEST_ROOT/bin/codex || :; exec env -u CMUX_SOCKET_CAPABILITY /bin/sh")
  hud=$(tmux split-window -d -t "$main" -P -F '#{pane_id}' bash -c \
    "cd $PWD && exec env CODEX_HUD_MAIN_PANE=$main CODEX_HUD_TMUX_SESSION=$1 bash $TEST_ROOT/bin/codex-hud-renderer")
  tmux set-option -t "=$1:" @codex_hud_main_pane "$main"
  tmux set-option -t "=$1:" @codex_hud_pane "$hud"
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

# The prefix, directory and even a stale main marker can all belong to
# an ordinary tmux session. No form of selection proves HUD ownership.
plain=codex-hud-debug
pane=$(tmux new-session -d -s "$plain" -P -F '#{pane_id}' 'exec sleep 120')
pid=$(tmux display-message -pt "$pane" '#{pane_pid}')
refuse_plain() {
  local out
  if out=$("$wrapper" --kill "$@" 2>&1); then
    echo "unregistered session was killed: $out" >&2
    exit 1
  fi
  [[ "$out" == *"Cannot verify the registered HUD"* ]]
  [[ "$(tmux display-message -pt "$pane" '#{pane_pid}')" == "$pid" ]]
  assert_sessions "$plain" "$other"
}
TMUX="$socket" TMUX_PANE="$pane" refuse_plain
refuse_plain --target "$plain"
refuse_plain --target "$pane"
tmux set-option -t "$plain" @codex_hud_cwd "$PWD"
tmux set-option -t "$plain" @codex_hud_main_pane "$pane"
refuse_plain
new_session "$old"
refuse_plain --all
tmux kill-session -t "=$plain"

# A checkout or data namespace mismatch must not close a genuine split.
new_session "$old"
mkdir "$TEST_ROOT/another-home"
if CODEX_HOME="$TEST_ROOT/another-home" "$wrapper" --kill --target "$old" 2>/dev/null; then exit 1; fi
if "$ROOT_DIR/bin/codex-hud" --kill --target "$old" 2>/dev/null; then exit 1; fi
assert_sessions "$old" "$other"
"$wrapper" --kill --target "$old"
assert_sessions "$other"

# A pane may already have changed before the wrapper takes its snapshot.
for role in main hud; do
  new_session "$old"
  victim="${!role}"
  tmux respawn-pane -k -t "$victim" 'exec sleep 120'
  pid=$(tmux display-message -pt "$victim" '#{pane_pid}')
  if "$wrapper" --kill --target "$old" 2>/dev/null; then exit 1; fi
  [[ "$(tmux display-message -pt "$victim" '#{pane_pid}')" == "$pid" ]]
  tmux kill-session -t "=$old"
done

# Interleave an exit or name reuse immediately before the wrapper's kill.
# The real tmux server still decides what the submitted command targets.
cat > "$TEST_ROOT/bin/tmux" <<'RACE'
#!/usr/bin/env bash
set -eu
if [[ "$1" == if-shell && "$*" == *kill-session* && "$CHANGE" == pane ]]; then
  "$REAL_TMUX" respawn-pane -k -t "$VICTIM" 'exec sleep 120'
  "$REAL_TMUX" display-message -pt "$VICTIM" '#{pane_pid}' > "$HOME/reused"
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
for role in main hud; do
  new_session "$old"
  victim="${!role}"
  if PATH="$TEST_ROOT/bin:$PATH" CHANGE=pane VICTIM="$victim" "$wrapper" --kill --target "$old" 2>/dev/null; then
    echo "a repurposed $role pane must survive a concurrent kill" >&2
    exit 1
  fi
  [[ "$(tmux display-message -pt "$victim" '#{pane_pid}')" == "$(cat "$HOME/reused")" ]]
  assert_sessions "$old" "$other"
  tmux kill-session -t "=$old"
done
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
