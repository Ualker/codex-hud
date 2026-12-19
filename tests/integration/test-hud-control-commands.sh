#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
TEST_ROOT="$(mktemp -d)"
TMUX_DIR="$TEST_ROOT/tmux"
COUNTER_FILE="$TEST_ROOT/starts"
SIGNAL_FILE="$TEST_ROOT/toggled"
HELPER_FILE="$TEST_ROOT/dist/index.js"

cleanup() {
  env -u TMUX TMUX_TMPDIR="$TMUX_DIR" tmux kill-server >/dev/null 2>&1 || true
  rm -rf "$TEST_ROOT"
}
trap cleanup EXIT

mkdir -p "$TMUX_DIR" "$(dirname "$HELPER_FILE")" "$TEST_ROOT/control project" "$TEST_ROOT/bin"
PROJECT_DIR="$(cd "$TEST_ROOT/control project" && pwd -P)"
# The standalone fixture uses ESM like the real HUD, including on Node 22.5
# before automatic syntax detection became the default.
printf '%s\n' '{"type":"module"}' > "$TEST_ROOT/package.json"

cat > "$HELPER_FILE" <<'EOF'
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
await import(pathToFileURL(process.env.HUD_TEST_DIAGNOSTICS).href);

const counterFile = process.env.HUD_TEST_COUNTER;
const signalFile = process.env.HUD_TEST_SIGNAL;
if (!counterFile || !signalFile) {
  process.exit(2);
}

let count = 0;
try {
  count = Number(fs.readFileSync(counterFile, 'utf8')) || 0;
} catch {
  // First start.
}
fs.writeFileSync(counterFile, String(count + 1));

process.on('SIGUSR1', () => {
  fs.appendFileSync(signalFile, 'toggle\n');
});
process.on('SIGUSR2', () => {
  fs.appendFileSync(signalFile, 'details\n');
});

setInterval(() => {}, 1000);
EOF

hash_cwd() {
  local cwd="$1"
  if command -v md5sum >/dev/null 2>&1; then
    printf "%s" "$cwd" | md5sum | awk '{print substr($1, 1, 8)}'
  elif command -v md5 >/dev/null 2>&1; then
    printf "%s" "$cwd" | md5 -q 2>/dev/null | cut -c1-8
  else
    printf "%s" "$cwd" | shasum -a 256 | awk '{print substr($1, 1, 8)}'
  fi
}

wait_for_count() {
  local expected="$1"
  for _ in $(seq 1 200); do
    if [[ -f "$COUNTER_FILE" ]] && [[ "$(cat "$COUNTER_FILE")" -ge "$expected" ]]; then
      return 0
    fi
    sleep 0.05
  done
  echo "Expected HUD fixture start count >= $expected" >&2
  return 1
}

session_hash="$(hash_cwd "$PROJECT_DIR")"
session_name="codex-hud-control-project-${session_hash}-20990101000000-test"
cat > "$TEST_ROOT/bin/node" <<'EOF'
#!/bin/sh
if [ "$1" = "$HUD_TEST_RENDERER" ]; then exec "$HUD_TEST_NODE" "$HUD_TEST_HELPER"; fi
exec "$HUD_TEST_NODE" "$@"
EOF
chmod +x "$TEST_ROOT/bin/node"
export HUD_TEST_NODE="$(command -v node)" HUD_TEST_RENDERER="$ROOT_DIR/dist/index.js"
export PATH="$TEST_ROOT/bin:$PATH"
# Keep the actual renderer supervisor as parent. The old-style pane command
# is recognizable even though it lacks the stored cwd and start-time options.
main_pane="$(env -u TMUX TMUX_TMPDIR="$TMUX_DIR" \
  HUD_TEST_HELPER="$HELPER_FILE" HUD_TEST_DIAGNOSTICS="$ROOT_DIR/tests/helpers/fixture-diagnostics.mjs" \
  HUD_TEST_COUNTER="$COUNTER_FILE" HUD_TEST_SIGNAL="$SIGNAL_FILE" \
  CODEX_HUD_TMUX_SESSION="$session_name" HUD_TEST_THREAD_ID=original tmux -f /dev/null \
  new-session -d -s "$session_name" -P -F '#{pane_id}' 'exec sleep 120')"
fixture_command="cd / && exec env CODEX_HUD_MAIN_PANE=$main_pane PATH=$(printf '%q' "$TEST_ROOT/bin:$PATH") bash $(printf '%q' "$ROOT_DIR/bin/codex-hud-renderer")"
hud_pane="$(env -u TMUX TMUX_TMPDIR="$TMUX_DIR" tmux split-window -d -t "$session_name" -P -F '#{pane_id}' "$fixture_command")"
env -u TMUX TMUX_TMPDIR="$TMUX_DIR" \
  tmux set-option -t "$session_name" -q @codex_hud_pane "$hud_pane"

