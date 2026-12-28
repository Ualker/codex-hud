#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/fake-tmux/fixture.sh"
TEST_TMP_DIR="$TEST_ROOT"
FAKE_BIN_DIR="$TEST_TMP_DIR/codex's dir;\$(marker)"
FAKE_SHELL_DIR="$TEST_TMP_DIR/shell's dir;\$(marker)"
FAKE_SHELL_PATH="$FAKE_SHELL_DIR/user shell"
LOG_FILE="$TEST_TMP_DIR/tmux.log"
OUTPUT_FILE="$TEST_TMP_DIR/wrapper.log"
CODEX_MARKER_FILE="$TEST_TMP_DIR/codex-ran"
SHELL_MARKER_FILE="$TEST_TMP_DIR/shell-resumed"
INJECTION_MARKER_FILE="$TEST_TMP_DIR/command-substitution-ran"

fail() {
  echo "test-wrapper-command-visibility: FAIL - $1" >&2
  [[ -f "$LOG_FILE" ]] && { echo "--- tmux log ---" >&2; cat "$LOG_FILE" >&2; }
  [[ -f "$OUTPUT_FILE" ]] && { echo "--- wrapper output ---" >&2; cat "$OUTPUT_FILE" >&2; }
  exit 1
}

mkdir -p "$FAKE_BIN_DIR" "$FAKE_SHELL_DIR"

cat > "$FAKE_BIN_DIR/codex" <<'FAKE'
#!/usr/bin/env bash
printf '%s\0' "$@" > "${CODEX_MARKER_FILE:?}"
exit 7
FAKE

cat > "$FAKE_SHELL_PATH" <<'FAKE'
#!/usr/bin/env bash
printf 'shell\n' > "${SHELL_MARKER_FILE:?}"
exit 0
FAKE

cat > "$FAKE_BIN_DIR/marker" <<'FAKE'
#!/usr/bin/env bash
printf 'injected\n' > "${INJECTION_MARKER_FILE:?}"
FAKE

chmod +x "$FAKE_BIN_DIR/codex" "$FAKE_BIN_DIR/marker" "$FAKE_SHELL_PATH"
export PATH="$FAKE_BIN_DIR:$PATH" SHELL="$FAKE_SHELL_PATH"
export CODEX_MARKER_FILE SHELL_MARKER_FILE INJECTION_MARKER_FILE
export TMUX_PANE_SCRIPT="$TEST_TMP_DIR/pane-command"
prompt=$'don\'t run $(marker); "quoted"\nnext line'
"$ROOT_DIR/bin/codex-hud" --new-session --no-daemon "$prompt" >"$OUTPUT_FILE" 2>&1

if grep -q '^send-keys ' "$LOG_FILE"; then
  fail "Codex launch is still injected into the interactive shell with send-keys"
fi

launch_line="$(grep -m1 '^attach-session .*; respawn-pane -k -t %1 env .* bash -c ' "$LOG_FILE" || true)"
if [[ -z "$launch_line" ]]; then
  fail "expected a direct respawn-pane launch command"
fi

[[ -s "$TMUX_PANE_SCRIPT" ]] || fail "missing bash -c argument"
runtime_cmd="$(cat "$TMUX_PANE_SCRIPT")"
for required in 'codex-hud-observer' 'cd ' 'native-codex.sh' 'exec '; do
  if [[ "$runtime_cmd" != *"$required"* ]]; then
    fail "respawn-pane launch is missing required component: $required"
  fi
done
if [[ "$runtime_cmd" == *"tmux kill-session"* ]]; then
  fail "Codex launch must return to a shell instead of killing the tmux session"
fi
if [[ "$runtime_cmd" == *"$FAKE_BIN_DIR/codex"* || "$runtime_cmd" == *"$FAKE_SHELL_PATH"* ]]; then
  fail "unescaped quote in an executable path"
fi

# Replay tmux's exact bash argument. The fake CLI exits 7, which must still
# return to the selected shell. Its input must remain one literal argument.
TMUX_PANE=%1 bash -c "$runtime_cmd"
node --input-type=module - "$prompt" <<'JS'
import assert from 'node:assert/strict';
import fs from 'node:fs';
const args = fs.readFileSync(process.env.CODEX_MARKER_FILE, 'utf8').split('\0');
assert.deepEqual(args.slice(-3), ['--no-daemon', process.argv[2], '']);
assert.equal(args.filter(v => v === '--no-daemon').length, 1);
assert.ok(args.includes('tui.status_line_provider={server="codex-hud",tool="statusline"}'));
JS
if [[ "$(cat "$SHELL_MARKER_FILE" 2>/dev/null || true)" != "shell" ]]; then
  fail "emitted pane command did not resume the user shell after Codex exited"
fi
if [[ -e "$INJECTION_MARKER_FILE" ]]; then
  fail "shell metacharacters from an executable path were evaluated"
fi

echo "test-wrapper-command-visibility: PASS"
