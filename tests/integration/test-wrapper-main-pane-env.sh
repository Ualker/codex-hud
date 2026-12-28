#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/fake-tmux/fixture.sh"

# No assumption about the server's base-index, pane number or terminal size.
# Legacy split preferences may still be exported by a user's login shell.
export TMUX_MAIN_PANE_ID="%37"

run_case() {
  local cols="$1" rows="$2" provider="$3" log
  shift 3
  log="$(mktemp "$TEST_ROOT/launch.XXXXXXXX")"
  TEST_TERM_COLS="$cols" TEST_TERM_ROWS="$rows" TMUX_LOG_FILE="$log" \
    "$ROOT_DIR/bin/codex-hud" --new-session "$@" >/dev/null

  if ! grep -Eq "^new-session .* -x $cols -y $rows " "$log" ||
     ! grep -Fxq '@codex_hud_layout=native' "$log" ||
     ! grep -Fxq '@codex_hud_main_pane=%37' "$log" ||
     ! grep -Fxq "@codex_hud_provider=$provider" "$log" ||
     ! grep -Eq '^source-file-stdin: if-shell -F -t %37 .*#\{pane_pid\},100' "$log" ||
     ! grep -Eq '^source-file-stdin: set-option -t %37 @codex_hud_settings "[a-zA-Z0-9+/]+=*"$' "$log" ||
     ! grep -Eq '^attach-session .*; respawn-pane -k -t %37 env .* bash -c bash .*codex-hud-observer.* & cd .*native-codex.sh.*' "$log" ||
     [[ "$(grep -c 'respawn-pane' "$log")" != 1 ]]; then
    echo "expected one managed native launch in the full ${cols}x${rows} terminal ($provider)" >&2
    cat "$log" >&2
    exit 1
  fi
  if grep -Eq '(^| )(split-window|set-hook|resize-pane|select-pane|send-keys|history-limit)( |$)|^@codex_hud_(pane|auto|.*height.*)=' "$log"; then
    echo "new sessions must leave pane geometry, history and input untouched" >&2
    cat "$log" >&2
    exit 1
  fi
}

run_case 120 24 shared
run_case 120 60 embedded --profile local
run_case 120 120 no-daemon --no-daemon
run_case 70 60 external --remote unix://
run_case 50 8 shared
run_case 50 5 shared
CODEX_HUD_HEIGHT=7 CODEX_HUD_HEIGHT_AUTO=0 CODEX_HUD_HISTORY_LIMIT=10000 run_case 50 60 shared
CODEX_HUD_HEIGHT=9 CODEX_HUD_HEIGHT_AUTO=1 CODEX_HUD_HISTORY_LIMIT=99 run_case 120 10 shared

# An explicit bad root must fail before any tmux reservation or Codex launch.
touch "$TEST_ROOT/file"
for key in CODEX_HOME CODEX_SESSIONS_PATH; do
  for value in "$TEST_ROOT/missing" "$TEST_ROOT/file"; do
    for flag in --new-session --native; do
      : > "$TMUX_LOG_FILE"
      if out=$(env "$key=$value" "$ROOT_DIR/bin/codex-hud" "$flag" 2>&1) ||
          [[ "$out" != *"$key"* ]] || grep -q '^new-session ' "$TMUX_LOG_FILE"; then
        echo "expected $flag to reject invalid $key before reserving a session: $out" >&2
        exit 1
      fi
    done
  done
done

echo "test-wrapper-main-pane-env: PASS"
