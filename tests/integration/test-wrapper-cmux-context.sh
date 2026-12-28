#!/usr/bin/env bash
set -euo pipefail
export HUD_TEST_REAL_NODE="$(command -v node)"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
FAKE_TMUX_DIR="$SCRIPT_DIR/fake-tmux"
TEST_TMP_DIR="$(mktemp -d)"
FAKE_BIN_DIR="$TEST_TMP_DIR/bin"
TMUX_LOG_FILE="$TEST_TMP_DIR/tmux.log"

cleanup() {
  rm -rf "$TEST_TMP_DIR"
}
trap cleanup EXIT

mkdir -p "$FAKE_BIN_DIR"

cat > "$FAKE_BIN_DIR/codex" <<'FAKE'
#!/usr/bin/env bash
exit 0
FAKE

cat > "$FAKE_BIN_DIR/cmux-codex-shim" <<'FAKE'
#!/usr/bin/env bash
exit 0
FAKE

cat > "$FAKE_BIN_DIR/cmux-codex-wrapper" <<'FAKE'
#!/usr/bin/env bash
exit 0
FAKE

cat > "$FAKE_BIN_DIR/cmux" <<'FAKE'
#!/usr/bin/env bash
exit 0
FAKE

cat > "$FAKE_BIN_DIR/node" <<'FAKE'
#!/usr/bin/env bash
if [[ "${1:-}" == */dist/namespace.js ]]; then exec "$HUD_TEST_REAL_NODE" "$@"; fi
if [[ "${1:-}" == "--version" ]]; then
  echo "v20.19.0"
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
  cols) echo "80" ;;
  *) echo "0" ;;
esac
FAKE

chmod +x \
  "$FAKE_BIN_DIR/codex" \
  "$FAKE_BIN_DIR/cmux-codex-shim" \
  "$FAKE_BIN_DIR/cmux-codex-wrapper" \
  "$FAKE_BIN_DIR/cmux" \
  "$FAKE_BIN_DIR/node" \
  "$FAKE_BIN_DIR/npm" \
  "$FAKE_BIN_DIR/tput"

# Keep the fixture independent from any real cmux/tmux session running the tests.
unset TMUX TMUX_PANE
while IFS= read -r name; do
  unset "$name"
done < <(env | sed -n 's/^\(CMUX_[A-Za-z0-9_]*\)=.*/\1/p' | LC_ALL=C sort -u)

export PATH="$FAKE_BIN_DIR:$FAKE_TMUX_DIR:$PATH"
export TMUX_LOG_FILE
export TMUX_MAIN_PANE_ID="%1"
export TMUX_PANE_ID="%2"
export TMUX_PANES=$'%1\n%2'
export TMUX_SPLIT_PANE_ID="%2"
export TMUX_PANE_WIDTH="120"
export TMUX_PANE_HEIGHT="5"
export TMUX_SUPPORTS_NEW_SESSION_ENV="1"
export CODEX_HUD_HEIGHT="5"
export CODEX_HUD_HEIGHT_AUTO="0"

export CMUX_WORKSPACE_ID="workspace-current"
export CMUX_SURFACE_ID="surface-current"
export CMUX_SOCKET_PATH="$TEST_TMP_DIR/cmux.sock"
export CMUX_SOCKET_CAPABILITY="capability-current"
export CMUX_SOCKET_PASSWORD="password-current"
export CMUX_LAUNCH_CREDENTIAL="launch-jwt-current"
export CMUX_TUI_SHELL_STATE="shell-state-current"
export CMUX_SESSION_OUTER_ZSH="/bin/zsh"
export CMUX_SESSION_PLAN="plan-current"
export CMUX_CODEX_WRAPPER_SHIM="$FAKE_BIN_DIR/cmux-codex-shim"
export CMUX_CODEX_PID="stale-codex-pid"
export CMUX_CODEX_HOOK_CMUX_BIN="/tmp/stale-cmux"
export CMUX_AGENT_LAUNCH_KIND="stale-launch-kind"
export CMUX_CODEX_HOOK_ROUTER="$TEST_TMP_DIR/missing-live-router"

"$ROOT_DIR/bin/codex-hud" --new-session >"$TEST_TMP_DIR/wrapper.log" 2>&1

new_session_line=$(grep '^new-session ' "$TMUX_LOG_FILE")
launch_line=$(grep '^attach-session .*; respawn-pane -k -t %1 bash -c ' "$TMUX_LOG_FILE")
split_line=$(grep '^split-window ' "$TMUX_LOG_FILE")

