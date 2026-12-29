#!/usr/bin/env bash
# `codex-hud --list` used to be `tmux ls | grep`, so with several sessions open
# in one project the output differed only by timestamp and pid — nothing about
# where each session is working or whether its HUD is still running. This
# exercises the parsing against a stub tmux, including the branches a live
# server rarely produces on demand (a dead HUD pane, a missing pane id).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
FAKE_BIN_DIR="$(mktemp -d)"
TEST_HOME="$(mktemp -d)"

cleanup() {
  rm -rf "$FAKE_BIN_DIR" "$TEST_HOME"
}
trap cleanup EXIT

cat > "$FAKE_BIN_DIR/tmux" <<FAKE
#!/usr/bin/env bash
if [[ "\${1:-}" == -u ]]; then shift; fi
if [[ -n "\${STUB_QUERY_LOG:-}" ]]; then printf 'tmux %s\n' "\${1:-}" >> "\$STUB_QUERY_LOG"; fi
cmd="\${1:-}"
shift || true
case "\$cmd" in
  -V)
    echo "tmux 3.4"
    ;;
  list-sessions)
    if [[ -n "\${STUB_SESSIONS:-}" ]]; then
      if [[ "\$*" == "-F #{session_name}" ]]; then
        printf '%s\n' "\$STUB_SESSIONS" | cut -d'|' -f1
      else
        # The first seven pipes encode fixture columns. The cwd is literal.
        printf '%s\n' "\$STUB_SESSIONS" | awk '{for(i=0; i<7; i++) sub(/[|]/, "\037"); print}'
      fi
    fi
    ;;
  list-panes)
    if [[ -n "\${STUB_PANES:-}" ]]; then
      while IFS='|' read -r pane live pid cwd; do
        dead=0
        if [[ "\$live" == dead ]]; then dead=1; fi
        # Observer control's live inventory. Use a legacy row when a
        # fixture is testing directory fallback without an observer.
        printf 'legacy\t\$1\t%s\t%s\t%s\t' "\$pane" "\$pid" "\$dead"
        printf '\t%.0s' {1..11}
        printf '\t24\t%s\n' "\$cwd"
      done <<< "\$STUB_PANES"
    fi
    ;;
esac
exit 0
FAKE
chmod +x "$FAKE_BIN_DIR/tmux"

export PATH="$FAKE_BIN_DIR:$PATH"
export HOME="$TEST_HOME"

run_list() {
  STUB_SESSIONS="$1" STUB_PANES="$2" "$ROOT_DIR/bin/codex-hud" --list
}

assert_contains() {
  local haystack="$1" needle="$2" label="$3"
  if [[ "$haystack" != *"$needle"* ]]; then
    echo "FAIL: $label" >&2
    echo "expected to contain: $needle" >&2
    echo "actual output:" >&2
    printf '%s\n' "$haystack" >&2
    exit 1
  fi
}

assert_missing() {
  local haystack="$1" needle="$2" label="$3"
  if [[ "$haystack" == *"$needle"* ]]; then
    echo "FAIL: $label" >&2
    echo "expected NOT to contain: $needle" >&2
    printf '%s\n' "$haystack" >&2
    exit 1
  fi
}

# No server, or no codex-hud sessions on it.
out="$(run_list "" "")"
assert_contains "$out" "(none)" "an empty server says so"

# Two sessions in different directories, one detached, plus an unrelated tmux
# session that must not be listed.
sessions="codex-hud-prj-2a51592d-20260812135511-57225|%1|%2|attached
codex-hud-api-9f3c1a20-20260812151832-33905|%3|%4|detached
work|%9|%9|attached"
panes="%1|live|4100|$TEST_HOME/Desktop/prj
%2|live|4200|$TEST_HOME/Desktop/prj
%3|live|4100|/srv/api
%4|live|4100|/srv/api"

out="$(run_list "$sessions" "$panes")"
assert_contains "$out" "codex-hud-prj-2a51592d-20260812135511-57225  ~/Desktop/prj  [attached]" \
  "the working directory and attach state travel with the name"
assert_contains "$out" "codex-hud-api-9f3c1a20-20260812151832-33905  /srv/api  [detached]" \
  "a path outside HOME is left absolute"
assert_missing "$out" "work" "sessions that are not codex-hud stay out"

