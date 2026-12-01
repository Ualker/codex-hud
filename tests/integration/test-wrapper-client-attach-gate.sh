#!/usr/bin/env bash
set -euo pipefail
export HUD_TEST_REAL_NODE="$(command -v node)"

# Verifies the PR#8 client-attach launch gate at two levels:
#   1. Structural semantics of what the wrapper emits into tmux (gate is
#      initialized closed, the client-attached hook opens it, a plain non-append
#      set-hook is used, the wait is bounded, and the gate is armed before the
#      launch is sent).
#   2. Runtime behavior of the *actual* wait-loop string the wrapper produces,
#      executed against a stateful fake tmux: it must block while closed,
#      release when the gate opens, and fail open at the iteration cap.
#
# The fake tmux used for the wrapper run (level 1) is a stateless logger, so it
# cannot prove runtime behavior on its own. Level 2 extracts the real command
# and runs it directly, which is what makes this test resistant to mutations
# that delete the gate while leaving the surrounding commands in place.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
FAKE_TMUX_DIR="$SCRIPT_DIR/fake-tmux"
FAKE_BIN_DIR="$(mktemp -d)"
STATE_DIR="$(mktemp -d)"
log_file=""
output_log=""

cleanup() {
  rm -rf "$FAKE_BIN_DIR" "$STATE_DIR"
  [[ -n "$log_file" ]] && rm -f "$log_file"
  [[ -n "$output_log" ]] && rm -f "$output_log"
}
trap cleanup EXIT

fail() {
  echo "test-wrapper-client-attach-gate: FAIL - $1" >&2
  [[ -n "$log_file" && -f "$log_file" ]] && { echo "--- tmux log ---" >&2; cat "$log_file" >&2; }
  exit 1
}

cat > "$FAKE_BIN_DIR/codex" <<'FAKE'
#!/usr/bin/env bash
exit 0
FAKE

cat > "$FAKE_BIN_DIR/node" <<'FAKE'
#!/usr/bin/env bash
if [[ "${1:-}" == */dist/namespace.js ]]; then exec "$HUD_TEST_REAL_NODE" "$@"; fi
if [[ "${1:-}" == "--version" ]]; then
  echo "v20.19.0"
  exit 0
fi
exit 0
FAKE

cat > "$FAKE_BIN_DIR/npm" <<'FAKE'
#!/usr/bin/env bash
exit 0
FAKE

cat > "$FAKE_BIN_DIR/tput" <<'FAKE'
#!/usr/bin/env bash
if [[ "${1:-}" == "lines" ]]; then
  echo "24"
  exit 0
fi
if [[ "${1:-}" == "cols" ]]; then
  echo "80"
  exit 0
fi
echo "0"
FAKE

chmod +x "$FAKE_BIN_DIR/codex" "$FAKE_BIN_DIR/node" "$FAKE_BIN_DIR/npm" "$FAKE_BIN_DIR/tput"

# Keep the fixture independent from a real cmux session running the tests.
while IFS= read -r name; do
  unset "$name"
done < <(env | sed -n 's/^\(CMUX_[A-Za-z0-9_]*\)=.*/\1/p' | LC_ALL=C sort -u)

export PATH="$FAKE_BIN_DIR:$FAKE_TMUX_DIR:$PATH"
export CODEX_HUD_HEIGHT="5"
export CODEX_HUD_HEIGHT_AUTO="0"

log_file="$(mktemp)"
output_log="$(mktemp)"
export TMUX_LOG_FILE="$log_file"
export TMUX_MAIN_PANE_ID="%1"
export TMUX_PANE_ID="%2"
export TMUX_PANES=$'%1\n%2'
export TMUX_SPLIT_PANE_ID="%2"
export TMUX_BASE_HEIGHT="5"
export TMUX_HEIGHT="5"
export TMUX_HEIGHT_MIN="5"
export TMUX_HEIGHT_MAX="12"
export TMUX_AUTO="0"
export TMUX_PANE_WIDTH="120"
export TMUX_PANE_HEIGHT="5"

"$ROOT_DIR/bin/codex-hud" >"$output_log" 2>&1

# ---------------------------------------------------------------------------
# Level 1: structural semantics of the emitted tmux commands.
# ---------------------------------------------------------------------------

# The gate must be initialized to the closed state (0) before anything waits.
if ! grep -q '@codex_hud_client_attached 0' "$log_file"; then
  fail "gate was not initialized to the closed state (@codex_hud_client_attached 0)"
fi

# The client-attached hook must open the gate (set it to 1).
hook_line="$(grep -m1 '^set-hook .*client-attached' "$log_file" || true)"
if [[ -z "$hook_line" ]]; then
  fail "no client-attached hook was registered"
fi
if ! grep -q '@codex_hud_client_attached 1' <<<"$hook_line"; then
  fail "client-attached hook does not open the gate (@codex_hud_client_attached 1)"
fi

# A plain (non-append) set-hook must be used so tmux >= 3.2 is not required.
if grep -q 'set-hook[[:space:]].*-a[[:space:]]' <<<"$hook_line"; then
  fail "client-attached hook uses 'set-hook -a' (append); a plain set-hook is required"
fi

# The launch must be gated and started as the pane process so its command is
# not typed into and echoed by the interactive shell.
if grep -q '^send-keys .*@codex_hud_client_attached' "$log_file"; then
  fail "codex launch is still injected with send-keys"
fi
launch_line="$(grep -m1 '^respawn-pane .*@codex_hud_client_attached' "$log_file" || true)"
if [[ -z "$launch_line" ]]; then
  fail "codex launch was respawned without waiting on the attach gate"
