#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/fake-tmux/fixture.sh"

PROJECT_DIR="$TEST_ROOT/new-topic-research"
LOG_FILE="$TMUX_LOG_FILE"
WRAPPER_LOG="$TEST_ROOT/wrapper.log"
mkdir -p "$PROJECT_DIR" "$TEST_ROOT/codex-home"

hash_cwd() {
  if command -v md5sum >/dev/null 2>&1; then
    printf '%s' "$1" | md5sum | awk '{print substr($1, 1, 8)}'
  elif command -v md5 >/dev/null 2>&1; then
    printf '%s' "$1" | md5 -q 2>/dev/null | cut -c1-8
  else
    printf '%s' "$1" | shasum -a 256 | awk '{print substr($1, 1, 8)}'
  fi
}

expected_hash="$(hash_cwd "$PROJECT_DIR")"
expected_pattern="^codex-hud-new-topic-research-${expected_hash}-[0-9]{14}-[0-9]+$"

(
  cd "$PROJECT_DIR"
  CODEX_HOME="$TEST_ROOT/codex-home" \
  bash "$ROOT_DIR/bin/codex-hud" --new-session >"$WRAPPER_LOG" 2>&1
)

session_name="$(sed -n 's/^new-session .* -s \([^ ]*\).*/\1/p' "$LOG_FILE" | head -n1)"
if [[ -z "$session_name" ]]; then
  echo 'session name was not captured from fake tmux' >&2
  cat "$LOG_FILE" >&2
  exit 1
fi

if [[ ! "$session_name" =~ $expected_pattern ]]; then
  echo "session name does not match project-readable format: $session_name" >&2
  echo "expected pattern: $expected_pattern" >&2
  exit 1
fi

if [[ "$session_name" =~ ^codex-hud-[0-9a-f]{8}- ]]; then
  echo "session name still begins with opaque hash-only prefix: $session_name" >&2
  exit 1
fi

echo "test-session-name-display: PASS (session=$session_name)"
