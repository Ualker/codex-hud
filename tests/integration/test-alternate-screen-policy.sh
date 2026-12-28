#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/fake-tmux/fixture.sh"

assert_window_option() {
  local label="$1"
  local expected="$2"
  local log_file
  log_file="$(mktemp "$FAKE_BIN_DIR/tmux.XXXXXXXX")"

  export TMUX_LOG_FILE="$log_file"
  "$ROOT_DIR/bin/codex-hud" >"$FAKE_BIN_DIR/wrapper.log" 2>&1

  if ! grep -q "window:alternate-screen=${expected}" "$log_file"; then
    echo "[$label] expected alternate-screen=${expected}" >&2
    cat "$log_file" >&2
    exit 1
  fi
}

unset CODEX_HUD_ALTERNATE_SCREEN
assert_window_option "default-on" "on"

export CODEX_HUD_ALTERNATE_SCREEN="0"
assert_window_option "explicit-off" "off"

export CODEX_HUD_ALTERNATE_SCREEN="1"
assert_window_option "explicit-on" "on"
unset CODEX_HUD_ALTERNATE_SCREEN

log_file_invalid="$(mktemp "$FAKE_BIN_DIR/tmux.XXXXXXXX")"
export TMUX_LOG_FILE="$log_file_invalid"
export CODEX_HUD_ALTERNATE_SCREEN="maybe"
set +e
"$ROOT_DIR/bin/codex-hud" >"$FAKE_BIN_DIR/wrapper.log" 2>&1
status=$?
set -e
if [[ "$status" -eq 0 ]]; then
  echo "[invalid-alternate-screen] expected non-zero exit" >&2
  exit 1
fi
if ! grep -q 'CODEX_HUD_ALTERNATE_SCREEN must be one of' "$FAKE_BIN_DIR/wrapper.log"; then
  echo "[invalid-alternate-screen] expected validation error message" >&2
  cat "$FAKE_BIN_DIR/wrapper.log" >&2
  exit 1
fi
unset CODEX_HUD_ALTERNATE_SCREEN

echo "test-alternate-screen-policy: PASS"
