#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/fake-tmux/fixture.sh"

fail() {
  echo "$1" >&2
  cat "$TMUX_LOG_FILE" "$TEST_ROOT/wrapper.log" >&2
  exit 1
}

run_case() {
  local label="$1" hint="$2" existing="${3:-}" policy="${4:-}"
  export TMUX_LOG_FILE="$TEST_ROOT/$label.log"
  TMUX_LIST_KEYS_OUTPUT="$existing" CODEX_HUD_BIND_TOGGLE="$policy" \
    "$ROOT_DIR/bin/codex-hud" --new-session >"$TEST_ROOT/wrapper.log" 2>&1 ||
    fail "$label failed"
  grep -Fxq "@codex_hud_keys=$hint" "$TMUX_LOG_FILE" || fail "$label advertised incorrect shortcuts"
  if grep -Eq 'send-keys|--switch|split-window' "$TMUX_LOG_FILE"; then
    fail "$label must never switch layouts or send keys to Codex"
  fi
}

expect_panel() {
  local key="$1" view="$2" binding
  binding=$(grep "^bind-key -T prefix $key " "$TMUX_LOG_FILE") || fail "expected Prefix+$key"
  for component in 'if-shell -F' '#{==:#{@codex_hud_layout},native}' \
    '#{==:#{pane_id},#{@codex_hud_main_pane}}' '#{?@codex_hud_channel,1,0}' \
    'run-shell -C' 'display-popup -E' '#{q:@codex_hud_node}' \
    "#{q:@codex_hud_root}/dist/panel/client.js $view #{pane_id} #{q:@codex_hud_channel}"; do
    [[ "$binding" == *"$component"* ]] || fail "Prefix+$key missing $component"
  done
}

no_rebind() {
  if grep -Eq "^(bind-key|unbind-key) -T prefix ($1)( |$)" "$TMUX_LOG_FILE"; then
    fail "unexpected change to Prefix+($1)"
  fi
}

run_case default HS
expect_panel H overview
expect_panel S current
no_rebind N
run_case repeated HS "$(cat "$TMUX_LOG_FILE.keys")"
no_rebind 'H|S|N'

# Respect each key independently, including user commands that mention HUD
# options or paths and repeatable bindings that resemble ours.
custom_h='bind-key -T prefix H select-window -t 0'
custom_s='bind-key -T prefix S display-message "#{@codex_hud_channel}"'
custom_n='bind-key -T prefix N display-message "#{@codex_hud_root}"'
run_case taken S "$custom_h"
no_rebind H
expect_panel S current
run_case repeatable S 'bind-key -r -T prefix H display-message "#{@codex_hud_pane}"'
no_rebind H
run_case custom H "$custom_s"$'\n'"$custom_n"
expect_panel H overview
no_rebind 'S|N'
run_case misleading H 'bind-key -T prefix S display-message "codex-statusline --watch"'
no_rebind S
viewer='bind-key -T prefix S run-shell -C "display-popup -E -w 94% -h 78% \"/tmp/example/bin/codex-statusline --watch --pane #{pane_id}\""'
run_case viewer HS "$viewer"
no_rebind S
run_case force H "$custom_h"$'\n'"$custom_s"$'\n'"$custom_n" 1
expect_panel H overview
no_rebind 'S|N'
run_case disabled - '' 0
no_rebind 'H|S|N'
TMUX_PREFIX=C-a run_case alternate-prefix -
expect_panel H overview
expect_panel S current

# Upgrade exact earlier bindings only. N must no longer switch the HUD.
legacy_h="bind-key -T prefix H run-shell \"tmux if-shell -F '#{@codex_hud_pane}' 'send-keys -t #{@codex_hud_pane} C-t' ''\""
legacy_n="bind-key -T prefix N run-shell -b \"test #{?@codex_hud_root,1,0} = 0 || PATH=#{q:@codex_hud_path} #{q:@codex_hud_root}/bin/codex-hud --switch toggle --target #{pane_id} >/dev/null 2>&1 || tmux display-message -t #{pane_id} 'HUD switch blocked. Check the prompt and run codex-hud --switch toggle --dry-run.'\""
run_case migrate HS "$legacy_h"$'\n'"$legacy_n"
expect_panel H overview
expect_panel S current
grep -Fxq 'unbind-key -T prefix N' "$TMUX_LOG_FILE" || fail "old Prefix+N survived"
run_case similar S "$legacy_h extra"$'\n'"$legacy_n extra"
no_rebind 'H|N'

TMUX_FAIL_LIST_KEYS=1 run_case unreadable -
no_rebind 'H|S|N'
TMUX_FAIL_BIND_KEY=1 run_case failed -
grep -Fq 'Could not install HUD panel shortcuts' "$TEST_ROOT/wrapper.log" || fail 'missing binding warning'

export TMUX_LOG_FILE="$TEST_ROOT/invalid.log"
: > "$TMUX_LOG_FILE"
if CODEX_HUD_BIND_TOGGLE=sometimes "$ROOT_DIR/bin/codex-hud" --new-session >"$TEST_ROOT/wrapper.log" 2>&1 ||
   ! grep -Fq 'CODEX_HUD_BIND_TOGGLE must be one of' "$TEST_ROOT/wrapper.log" ||
   grep -q '^new-session ' "$TMUX_LOG_FILE"; then
  fail "invalid shortcut policy must fail before creating a session"
fi

# CLI access is available when the two prefix keys are already in use.
export TMUX_SESSION_LIST=codex-hud-fixture TMUX_SESSION_NAME=codex-hud-fixture
export TMUX_PANEL_READY=1 TMUX_CLIENTS='/dev/ttys123|123:45678'
for command in --panel --details; do
  : > "$TMUX_LOG_FILE"
  "$ROOT_DIR/bin/codex-hud" "$command" --target %1
  view=overview
  [[ "$command" != --details ]] || view=current
  grep -Eq "^run-shell -C -t %1 display-popup -c /dev/ttys123 -t %1 .*client.js $view .* 123:45678$" "$TMUX_LOG_FILE" ||
    fail "$command must open $view on the selected client"
done

reject_panel() {
  : > "$TMUX_LOG_FILE"
  if "$ROOT_DIR/bin/codex-hud" "$1" --target %1 >"$TEST_ROOT/wrapper.log" 2>&1 ||
     grep -Eq 'display-popup|send-keys|new-session|respawn-pane' "$TMUX_LOG_FILE"; then
    fail "unsafe panel dispatch for $1"
  fi
}
TMUX_PANEL_READY=0 reject_panel --details
TMUX_CLIENTS='' reject_panel --panel
TMUX_CLIENTS=$'/dev/ttys123|123:45678\n/dev/ttys456|456:45678' reject_panel --details
TMUX_CLIENTS='client; kill-server|123:45678' reject_panel --panel
TMUX_CLIENTS='/dev/ttys123' reject_panel --details
TMUX_CLIENTS='/dev/ttys123|123:not-a-time' reject_panel --panel
for command in --toggle-mode --cycle-details --switch; do
  reject_panel "$command"
  grep -Fq 'Use --panel or --details' "$TEST_ROOT/wrapper.log" || fail "missing migration hint for $command"
done

echo "test-wrapper-toggle-binding: PASS"