env -u TMUX TMUX_TMPDIR="$TMUX_DIR" tmux set-option -t "$session_name" @codex_hud_main_pane "$main_pane"
main_pid="$(env -u TMUX TMUX_TMPDIR="$TMUX_DIR" tmux display-message -p -t "$main_pane" '#{pane_pid}')"

wait_for_count 1

# A newer sibling must not steal controls from the current pane. Every
# control also rejects ambiguous external selection before sending anything.
other_session="codex-hud-control-project-${session_hash}-20990102000000-other"
env -u TMUX TMUX_TMPDIR="$TMUX_DIR" tmux new-session -d -s "$other_session" 'sleep 120'
for control in --kill --reload --toggle-mode --cycle-details; do
  if (cd "$PROJECT_DIR" && env -u TMUX -u TMUX_PANE TMUX_TMPDIR="$TMUX_DIR" \
      "$ROOT_DIR/bin/codex-hud" "$control" >"$TEST_ROOT/ambiguous.log" 2>&1); then
    echo "Expected $control to reject ambiguous selection" >&2
    exit 1
  fi
  grep -q -- '--target' "$TEST_ROOT/ambiguous.log"
done
fixture_socket="$(env -u TMUX TMUX_TMPDIR="$TMUX_DIR" tmux display-message -p -t "$hud_pane" '#{socket_path}')"

binding="$(env -u TMUX TMUX_TMPDIR="$TMUX_DIR" tmux show-option -qv -t "$session_name" @codex_hud_bound)"
birth_binding() {
  node --input-type=module -e '
    import { pathToFileURL } from "node:url";
    const { readProcStartTimes, readProcessTable, processTableStarts } = await import(pathToFileURL(process.argv[1]));
    const binding = JSON.parse(Buffer.from(process.argv[2], "base64"));
    const pid = String(binding.ownerPid);
    let starts = readProcStartTimes([pid]);
    if (!starts) { await readProcessTable(); starts = (await processTableStarts()).births; }
    binding.ownerStartedAt = starts.get(pid) + Number(process.argv[3]);
    if (!Number.isFinite(binding.ownerStartedAt)) throw new Error("missing fixture birth");
    process.stdout.write(Buffer.from(JSON.stringify(binding)).toString("base64"));
  ' "$ROOT_DIR/dist/collectors/process-probes.js" "$binding" "$1"
}
env -u TMUX TMUX_TMPDIR="$TMUX_DIR" tmux set-option -t "$session_name" @codex_hud_bound "$(birth_binding -1000)"
if env -u TMUX TMUX_TMPDIR="$TMUX_DIR" "$ROOT_DIR/bin/codex-hud" --cycle-details --target "$session_name" \
    >"$TEST_ROOT/recycled.log" 2>&1; then
  echo "A recycled PID must not receive a signal" >&2
  exit 1
fi
grep -q 'start time changed' "$TEST_ROOT/recycled.log"
[[ ! -e "$SIGNAL_FILE" ]]
env -u TMUX TMUX_TMPDIR="$TMUX_DIR" tmux set-option -t "$session_name" @codex_hud_bound "$(birth_binding 0)"

(cd "$PROJECT_DIR" && env TMUX="$fixture_socket,0,0" TMUX_PANE="$hud_pane" TMUX_TMPDIR="$TMUX_DIR" \
  "$ROOT_DIR/bin/codex-hud" --toggle-mode >/dev/null)
for _ in $(seq 1 200); do
  [[ -s "$SIGNAL_FILE" ]] && break
  sleep 0.05
done
if [[ ! -s "$SIGNAL_FILE" ]]; then
  echo "Expected --toggle-mode to signal the exact HUD pane process" >&2
  exit 1
fi

# --cycle-details is the `t` key without focusing the pane: USR2 to the same
# process.
(cd "$PROJECT_DIR" && env -u TMUX TMUX_TMPDIR="$TMUX_DIR" \
  "$ROOT_DIR/bin/codex-hud" --cycle-details --target "$session_name" >/dev/null)
for _ in $(seq 1 200); do
  grep -q '^details$' "$SIGNAL_FILE" 2>/dev/null && break
  sleep 0.05
done
if ! grep -q '^details$' "$SIGNAL_FILE"; then
  echo "Expected --cycle-details to signal the HUD pane process with USR2" >&2
  exit 1