for expected in \
  "CMUX_WORKSPACE_ID=workspace-current" \
  "CMUX_SURFACE_ID=surface-current" \
  "CMUX_SOCKET_PATH=$TEST_TMP_DIR/cmux.sock" \
  "CMUX_CODEX_WRAPPER_SHIM=$FAKE_BIN_DIR/cmux-codex-shim"; do
  if [[ "$new_session_line" != *"-e $expected"* ]]; then
    echo "expected new tmux session to include: $expected" >&2
    cat "$TMUX_LOG_FILE" >&2
    exit 1
  fi
done

for excluded in \
  CMUX_CODEX_PID \
  CMUX_CODEX_HOOK_CMUX_BIN \
  CMUX_AGENT_LAUNCH_KIND \
  CMUX_SESSION_OUTER_ZSH \
  CMUX_SESSION_PLAN \
  CMUX_LAUNCH_CREDENTIAL \
  CMUX_TUI_SHELL_STATE \
  CMUX_SOCKET_CAPABILITY \
  CMUX_SOCKET_PASSWORD; do
  if [[ "$new_session_line" == *"$excluded="* ]]; then
    echo "expected new tmux session argv to exclude variable: $excluded" >&2
    cat "$TMUX_LOG_FILE" >&2
    exit 1
  fi
done

if ! grep -Fq 'source-file -' "$TMUX_LOG_FILE" || \
   ! grep -Fq 'source-file-stdin: set-environment -t ' "$TMUX_LOG_FILE" || \
   ! grep -Fq 'CMUX_SOCKET_CAPABILITY "capability-current"' "$TMUX_LOG_FILE" || \
   ! grep -Fq 'CMUX_SOCKET_PASSWORD "password-current"' "$TMUX_LOG_FILE"; then
  echo "expected socket credentials to be delivered via tmux source-file - stdin" >&2
  cat "$TMUX_LOG_FILE" >&2
  exit 1
fi

if grep '^source-file-stdin:' "$TMUX_LOG_FILE" | grep -Eq 'CMUX_SESSION_(OUTER_ZSH|PLAN)'; then
  echo "expected CMUX_SESSION_* bootstrap vars never to enter tmux session env" >&2
  cat "$TMUX_LOG_FILE" >&2
  exit 1
fi

for unset_var in CMUX_SOCKET_CAPABILITY CMUX_SOCKET_PASSWORD CMUX_LAUNCH_CREDENTIAL CMUX_TUI_SHELL_STATE CMUX_SESSION_OUTER_ZSH CMUX_SESSION_PLAN; do
  if [[ "$launch_line" != *"-u $unset_var"* ]]; then
    echo "expected Codex launch command to unset $unset_var" >&2
    cat "$TMUX_LOG_FILE" >&2
    exit 1
  fi
  if [[ "$split_line" != *"-u $unset_var"* ]]; then
    echo "expected HUD pane command to unset $unset_var" >&2
    cat "$TMUX_LOG_FILE" >&2
    exit 1
  fi
done

if grep -q '^send-keys ' "$TMUX_LOG_FILE"; then
  echo "expected Codex launch not to be injected with send-keys" >&2
  cat "$TMUX_LOG_FILE" >&2
  exit 1
fi

if [[ "$launch_line" != *"$FAKE_BIN_DIR/cmux-codex-shim"* ]]; then
  echo "expected Codex launch to use CMUX_CODEX_WRAPPER_SHIM" >&2
  cat "$TMUX_LOG_FILE" >&2
  exit 1
fi

if [[ "$launch_line" == *"capability-current"* || "$launch_line" == *"password-current"* ]]; then
  echo "expected socket credentials to stay out of the pane command" >&2
  cat "$TMUX_LOG_FILE" >&2
  exit 1
fi

# tmux before 3.2 has no new-session -e. Verify the scoped fallback updates
# only the new session, respawns its untouched shell, then launches Codex.
: > "$TMUX_LOG_FILE"
export TMUX_SUPPORTS_NEW_SESSION_ENV="0"
"$ROOT_DIR/bin/codex-hud" --new-session >"$TEST_TMP_DIR/wrapper-legacy-tmux.log" 2>&1

new_session_line=$(grep '^new-session ' "$TMUX_LOG_FILE")
launch_line=$(grep '^attach-session .*; respawn-pane -k -t %1 bash -c ' "$TMUX_LOG_FILE")

if [[ "$new_session_line" == *"-e CMUX_"* ]]; then
  echo "expected legacy tmux fallback not to use new-session -e" >&2
  cat "$TMUX_LOG_FILE" >&2
  exit 1
