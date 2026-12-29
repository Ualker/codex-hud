#!/usr/bin/env bash
# The installer aliases `codex` to this wrapper, so every Codex subcommand went
# through it. Anything that was not a wrapper flag became "start a tmux session
# and run it in there": `codex exec "..." | jq` produced no output and left a
# detached Codex behind, `codex completion zsh` wrote nothing, `codex --version`
# opened a HUD. This checks that the non-interactive subcommands reach the real
# CLI in place, and that the interactive ones still get a HUD.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
FAKE_BIN_DIR="$(mktemp -d)"
TEST_HOME="$(mktemp -d)"
MARKER="$TEST_HOME/tmux-was-used"

cleanup() {
  rm -rf "$FAKE_BIN_DIR" "$TEST_HOME"
}
trap cleanup EXIT

# A codex that reports how it was called instead of doing anything.
cat > "$FAKE_BIN_DIR/codex" <<'FAKE'
#!/usr/bin/env bash
echo "REAL-CODEX-CLI args=[$*]"
exit 0
FAKE
chmod +x "$FAKE_BIN_DIR/codex"

# A tmux that records that the wrapper tried to build a session, then fails so
# the wrapper stops before doing anything to the real terminal.
cat > "$FAKE_BIN_DIR/tmux" <<FAKE
#!/usr/bin/env bash
case "\${1:-}" in
  -V) echo "tmux 3.4" ;;
  new-session|new-window|split-window)
    echo used > "$MARKER"
    exit 1
    ;;
esac
exit 0
FAKE
chmod +x "$FAKE_BIN_DIR/tmux"

export PATH="$FAKE_BIN_DIR:$PATH"
export CODEX_CLI_PATH="$FAKE_BIN_DIR/codex"
unset TMUX
# The live cmux shell may inject its own Codex argv. This fixture tests the
# wrapper's forwarding contract with a plain CLI, just like run-suite.sh.
while IFS= read -r name; do
  case "$name" in CMUX_*) unset "$name" ;; esac
done < <(compgen -e)

failures=0
check() {
  local label="$1" expected="$2" actual="$3"
  if [[ "$actual" == *"$expected"* ]]; then
    echo "  ok: $label"
  else
    echo "  FAIL: $label"
    echo "    expected to contain: $expected"
    echo "    actual: $actual"
    failures=$((failures + 1))
  fi
}

echo "non-interactive subcommands reach the CLI:"
# agents / queue / migrate-rollouts arrived with codex 0.149; through the
# alias each opened a junk tmux session and `codex queue`'s output vanished
# into a detached pane.
for sub in exec login logout mcp completion doctor apply update archive delete features help agents queue migrate-rollouts; do
  rm -f "$MARKER"
  out="$("$ROOT_DIR/bin/codex-hud" "$sub" --some-flag 2>&1 || true)"
  check "codex $sub" "REAL-CODEX-CLI args=[$sub --some-flag]" "$out"
  if [[ -e "$MARKER" ]]; then
    echo "  FAIL: codex $sub built a tmux session"
    failures=$((failures + 1))
  fi
done

echo "version flags reach the CLI:"
for flag in --version -V; do
  rm -f "$MARKER"
  out="$("$ROOT_DIR/bin/codex-hud" "$flag" 2>&1 || true)"
  check "codex $flag" "REAL-CODEX-CLI args=[$flag]" "$out"
done

echo "stdout survives, so pipes and redirection work:"
out="$("$ROOT_DIR/bin/codex-hud" exec "summarize this" 2>/dev/null | tr -d '\n')"
check "codex exec is pipeable" "REAL-CODEX-CLI args=[exec summarize this]" "$out"

