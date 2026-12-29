#!/usr/bin/env bash
set -euo pipefail
export HUD_TEST_REAL_NODE="$(command -v node)"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
TEST_ROOT="$(mktemp -d)"
FAKE_BIN_DIR="$TEST_ROOT/bin"
TMUX_DIR="$TEST_ROOT/tmux"
RESULT_FILE="$TEST_ROOT/capability-result"
HUD_ENV_FILE="$TEST_ROOT/hud-env-result"
WRAPPER_LOG="$TEST_ROOT/wrapper.log"
CAPABILITY_VALUE="capability-fixture-do-not-log"
PASSWORD_VALUE="password-fixture-do-not-log"

cleanup() {
  "${HUD_TEST_REAL_NODE:-node}" "$ROOT_DIR/tests/helpers/stop-tmux.mjs" "$TMUX_DIR"
  rm -rf "$TEST_ROOT"
}
trap cleanup EXIT

mkdir -p "$FAKE_BIN_DIR" "$TMUX_DIR"

cat > "$FAKE_BIN_DIR/codex" <<'FAKE'
#!/usr/bin/env bash
if [[ -z "${CMUX_TEST_RESULT_FILE:-}" ]]; then
  exit 9
fi
# Codex itself must not hold raw cmux socket credentials or bootstrap vars.
for forbidden in CMUX_SOCKET_CAPABILITY CMUX_SOCKET_PASSWORD CMUX_SESSION_OUTER_ZSH CMUX_SESSION_PLAN; do
  if [[ -n "${!forbidden+x}" ]]; then
    printf 'LEAKED:%s\n' "$forbidden" > "$CMUX_TEST_RESULT_FILE"
    exit 11
  fi
done
# The tmux session environment must retain live socket credentials for on-demand routing.
session_capability="$(tmux show-environment -t "$TMUX_PANE" \
  CMUX_SOCKET_CAPABILITY 2>/dev/null || true)"
session_password="$(tmux show-environment -t "$TMUX_PANE" \
  CMUX_SOCKET_PASSWORD 2>/dev/null || true)"
printf '%s\n%s\n' "$session_capability" "$session_password" > "$CMUX_TEST_RESULT_FILE"
exit 0
FAKE

cat > "$FAKE_BIN_DIR/node" <<'FAKE'
#!/usr/bin/env bash
if [[ "${1:-}" == */dist/namespace.js ]]; then exec "$HUD_TEST_REAL_NODE" "$@"; fi
if [[ "${1:-}" == "--version" ]]; then
  echo "v20.19.0"
  exit 0
fi
if [[ -n "${HUD_TEST_ENV_FILE:-}" && "${1:-}" == */dist/index.js ]]; then
  leaked=""
  for forbidden in CMUX_SOCKET_CAPABILITY CMUX_SOCKET_PASSWORD CMUX_SESSION_OUTER_ZSH CMUX_SESSION_PLAN; do
    if [[ -n "${!forbidden+x}" ]]; then
      leaked+="${forbidden},"
    fi
  done
  printf '%s' "${leaked:-CLEAN}" > "$HUD_TEST_ENV_FILE"
fi
exit 0
FAKE

cat > "$FAKE_BIN_DIR/npm" <<'FAKE'
#!/usr/bin/env bash
exit 0
FAKE

cat > "$FAKE_BIN_DIR/tput" <<'FAKE'
#!/usr/bin/env bash
case "${1:-}" in
  lines) echo "24" ;;
  cols) echo "100" ;;
  *) echo "0" ;;
esac
FAKE

chmod +x "$FAKE_BIN_DIR/codex" "$FAKE_BIN_DIR/node" \
  "$FAKE_BIN_DIR/npm" "$FAKE_BIN_DIR/tput"

while IFS= read -r name; do
  unset "$name"
done < <(env | sed -n 's/^\(CMUX_[A-Za-z0-9_]*\)=.*/\1/p' | LC_ALL=C sort -u)

export CMUX_TEST_RESULT_FILE="$RESULT_FILE"
export HUD_TEST_ENV_FILE="$HUD_ENV_FILE"

# Start the isolated server with stale credentials + global hook opt-outs, then
# launch the HUD from a current cmux context. The new session must override
# stale server-global credentials via stdin (never argv), preserve global hook
# opt-outs, and strip raw credentials/bootstrap vars from Codex and HUD node.
export CMUX_SOCKET_CAPABILITY="stale-capability-fixture"
export CMUX_SOCKET_PASSWORD="stale-password-fixture"
env -u TMUX TMUX_TMPDIR="$TMUX_DIR" tmux -f /dev/null \
  new-session -d -s bootstrap "sleep 30"
env -u TMUX TMUX_TMPDIR="$TMUX_DIR" tmux set-environment -g CMUX_CODEX_HOOKS_DISABLED 1
env -u TMUX TMUX_TMPDIR="$TMUX_DIR" tmux set-environment -g CMUX_CLAUDE_INTEGRATION_DISABLED 1
env -u TMUX TMUX_TMPDIR="$TMUX_DIR" tmux set-environment -g CMUX_SESSION_OUTER_ZSH "stale-outer-zsh"