out="$(run_list 'codex-hud-resumed|%1|%2|detached|100|$1|ns|/srv/restored|project' "$panes")"
assert_contains "$out" 'codex-hud-resumed  /srv/restored|project  [detached]' \
  'list shows the recorded runtime directory even when the main shell is elsewhere'

# Recency is informational: automatic attachment chooses detached sessions,
# and control commands resolve their own explicit/current/unique target.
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
mkdir -p "$TEST_HOME/list project"
project_dir="$(cd "$TEST_HOME/list project" && pwd -P)"
here_hash="$(hash_cwd "$project_dir")"
here_old="codex-hud-list-project-${here_hash}-20260812135511-57225"
here_new="codex-hud-list-project-${here_hash}-20260905092810-22918"
out="$(cd "$project_dir" && run_list "$here_old|%1|%2|attached
$here_new|%3|%4|attached
codex-hud-api-9f3c1a20-20260812151832-33905|%5|%6|detached" \
  "%1|live|4100|/x
%2|live|4200|/x
%3|live|4100|/x
%4|live|4100|/x
%5|live|4100|/srv/api
%6|live|4100|/srv/api")"
assert_contains "$out" "$here_new  /x  [attached]  HUD: legacy split  (newest here" "the newest session of this directory is marked"
assert_missing "$out" "$here_old  /x  [attached]  HUD: legacy split  (newest" "the older one is not"
assert_missing "$out" "33905  /srv/api  [detached]  HUD: legacy split  (newest" "another directory's session is not"
assert_missing "$out" "codex attach target" "an attached newest session must not be advertised as the automatic target"

# A HUD pane that exited leaves a dead pane behind (remain-on-exit). That is
# different from a live observer. Do not advertise live reload for this pane.
panes_dead="%1|live|4100|$TEST_HOME/Desktop/prj
%2|dead|4200|$TEST_HOME/Desktop/prj"
out="$(run_list "codex-hud-prj-2a51592d-20260812135511-57225|%1|%2|attached" "$panes_dead")"
assert_contains "$out" "HUD: dead (legacy split)" "the retired split must not offer a destructive reload"

# A working directory containing the field separator must survive intact: the
# path is the last field, so it is taken as the remainder, not as field three.
out="$(run_list "codex-hud-prj-2a51592d-20260812135511-57225|%1|%2|attached" \
  "%1|live|4100|/srv/a|b/project
%2|live|4200|/srv/a|b/project")"
assert_contains "$out" "/srv/a|b/project  [attached]" "a pipe in the path is not a split point"

# A session whose options were never set (an older build, or a hand-made
# session) still lists rather than breaking the loop.
out="$(run_list "codex-hud-prj-2a51592d-20260812135511-57225|||attached" "")"
assert_contains "$out" "codex-hud-prj-2a51592d-20260812135511-57225  ?  [attached]" \
  "an unknown directory is marked, not guessed"
assert_contains "$out" "HUD: missing" "and an unknown HUD pane is reported as such"

# One sessions query and one shared pane inventory. No process-table
# scan is needed. Observer builds are checked live in test-reload-all-dirs.
query_log="$TEST_HOME/queries"
STUB_QUERY_LOG="$query_log" run_list "$sessions" "$panes" >/dev/null
[[ "$(grep -c '^tmux list-panes$' "$query_log")" == 1 ]]
[[ "$(grep -c '^tmux list-sessions$' "$query_log")" == 1 ]]

# Modern sessions carry scope and recency in the inventory, including cwd's
# literal separator. The most recently created row can sort first by name.
mkdir -p "$TEST_HOME/a|b"
(
  cd "$TEST_HOME/a|b"
  namespace=$(node "$ROOT_DIR/dist/namespace.js" "" "" "$TEST_HOME" "$PWD")
  : > "$query_log"
  out=$(STUB_QUERY_LOG="$query_log" run_list "codex-hud-z|%1|%2|attached|101|\$5|$namespace|$PWD
codex-hud-a|%3|%4|detached|102|\$6|$namespace|$PWD
codex-hud-other|%5|%6|attached|103|\$7|0000000000000000|$PWD" "")
  assert_contains "$out" "codex-hud-a  ~/a|b  [detached]  HUD: missing  (newest here)" \
    "creation time selects the newest match and its saved directory survives a missing pane"
  [[ "$(grep -c '^tmux ' "$query_log")" == 2 ]]
)

echo "test-list-sessions: PASS"