echo "global options preserve argv, stdout and exit status:"
cat > "$FAKE_BIN_DIR/codex" <<'FAKE'
#!/usr/bin/env bash
printf '<%s>\n' "$@"
exit 23
FAKE
check_forwarding() {
  local code=0 actual expected
  rm -f "$MARKER"
  actual="$("$ROOT_DIR/bin/codex-hud" "$@" | cat)" || code=$?
  case "$1" in --native|--new-session|--attach) shift ;; esac
  expected="$(printf '<%s>\n' "$@")"
  if [[ "$actual" != "$expected" || "$code" != 23 || -e "$MARKER" ]]; then
    echo "  FAIL: option forwarding: $* (exit=$code)"
    failures=$((failures + 1))
  fi
}
check_forwarding -c 'model="fixture"' exec --json 'two words'
check_forwarding --profile work exec --json hello
check_forwarding --profile=work --config 'key="exec"' completion zsh
check_forwarding -pwork --search review --uncommitted
check_forwarding --enable hooks --version
check_forwarding -c --attach exec --json hello
check_forwarding exec -- --new-session
check_forwarding --strict-config --remote unix:// --profile work migrate-nfs-db --help
check_forwarding -c 'model="fixture"' --help
check_forwarding --cloud exec --help
check_forwarding --native --remote unix:// resume --last
check_forwarding --native --cloud --env 'demo project'
check_forwarding --native resume --remote=unix:// --remote-auth-token-env TEST_NAME
check_forwarding --env 'demo project' exec --help
check_forwarding --env=demo --cloud agents --help
check_forwarding --cloud --env exec --profile work completion zsh
for sub in resume fork; do
  check_forwarding "$sub" --help
  check_forwarding "$sub" -h
  check_forwarding "$sub" --version
  check_forwarding "$sub" -V
  check_forwarding -m demo "$sub" --last -h
  check_forwarding --native "$sub" 'session name' --model=demo --help
  check_forwarding --new-session --profile=work "$sub" --all --version
  check_forwarding --attach "$sub" -pwork --no-daemon --help
  check_forwarding "$sub" -c 'key="--help"' --image 'two words' -V
  check_forwarding "$sub" exec 'prompt containing --help' --version
done
check_forwarding resume --include-non-interactive --help
check_forwarding 'a prompt' --help

rm -f "$MARKER"
"$ROOT_DIR/bin/codex-hud" -- exec >/dev/null 2>&1 || true
if [[ ! -e "$MARKER" ]]; then
  echo "  FAIL: -- marks a prompt, not a subcommand"
  failures=$((failures + 1))
fi

for prompt in exec 'exec this prompt'; do
  rm -f "$MARKER"
  "$ROOT_DIR/bin/codex-hud" -c "$prompt" 'write a test' >/dev/null 2>&1 || true
  if [[ ! -e "$MARKER" ]]; then
    echo "  FAIL: option value must not become a subcommand"
    failures=$((failures + 1))
  fi
done

echo "interactive entry points still get a HUD:"
check_managed() {
  rm -f "$MARKER"
  "$ROOT_DIR/bin/codex-hud" "$@" >/dev/null 2>&1 || true
  if [[ -e "$MARKER" ]]; then
    echo "  ok: codex ${*:-(no args)} builds a session"
  else
    echo "  FAIL: codex ${*:-(no args)} did not build a session"
    failures=$((failures + 1))
  fi
}
check_managed
check_managed 'write me a test'
check_managed --cloud resume
check_managed --env exec write a test
check_managed -- resume --help
for sub in resume fork; do
  check_managed "$sub"
  check_managed "$sub" --last
  check_managed "$sub" exec
  check_managed "$sub" help
  check_managed "$sub" 'session name' 'explain --help'
  check_managed "$sub" -- --help
  check_managed "$sub" --last -- -V
  check_managed "$sub" --model --help
  check_managed "$sub" --profile=-h
  check_managed "$sub" -m--version
  check_managed "$sub" --config 'model="--help"'
done

echo "wrapper flags are still the wrapper's:"
out="$("$ROOT_DIR/bin/codex-hud" --help 2>&1 || true)"
check "codex-hud --help" "codex-hud - Codex CLI with HUD display" "$out"
check "--help points at the CLI's own help" "codex help" "$out"

if [[ "$failures" -gt 0 ]]; then
  echo "test-cli-passthrough: FAIL ($failures)"
  exit 1
fi
echo "test-cli-passthrough: PASS"
