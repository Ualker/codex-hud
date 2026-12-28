# Keep fake tmux and Codex first on PATH. Use the real namespace and observer
# control programs so the fixture exercises the same launch contract as tmux.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
TEST_ROOT="$(mktemp -d)"
trap 'rm -rf "$TEST_ROOT"' EXIT
FAKE_BIN_DIR="$TEST_ROOT/bin"
mkdir -p "$FAKE_BIN_DIR" "$TEST_ROOT/home" "$TEST_ROOT/socket"
while IFS= read -r name; do
  case "$name" in CMUX_*|CODEX_HUD_*|TMUX|TMUX_PANE) unset "$name" ;; esac
done < <(compgen -e)
unset CODEX_HOME CODEX_SESSIONS_PATH
export PATH="$FAKE_BIN_DIR:$SCRIPT_DIR/fake-tmux:$PATH" HOME="$TEST_ROOT/home"
export TMUX_TMPDIR="$TEST_ROOT/socket"
export TMUX_LOG_FILE="$TEST_ROOT/tmux.log" TMUX_MAIN_PANE_ID="%1" TMUX_REJECT_TARGET_0=1

printf '%s\n' '#!/bin/sh' 'exit 0' > "$FAKE_BIN_DIR/codex"
cat > "$FAKE_BIN_DIR/tput" <<'FAKE'
#!/usr/bin/env bash
case "$1" in
  lines) echo "${TEST_TERM_ROWS:-24}" ;;
  cols) echo "${TEST_TERM_COLS:-80}" ;;
  *) echo 0 ;;
esac
FAKE
chmod +x "$FAKE_BIN_DIR/codex" "$FAKE_BIN_DIR/tput"