fi

for expected in \
  "CMUX_WORKSPACE_ID workspace-current" \
  "CMUX_SURFACE_ID surface-current" \
  "CMUX_SOCKET_PATH $TEST_TMP_DIR/cmux.sock" \
  "CMUX_CODEX_WRAPPER_SHIM $FAKE_BIN_DIR/cmux-codex-shim"; do
  if ! grep -Fq "set-environment -t " "$TMUX_LOG_FILE" || \
     ! grep -Fq "$expected" "$TMUX_LOG_FILE"; then
    echo "expected legacy tmux fallback to set: $expected" >&2
    cat "$TMUX_LOG_FILE" >&2
    exit 1
  fi
done

for excluded in \
  CMUX_CODEX_PID \
  CMUX_CODEX_HOOK_CMUX_BIN \
  CMUX_AGENT_LAUNCH_KIND \
  CMUX_SESSION_OUTER_ZSH \
  CMUX_SESSION_PLAN \
  CMUX_LAUNCH_CREDENTIAL \
  CMUX_TUI_SHELL_STATE \
  CMUX_SOCKET_CAPABILITY \
  CMUX_SOCKET_PASSWORD; do
  if grep '^set-environment -t ' "$TMUX_LOG_FILE" | grep -Fq "$excluded"; then
    echo "expected legacy tmux set-environment argv to exclude variable: $excluded" >&2
    cat "$TMUX_LOG_FILE" >&2
    exit 1
  fi
done

if ! grep -Fq 'source-file-stdin: set-environment -t ' "$TMUX_LOG_FILE" || \
   ! grep -Fq 'CMUX_SOCKET_CAPABILITY "capability-current"' "$TMUX_LOG_FILE" || \
   ! grep -Fq 'CMUX_SOCKET_PASSWORD "password-current"' "$TMUX_LOG_FILE"; then
  echo "expected legacy tmux fallback to deliver secrets via source-file - stdin" >&2
  cat "$TMUX_LOG_FILE" >&2
  exit 1
fi

set_env_line_number=$(grep -n '^set-environment ' "$TMUX_LOG_FILE" | tail -n1 | cut -d: -f1)
respawn_line_number=$(grep -n '^respawn-pane -k -t %1$' "$TMUX_LOG_FILE" | cut -d: -f1)
launch_line_number=$(grep -n '^attach-session .*; respawn-pane -k -t %1 bash -c ' "$TMUX_LOG_FILE" | cut -d: -f1)
if (( set_env_line_number >= respawn_line_number || respawn_line_number >= launch_line_number )); then
  echo "expected legacy tmux environment, respawn, and Codex launch in that order" >&2
  cat "$TMUX_LOG_FILE" >&2
  exit 1
fi

if grep -q '^send-keys ' "$TMUX_LOG_FILE"; then
  echo "expected legacy Codex launch not to be injected with send-keys" >&2
  cat "$TMUX_LOG_FILE" >&2
  exit 1
fi

if [[ "$launch_line" != *"$FAKE_BIN_DIR/cmux-codex-shim"* || \
      "$launch_line" == *"capability-current"* ]]; then
  echo "expected legacy tmux launch to use the cmux shim without exposing capability" >&2
  cat "$TMUX_LOG_FILE" >&2
  exit 1
fi

# The HUD must force cmux wrapper injection through the user-owned router even
# when the launching shell still exposes the app-style bundled CLI path.
: > "$TMUX_LOG_FILE"
export TMUX_SUPPORTS_NEW_SESSION_ENV="1"
fake_live_router="$TEST_TMP_DIR/user-hooks/cmux-live-tmux-context.sh"
mkdir -p "${fake_live_router%/*}"
printf '%s\n' '#!/usr/bin/env bash' 'exit 0' >"$fake_live_router"
chmod 755 "$fake_live_router"
export CMUX_CODEX_HOOK_ROUTER="$fake_live_router"
export CMUX_BUNDLED_CLI_PATH="$FAKE_BIN_DIR/cmux"
export CMUX_CODEX_WRAPPER_SHIM="$FAKE_BIN_DIR/cmux-codex-shim"
unset CMUX_LIVE_TMUX_CONTEXT_REAL_CLI
"$ROOT_DIR/bin/codex-hud" --new-session >"$TEST_TMP_DIR/wrapper-inject-router.log" 2>&1

