#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/fake-tmux/fixture.sh"

hash_cwd() {
  local cwd="$1"
  if command -v md5sum >/dev/null 2>&1; then
    printf "%s" "$cwd" | md5sum | awk '{print $1}' | cut -c1-8
    return
  fi
  if command -v md5 >/dev/null 2>&1; then
    printf "%s" "$cwd" | md5 -q 2>/dev/null | cut -c1-8
    return
  fi
  printf "%s" "$cwd" | shasum -a 256 | awk '{print $1}' | cut -c1-8
}

session_prefix="codex-hud-$(hash_cwd "$PWD")"
existing_session="${session_prefix}-20260209093000-4242"

run_and_assert_new_session() {
  local label="$1"
  shift
  local log_file
  log_file="$(mktemp "$FAKE_BIN_DIR/tmux.XXXXXXXX")"
  export TMUX_LOG_FILE="$log_file"
  export TMUX_SESSION_LIST="$existing_session"

  "$ROOT_DIR/bin/codex-hud" "$@" >"$FAKE_BIN_DIR/wrapper.log" 2>&1

  if ! grep -q '^new-session ' "$log_file"; then
    echo "[$label] expected new-session command" >&2
    cat "$log_file" >&2
    exit 1
  fi
  if ! grep -Fq 'attach-session -t $1 ; respawn-pane -k -t %1 ' "$log_file"; then
    echo "[$label] expected a foreground launch on the newly allocated session ID" >&2
    exit 1
  fi
  if grep -q "attach-session -t $existing_session" "$log_file" || grep -Fq 'attach-session -t $0 ' "$log_file"; then
    echo "[$label] should not attach existing session" >&2
    cat "$log_file" >&2
    exit 1
  fi
  if grep -q '^kill-session ' "$log_file"; then
    echo "[$label] should keep the tmux session after the attached client exits" >&2
    cat "$log_file" >&2
    exit 1
  fi
  if grep -q 'tmux kill-session' "$log_file"; then
    echo "[$label] should not inject tmux kill-session into the Codex pane command" >&2
    cat "$log_file" >&2
    exit 1
  fi
}

run_and_assert_attach_existing() {
  local label="$1"
  shift
  local log_file
  log_file="$(mktemp "$FAKE_BIN_DIR/tmux.XXXXXXXX")"
  export TMUX_LOG_FILE="$log_file"
  export TMUX_SESSION_LIST="$existing_session"

  "$ROOT_DIR/bin/codex-hud" "$@" >"$FAKE_BIN_DIR/wrapper.log" 2>&1

  if grep -Eq 'respawn-pane|split-window|send-keys|codex-hud-observer' "$log_file"; then
    echo "[$label] cannot restart the original pane or its observer during attach" >&2
    exit 1
  fi
  if grep -q '^new-session ' "$log_file"; then
    echo "[$label] should not create new session" >&2
    cat "$log_file" >&2
    exit 1
  fi
  local main="${TMUX_STORED_MAIN_PANE:-$TMUX_MAIN_PANE_ID}"
  if ! grep -Fxq "select-window -t $main ; select-pane -t $main" "$log_file"; then
    echo "[$label] must restore the registered Codex pane even after a user split" >&2
    exit 1
  fi
  if ! grep -Fq 'attach-session -t $0 ' "$log_file"; then
    echo "[$label] expected attach to existing session" >&2
    cat "$log_file" >&2
    exit 1
  fi
  if grep -q '^kill-session ' "$log_file"; then
    echo "[$label] should keep the tmux session after the attached client exits" >&2
    cat "$log_file" >&2
    exit 1
  fi
}

run_and_assert_noncritical_setup_failure_keeps_session() {
  local label="$1"
  local log_file
  log_file="$(mktemp "$FAKE_BIN_DIR/tmux.XXXXXXXX")"
  export TMUX_LOG_FILE="$log_file"
  export TMUX_SESSION_LIST=""
  export TMUX_FAIL_BIND_KEY="1"

  set +e
  "$ROOT_DIR/bin/codex-hud" >"$FAKE_BIN_DIR/wrapper.log" 2>&1
  local status=$?
  set -e
  unset TMUX_FAIL_BIND_KEY

  if ! grep -Fq "Could not install HUD panel shortcuts" "$FAKE_BIN_DIR/wrapper.log" ||
     ! grep -q '^attach-session .*; respawn-pane ' "$log_file"; then
    echo "[$label] expected warning and main pane startup after failed binding" >&2
    cat "$FAKE_BIN_DIR/wrapper.log" >&2
    exit 1
  fi
  if [[ "$status" -ne 0 ]]; then
    echo "[$label] noncritical bind-key failure should not abort the wrapper" >&2
    cat "$FAKE_BIN_DIR/wrapper.log" >&2
    exit 1
  fi
  if ! grep -q '^new-session ' "$log_file"; then
    echo "[$label] expected new-session command" >&2
    cat "$log_file" >&2
    exit 1
  fi
  if grep -q '^kill-session ' "$log_file"; then
    echo "[$label] noncritical HUD setup failure should not kill the Codex tmux session" >&2
    cat "$log_file" >&2
    exit 1
  fi
}

unset CODEX_HUD_AUTO_ATTACH
unset CODEX_HUD_NO_ATTACH
run_and_assert_attach_existing "default-plain-attach-existing"
run_and_assert_new_session "default-with-codex-args-starts-new" "hello"

export CODEX_HUD_AUTO_ATTACH="1"
run_and_assert_attach_existing "env-auto-attach"
unset CODEX_HUD_AUTO_ATTACH

run_and_assert_attach_existing "cli-attach" --attach
TMUX_PANES=$'%5\n%37\n%9' TMUX_STORED_MAIN_PANE=%37 run_and_assert_attach_existing "user-split"
TMUX_PANES=$'%2\n%1' TMUX_STORED_HUD_PANE=%2 run_and_assert_attach_existing "old-split"

export CODEX_HUD_AUTO_ATTACH="1"
run_and_assert_new_session "cli-new-session-overrides" --new-session
unset CODEX_HUD_AUTO_ATTACH

invalid_log="$(mktemp "$FAKE_BIN_DIR/tmux.XXXXXXXX")"
export TMUX_LOG_FILE="$invalid_log"
export TMUX_SESSION_LIST="$existing_session"
export CODEX_HUD_AUTO_ATTACH="maybe"
set +e
"$ROOT_DIR/bin/codex-hud" >"$FAKE_BIN_DIR/wrapper.log" 2>&1
status=$?
set -e
if [[ "$status" -eq 0 ]]; then
  echo "[invalid-boolean] expected non-zero exit" >&2
  exit 1
fi
if ! grep -q 'CODEX_HUD_AUTO_ATTACH must be one of' "$FAKE_BIN_DIR/wrapper.log"; then
  echo "[invalid-boolean] expected validation error message" >&2
  cat "$FAKE_BIN_DIR/wrapper.log" >&2
  exit 1
fi
unset CODEX_HUD_AUTO_ATTACH

run_and_assert_noncritical_setup_failure_keeps_session "noncritical-setup-failure-keeps-session"

echo "test-session-attach-policy: PASS"