export CMUX_SOCKET_CAPABILITY="$CAPABILITY_VALUE"
export CMUX_SOCKET_PASSWORD="$PASSWORD_VALUE"
export CMUX_SESSION_OUTER_ZSH="/bin/zsh"
export CMUX_SESSION_PLAN="plan-fixture"

set +e
(cd "$ROOT_DIR" && env -u TMUX TMUX_TMPDIR="$TMUX_DIR" \
  PATH="$FAKE_BIN_DIR:$PATH" SHELL=/bin/sh \
  TMPDIR="$TEST_ROOT" \
  CODEX_HUD_HEIGHT=5 CODEX_HUD_HEIGHT_AUTO=0 \
  "$ROOT_DIR/bin/codex-hud" --new-session >"$WRAPPER_LOG" 2>&1)
status=$?
set -e

if [[ "$status" -eq 0 ]] || \
   ! grep -q 'open terminal failed: not a terminal' "$WRAPPER_LOG"; then
  echo "Expected the isolated non-TTY attach to fail after creating the session" >&2
  exit 1
fi
if grep -Fq "$CAPABILITY_VALUE" "$WRAPPER_LOG" || grep -Fq "$PASSWORD_VALUE" "$WRAPPER_LOG"; then
  echo "Secret credential leaked into wrapper output" >&2
  exit 1
fi

if [[ "$(env -u TMUX TMUX_TMPDIR="$TMUX_DIR" tmux list-sessions -F '#{session_name}')" != bootstrap ]]; then
  echo "A failed first attach left a pending Codex session" >&2
  exit 1
fi
source "$ROOT_DIR/tests/helpers/attached-wrapper.sh"
SHELL=/bin/sh start_attached_wrapper

session_env="$(env -u TMUX TMUX_TMPDIR="$TMUX_DIR" \
  tmux show-environment -t "$hud_session" 2>/dev/null || true)"
if ! printf '%s\n' "$session_env" | grep -Fxq "CMUX_SOCKET_CAPABILITY=$CAPABILITY_VALUE"; then
  echo "Current capability was not retained in the tmux session" >&2
  printf '%s\n' "$session_env" >&2
  exit 1
fi
if ! printf '%s\n' "$session_env" | grep -Fxq "CMUX_SOCKET_PASSWORD=$PASSWORD_VALUE"; then
  echo "Current password was not retained in the tmux session" >&2
  printf '%s\n' "$session_env" >&2
  exit 1
fi
if printf '%s\n' "$session_env" | grep -Eq '^-CMUX_(CODEX_HOOKS|CLAUDE_INTEGRATION)_DISABLED$'; then
  echo "Global hook opt-outs were erroneously erased from session env" >&2
  printf '%s\n' "$session_env" >&2
  exit 1
fi
if printf '%s\n' "$session_env" | grep -Eq '^CMUX_SESSION_(OUTER_ZSH|PLAN)='; then
  echo "CMUX_SESSION_* bootstrap var leaked into session env" >&2
  printf '%s\n' "$session_env" >&2
  exit 1
fi

start_commands="$(env -u TMUX TMUX_TMPDIR="$TMUX_DIR" \
  tmux list-panes -t "$hud_session" -F '#{pane_start_command}')"
if [[ "$start_commands" == *"$CAPABILITY_VALUE"* || "$start_commands" == *"$PASSWORD_VALUE"* ]]; then
  echo "Secret credential leaked into a pane start command" >&2
  exit 1
fi

for _ in $(seq 1 200); do
  [[ -s "$RESULT_FILE" && -s "$HUD_ENV_FILE" ]] && break
  sleep 0.05
done
if [[ ! -s "$RESULT_FILE" ]]; then
  echo "Expected the Codex pane to run and report tmux session credentials" >&2
  exit 1
fi
expected_result="CMUX_SOCKET_CAPABILITY=${CAPABILITY_VALUE}
CMUX_SOCKET_PASSWORD=${PASSWORD_VALUE}"
if [[ "$(cat "$RESULT_FILE")" != "$expected_result" ]]; then
  echo "Unexpected Codex credential isolation result: $(cat "$RESULT_FILE")" >&2
  exit 1
fi
if [[ "$(cat "$HUD_ENV_FILE")" != "CLEAN" ]]; then
  echo "HUD node process leaked forbidden env vars: $(cat "$HUD_ENV_FILE")" >&2
  exit 1
fi

# Verify global hook opt-outs are actually inherited by the session's format/env.
inherited_optouts="$(env -u TMUX TMUX_TMPDIR="$TMUX_DIR" \
  tmux display-message -p -t "$hud_session" '#{CMUX_CODEX_HOOKS_DISABLED}|#{CMUX_CLAUDE_INTEGRATION_DISABLED}')"
if [[ "$inherited_optouts" != "1|1" ]]; then
  echo "Expected global hook opt-outs to remain active in session, got: $inherited_optouts" >&2
  exit 1
fi

trap - EXIT
cleanup
echo "test-wrapper-cmux-capability-delivery: PASS"