fi

# The wait must be bounded (fail-open cap) so the pane cannot hang forever.
if ! grep -q -- '-lt 200' <<<"$launch_line"; then
  fail "attach wait loop is missing its bounded iteration cap (-lt 200)"
fi

# The attach gate must not import upstream's session-destroying lifecycle.
if grep -q 'tmux kill-session' <<<"$launch_line"; then
  fail "Codex launch command must leave the tmux session alive after Codex exits"
fi
if [[ "$launch_line" != *"; exec "* ]]; then
  fail "Codex launch command must resume an interactive shell after Codex exits"
fi
if grep -Eq '^[[:space:]]*trap cleanup EXIT' "$ROOT_DIR/bin/codex-hud"; then
  fail "wrapper must not kill a ready session through a generic EXIT cleanup trap"
fi
if ! grep -Eq '^[[:space:]]*trap cleanup_incomplete_session EXIT' "$ROOT_DIR/bin/codex-hud"; then
  fail "wrapper must retain the startup-failure-only cleanup trap"
fi

# Ordering: gate init and hook registration must precede the gated launch.
init_ln="$(grep -n '@codex_hud_client_attached 0' "$log_file" | head -n1 | cut -d: -f1)"
hook_ln="$(grep -n '^set-hook .*client-attached' "$log_file" | head -n1 | cut -d: -f1)"
launch_ln="$(grep -n '^respawn-pane .*@codex_hud_client_attached' "$log_file" | head -n1 | cut -d: -f1)"
if (( init_ln >= launch_ln )); then
  fail "gate was initialized at/after the pane launch (init=$init_ln launch=$launch_ln)"
fi
if (( hook_ln >= launch_ln )); then
  fail "attach hook was armed at/after the pane launch (hook=$hook_ln launch=$launch_ln)"
fi

# ---------------------------------------------------------------------------
# Level 2: runtime behavior of the real wait-loop string.
# Extract the wait loop emitted by the wrapper (everything from `i=0;` up to the
# `; cd ` that begins the codex invocation) and run it against a stateful fake.
# ---------------------------------------------------------------------------

if [[ "$launch_line" != *"i=0; "* || "$launch_line" != *"; cd "* ]]; then
  fail "could not locate the wait loop within the launch command"
fi
wait_body="${launch_line#*i=0; }"   # drop everything up to and including 'i=0; '
wait_body="${wait_body%%; cd *}"     # drop the '; cd ... && codex ...' tail
wait_cmd="i=0; ${wait_body}"

# Sanity: the extracted loop must actually poll the gate and be bounded.
if [[ "$wait_cmd" != *"@codex_hud_client_attached"* || "$wait_cmd" != *"-lt 200"* || "$wait_cmd" != *"done"* ]]; then
  fail "extracted wait loop is malformed: $wait_cmd"
fi

# Stateful fake tmux: `show-option` echoes the gate state file; else no-op.
STATE_TMUX_DIR="$STATE_DIR/tmuxbin"
mkdir -p "$STATE_TMUX_DIR"
cat > "$STATE_TMUX_DIR/tmux" <<'SH'
#!/usr/bin/env bash
if [[ "$1" == "show-option" ]]; then
  state=$(<"${GATE_STATE_FILE:?}")
  echo "$state" >> "$GATE_STATE_FILE.polls"
  echo "$state"
  exit 0
fi
exit 0
SH
chmod +x "$STATE_TMUX_DIR/tmux"

GATE_STATE_FILE="$STATE_DIR/gate"

# 2a) Open only after a real closed poll. The loop must observe the open
# state exactly once and release, regardless of the runner's scheduling.
echo 0 > "$GATE_STATE_FILE"
(
  deadline=$((SECONDS + 20))
  until [[ -s "$GATE_STATE_FILE.polls" ]]; do
    (( SECONDS < deadline )) || exit 1
    sleep 0.02
  done
  echo 1 > "$GATE_STATE_FILE.next"
  mv "$GATE_STATE_FILE.next" "$GATE_STATE_FILE"
) &
flip_pid=$!
PATH="$STATE_TMUX_DIR:$PATH" GATE_STATE_FILE="$GATE_STATE_FILE" bash -c "$wait_cmd"
wait "$flip_pid" || fail "the wait loop did not poll the closed gate"
[[ "$(head -n 1 "$GATE_STATE_FILE.polls")" == 0 &&
   "$(tail -n 1 "$GATE_STATE_FILE.polls")" == 1 &&
   "$(grep -c '^1$' "$GATE_STATE_FILE.polls")" == 1 ]] || fail "the wait loop did not release upon attachment"
echo "  level2a gate-block-and-release: PASS"

# 2b) Count polling intervals with a permanently closed gate. Shell functions
# avoid spawning hundreds of interpreters on a loaded macOS runner.
cap_probe='
  polls=0
  tmux() { echo 0; }
  sleep() {
    [[ "$1" == 0.05 ]] || exit 1
    polls=$((polls + 1))
    [[ "$polls" -le 200 ]] || exit 1
  }
'
if ! "$HUD_TEST_REAL_NODE" -e '
  const { status } = require("node:child_process").spawnSync("bash", ["-c", process.argv[1]], { timeout: 15000 });
  process.exit(status ?? 1);
' "$cap_probe $wait_cmd; test \"\$polls\" -eq 200"; then
  fail "the closed attach gate must release after exactly 200 polling intervals"
fi
echo "  level2b fail-open-cap: PASS"

echo "test-wrapper-client-attach-gate: PASS"