fi

(cd "$PROJECT_DIR" && env -u TMUX TMUX_TMPDIR="$TMUX_DIR" \
  "$ROOT_DIR/bin/codex-hud" --reload --target "$hud_pane" >/dev/null)
wait_for_count 2

adaptive_height="$(env -u TMUX TMUX_TMPDIR="$TMUX_DIR" \
  tmux show-option -t "$session_name" -qv @codex_hud_height_adaptive)"
adaptive_width="$(env -u TMUX TMUX_TMPDIR="$TMUX_DIR" \
  tmux show-option -t "$session_name" -qv @codex_hud_auto)"
resolved_height="$(env -u TMUX TMUX_TMPDIR="$TMUX_DIR" \
  tmux show-option -t "$session_name" -qv @codex_hud_height)"
if [[ "$adaptive_height" != "1" || "$adaptive_width" != "1" ]]; then
  echo "Expected --reload to migrate legacy sessions to adaptive HUD sizing" >&2
  exit 1
fi
if ! [[ "$resolved_height" =~ ^[0-9]+$ ]] || \
  [[ "$resolved_height" -lt 5 || "$resolved_height" -gt 12 ]]; then
  echo "Expected --reload to resolve a bounded HUD height, got: $resolved_height" >&2
  exit 1
fi

if ! env -u TMUX TMUX_TMPDIR="$TMUX_DIR" \
  tmux has-session -t "$session_name" 2>/dev/null; then
  echo "HUD control commands must not terminate the tmux session" >&2
  exit 1
fi

env -u TMUX TMUX_TMPDIR="$TMUX_DIR" tmux has-session -t "$other_session"
# A dead HUD remains recoverable through its original entrypoint.
env -u TMUX TMUX_TMPDIR="$TMUX_DIR" tmux set-window-option -t "$session_name" remain-on-exit on
env -u TMUX TMUX_TMPDIR="$TMUX_DIR" tmux send-keys -t "$hud_pane" C-c
for _ in $(seq 1 200); do
  [[ "$(env -u TMUX TMUX_TMPDIR="$TMUX_DIR" tmux display-message -pt "$hud_pane" '#{pane_dead}')" == 1 ]] && break
  sleep 0.05
done
[[ "$(env -u TMUX TMUX_TMPDIR="$TMUX_DIR" tmux display-message -pt "$hud_pane" '#{pane_dead}')" == 1 ]]
(cd "$PROJECT_DIR" && env -u TMUX TMUX_TMPDIR="$TMUX_DIR" \
  "$ROOT_DIR/bin/codex-hud" --reload --target "$session_name" >/dev/null)
wait_for_count 3

# A new healthy Node process that selected the wrong thread is not ready.
env -u TMUX TMUX_TMPDIR="$TMUX_DIR" tmux set-environment -t "$session_name" HUD_TEST_THREAD_ID different
if (cd "$PROJECT_DIR" && env -u TMUX TMUX_TMPDIR="$TMUX_DIR" \
  "$ROOT_DIR/bin/codex-hud" --reload --target "$session_name" >"$TEST_ROOT/wrong-thread.log" 2>&1); then
  echo "A HUD that switched threads must not report reload success" >&2
  exit 1
fi
wait_for_count 4
grep -q 'different thread' "$TEST_ROOT/wrong-thread.log"
if grep -q 'Reloaded HUD pane' "$TEST_ROOT/wrong-thread.log"; then
  echo "Wrong-thread reload printed success" >&2
  exit 1
fi

# An accepted respawn whose command immediately exits must fail readiness.
printf '%s\n' 'process.exit(17);' > "$HELPER_FILE"
if (cd "$PROJECT_DIR" && env -u TMUX TMUX_TMPDIR="$TMUX_DIR" \
  "$ROOT_DIR/bin/codex-hud" --reload --target "$session_name" >"$TEST_ROOT/failed-start.log" 2>&1); then
  echo "A HUD that exits on startup must not report reload success" >&2
  exit 1
fi
if grep -q 'Reloaded HUD pane' "$TEST_ROOT/failed-start.log"; then
  cat "$TEST_ROOT/failed-start.log" >&2
  exit 1
fi
[[ "$(env -u TMUX TMUX_TMPDIR="$TMUX_DIR" tmux display-message -p -t "$main_pane" '#{pane_pid}')" == "$main_pid" ]]
kill -0 "$main_pid"
env -u TMUX TMUX_TMPDIR="$TMUX_DIR" tmux has-session -t "$other_session"
echo "test-hud-control-commands: PASS"
