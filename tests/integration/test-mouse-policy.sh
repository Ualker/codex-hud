#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/fake-tmux/fixture.sh"

assert_mouse_setting() {
  local label="$1"
  local expected="$2"
  local log_file
  log_file="$(mktemp "$FAKE_BIN_DIR/tmux.XXXXXXXX")"

  export TMUX_LOG_FILE="$log_file"
  "$ROOT_DIR/bin/codex-hud" >"$FAKE_BIN_DIR/wrapper.log" 2>&1

  if ! grep -q "mouse=${expected}" "$log_file"; then
    echo "[$label] expected mouse=${expected}" >&2
    cat "$log_file" >&2
    exit 1
  fi

  if [[ "$expected" == "on" ]]; then
    if ! grep -q "wheel-scroll-lines=1" "$log_file"; then
      echo "[$label] expected wheel-scroll-lines=1 when mouse is on" >&2
      cat "$log_file" >&2
      exit 1
    fi
  elif grep -q "wheel-scroll-lines=" "$log_file"; then
    echo "[$label] explicit mouse off must keep the user's scroll speed" >&2
    exit 1
  fi
}

unset CODEX_HUD_MOUSE
assert_mouse_setting "default-on" "on"

export CODEX_HUD_MOUSE="0"
assert_mouse_setting "explicit-off" "off"
unset CODEX_HUD_MOUSE

invalid_log="$(mktemp "$FAKE_BIN_DIR/tmux.XXXXXXXX")"
export TMUX_LOG_FILE="$invalid_log"
export CODEX_HUD_MOUSE="maybe"
set +e
"$ROOT_DIR/bin/codex-hud" >"$FAKE_BIN_DIR/wrapper.log" 2>&1
status=$?
set -e
if [[ "$status" -eq 0 ]]; then
  echo "[invalid-mouse] expected non-zero exit" >&2
  exit 1
fi
if ! grep -q 'CODEX_HUD_MOUSE must be one of' "$FAKE_BIN_DIR/wrapper.log"; then
  echo "[invalid-mouse] expected validation error message" >&2
  cat "$FAKE_BIN_DIR/wrapper.log" >&2
  exit 1
fi
unset CODEX_HUD_MOUSE

echo "test-mouse-policy: PASS"