new_session_line=$(grep '^new-session ' "$TMUX_LOG_FILE")
launch_line=$(grep '^attach-session .*; respawn-pane -k -t %1 bash -c ' "$TMUX_LOG_FILE")
for expected in \
  "CMUX_BUNDLED_CLI_PATH=$fake_live_router" \
  "CMUX_LIVE_TMUX_CONTEXT_REAL_CLI=$FAKE_BIN_DIR/cmux" \
  "CMUX_CODEX_HOOK_ROUTER=$fake_live_router"; do
  if [[ "$new_session_line" != *"-e $expected"* ]]; then
    echo "expected durable Codex inject routing environment: $expected" >&2
    cat "$TMUX_LOG_FILE" >&2
    exit 1
  fi
done
if [[ "$launch_line" != *"$FAKE_BIN_DIR/cmux-codex-shim"* || \
      "$launch_line" == *"capability-current"* ]]; then
  echo "expected durable inject routing to preserve the cmux shim without exposing capability" >&2
  cat "$TMUX_LOG_FILE" >&2
  exit 1
fi

# A long-lived cmux surface can retain a per-surface shim path after its
# temporary file is cleaned. The wrapper must recover through the stable
# cmux-codex-wrapper instead of silently launching Codex without hooks.
: > "$TMUX_LOG_FILE"
export TMUX_SUPPORTS_NEW_SESSION_ENV="1"
export CMUX_CODEX_WRAPPER_SHIM="$TEST_TMP_DIR/missing-cmux-codex-shim"
export CMUX_BUNDLED_CLI_PATH="$FAKE_BIN_DIR/cmux"
"$ROOT_DIR/bin/codex-hud" --new-session >"$TEST_TMP_DIR/wrapper-stale-shim.log" 2>&1

launch_line=$(grep '^attach-session .*; respawn-pane -k -t %1 bash -c ' "$TMUX_LOG_FILE")
if [[ "$launch_line" != *"$FAKE_BIN_DIR/cmux-codex-wrapper"* ]]; then
  echo "expected a stale cmux shim to fall back to the stable cmux-codex-wrapper" >&2
  cat "$TMUX_LOG_FILE" >&2
  cat "$TEST_TMP_DIR/wrapper-stale-shim.log" >&2
  exit 1
fi

if [[ "$launch_line" == *"$CMUX_CODEX_WRAPPER_SHIM"* || \
      "$launch_line" == *"capability-current"* ]]; then
  echo "expected stale-shim recovery not to launch the missing shim or expose capability" >&2
  cat "$TMUX_LOG_FILE" >&2
  exit 1
fi

if ! grep -Fq \
  "cmux Codex shim is unavailable at $CMUX_CODEX_WRAPPER_SHIM; using stable wrapper: $FAKE_BIN_DIR/cmux-codex-wrapper" \
  "$TEST_TMP_DIR/wrapper-stale-shim.log"; then
  echo "expected stale-shim recovery to report the selected stable wrapper" >&2
  cat "$TEST_TMP_DIR/wrapper-stale-shim.log" >&2
  exit 1
fi

# When CMUX_CODEX_HOOKS_DISABLED=1, resolve_codex_cli must skip both
# CMUX_CODEX_WRAPPER_SHIM and cmux-codex-wrapper and launch the raw codex CLI.
: > "$TMUX_LOG_FILE"
export CMUX_CODEX_HOOKS_DISABLED="1"
export CMUX_CODEX_WRAPPER_SHIM="$FAKE_BIN_DIR/cmux-codex-shim"
"$ROOT_DIR/bin/codex-hud" --new-session >"$TEST_TMP_DIR/wrapper-hooks-disabled.log" 2>&1
launch_line=$(grep '^attach-session .*; respawn-pane -k -t %1 bash -c ' "$TMUX_LOG_FILE")
if [[ "$launch_line" != *"$FAKE_BIN_DIR/codex"* || \
      "$launch_line" == *"cmux-codex-shim"* || \
      "$launch_line" == *"cmux-codex-wrapper"* ]]; then
  echo "expected CMUX_CODEX_HOOKS_DISABLED=1 to bypass cmux Codex shims/wrappers" >&2
  cat "$TMUX_LOG_FILE" >&2
  exit 1
fi
unset CMUX_CODEX_HOOKS_DISABLED

# Inside a non-codex-hud tmux session, fall back to running Codex in place with
# a stderr notice instead of failing on a nested tmux attach-session.
: > "$TMUX_LOG_FILE"
cat > "$FAKE_BIN_DIR/codex" <<'FAKE'
#!/usr/bin/env bash
printf 'INPLACE_CODEX args=[%s] cap=[%s] pass=[%s]\n' "$*" "${CMUX_SOCKET_CAPABILITY:-}" "${CMUX_SOCKET_PASSWORD:-}"
exit 0
FAKE
chmod +x "$FAKE_BIN_DIR/codex"
nested_out="$TEST_TMP_DIR/nested.out"
nested_err="$TEST_TMP_DIR/nested.err"
CMUX_CODEX_HOOKS_DISABLED=1 TMUX="/tmp/fake-tmux,123,0" TMUX_SESSION_NAME="dev-main" \
  "$ROOT_DIR/bin/codex-hud" "hello prompt" >"$nested_out" 2>"$nested_err"
if ! grep -Fq "INPLACE_CODEX args=[hello prompt] cap=[] pass=[]" "$nested_out"; then
  echo "expected nested non-codex-hud tmux to run Codex in place without socket credentials" >&2
  cat "$nested_out" >&2
  cat "$nested_err" >&2
  exit 1
fi
if ! grep -Fq "Already inside tmux session 'dev-main'; running Codex in place without HUD" "$nested_err"; then
  echo "expected clear stderr notice when falling back inside non-codex-hud tmux session" >&2
  cat "$nested_err" >&2
  exit 1
fi
if grep -Eq '^(new-session|attach-session) ' "$TMUX_LOG_FILE"; then
  echo "expected nested non-codex-hud tmux fallback not to create or attach a tmux session" >&2
  cat "$TMUX_LOG_FILE" >&2
  exit 1
fi

# Non-interactive passthrough commands inside a non-codex-hud tmux session must
# stay clean on stderr (no HUD fallback warning).
: > "$TMUX_LOG_FILE"
CMUX_CODEX_HOOKS_DISABLED=1 TMUX="/tmp/fake-tmux,123,0" TMUX_SESSION_NAME="dev-main" \
  "$ROOT_DIR/bin/codex-hud" --version >"$nested_out" 2>"$nested_err"
if [[ -s "$nested_err" ]]; then
  echo "expected passthrough command inside tmux not to emit nested-tmux warning" >&2
  cat "$nested_err" >&2
  exit 1
fi

# Verify global env masking (-r) never erases CMUX_*_HOOKS_DISABLED,
# CMUX_CLAUDE_INTEGRATION_DISABLED, or CMUX_SOCKET_CAPABILITY/PASSWORD when
# unset in the caller, while still masking stale surface identity and
# CMUX_SESSION_* bootstrap vars.
: > "$TMUX_LOG_FILE"
env -u TMUX -u CMUX_SURFACE_ID -u CMUX_WORKSPACE_ID -u CMUX_SOCKET_CAPABILITY -u CMUX_SOCKET_PASSWORD \
  -u CMUX_CODEX_HOOKS_DISABLED -u CMUX_CLAUDE_INTEGRATION_DISABLED -u CMUX_SESSION_OUTER_ZSH -u CMUX_SESSION_PLAN \
  TMUX_GLOBAL_ENV=$'CMUX_SURFACE_ID=stale-sf\nCMUX_SESSION_OUTER_ZSH=/bin/zsh\nCMUX_CODEX_HOOKS_DISABLED=1\nCMUX_CLAUDE_HOOKS_DISABLED=1\nCMUX_CLAUDE_INTEGRATION_DISABLED=1\nCMUX_SOCKET_CAPABILITY=global-cap\nCMUX_SOCKET_PASSWORD=global-pass' \
  "$ROOT_DIR/bin/codex-hud" --new-session >"$TEST_TMP_DIR/wrapper-global-mask.log" 2>&1
for must_mask in CMUX_SURFACE_ID CMUX_SESSION_OUTER_ZSH; do
  if ! grep -Eq "^set-environment -r -t [^ ]+ ${must_mask}$" "$TMUX_LOG_FILE"; then
    echo "expected stale global variable to be masked with -r: $must_mask" >&2
    cat "$TMUX_LOG_FILE" >&2
    exit 1
  fi
done
for must_preserve in CMUX_CODEX_HOOKS_DISABLED CMUX_CLAUDE_HOOKS_DISABLED CMUX_CLAUDE_INTEGRATION_DISABLED CMUX_SOCKET_CAPABILITY CMUX_SOCKET_PASSWORD; do
  if grep -Eq "^set-environment -r -t [^ ]+ ${must_preserve}$" "$TMUX_LOG_FILE"; then
    echo "expected global variable NOT to be erased with -r: $must_preserve" >&2
    cat "$TMUX_LOG_FILE" >&2
    exit 1
  fi
done

echo "test-wrapper-cmux-context: PASS"
