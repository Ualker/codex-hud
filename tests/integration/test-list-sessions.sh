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
        printf '%s\n' "\$STUB_SESSIONS"
      fi
    fi
    ;;
  list-panes)
    if [[ -n "\${STUB_PANES:-}" ]]; then
      printf '%s\n' "\$STUB_PANES" |
        awk -F'|' -v diagnostic="\${STUB_DIAGNOSTICS:-}" 'BEGIN { OFS = "|" }
          { prefix = \$1 "|" \$2 "|" \$3 "|"; print \$1, \$2, \$3, (\$1 == "%2" ? diagnostic : ""), substr(\$0, length(prefix)+1) }'
    fi
    ;;
esac
exit 0
FAKE
chmod +x "$FAKE_BIN_DIR/tmux"

# Match a published build only to the renderer below this actual pane.
cat > "$FAKE_BIN_DIR/ps" <<FAKE
#!/usr/bin/env bash
if [[ -n "\${STUB_QUERY_LOG:-}" ]]; then printf 'ps %s\n' "\${1:-}" >> "\$STUB_QUERY_LOG"; fi
case "\${1:-}" in
  -axww)
    if [[ -n "\${STUB_PS_TABLE:-}" ]]; then
      printf '%s\n' "\$STUB_PS_TABLE"
    fi
    ;;
esac
exit 0
FAKE
chmod +x "$FAKE_BIN_DIR/ps"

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
assert_contains "$out" "$here_new  /x  [attached]  (newest here" "the newest session of this directory is marked"
assert_missing "$out" "$here_old  /x  [attached]  (newest" "the older one is not"
assert_missing "$out" "33905  /srv/api  [detached]  (newest" "another directory's session is not"
assert_missing "$out" "codex attach target" "an attached newest session must not be advertised as the automatic target"

# A HUD pane that exited leaves a dead pane behind (remain-on-exit). That is
# exactly the state where the pane looks frozen and the fix is one command.
panes_dead="%1|live|4100|$TEST_HOME/Desktop/prj
%2|dead|4200|$TEST_HOME/Desktop/prj"
out="$(run_list "codex-hud-prj-2a51592d-20260812135511-57225|%1|%2|attached" "$panes_dead")"
assert_contains "$out" "HUD: dead (codex-hud --reload)" "a dead HUD pane is named, with the fix"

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

# An old process can run the current build. A very recent process can be
# stale. An older renderer without a content ID cannot be classified.
session_row="codex-hud-prj-2a51592d-20260812135511-57225|%1|%2|attached"
panes_live="%1|live|4100|$TEST_HOME/Desktop/prj
%2|live|4200|$TEST_HOME/Desktop/prj"
ps_table="4200 1 05-00:00:00 node node $ROOT_DIR/dist/index.js"
diagnostic() {
  node --input-type=module -e '
    import { pathToFileURL } from "node:url";
    const [root, pid, state] = process.argv.slice(1);
    const { currentBuildId } = await import(pathToFileURL(root + "/scripts/build-identity.mjs"));
    const id = state === "current" ? currentBuildId(root) : state === "legacy" ? undefined : "0".repeat(64);
    console.log(Buffer.from(JSON.stringify({ pid: Number(pid), build: { root, id, mtimeMs: 123 } })).toString("base64"));
  ' "$ROOT_DIR" "$1" "$2"
}
out="$(STUB_DIAGNOSTICS="$(diagnostic 4200 outdated)" STUB_PS_TABLE="${ps_table/05-00:00:00/0:01}" run_list "$session_row" "$panes_live")"
assert_contains "$out" "HUD: outdated (codex-hud --reload)" "a fresh process with different code is stale"
for state in current legacy; do
  out="$(STUB_DIAGNOSTICS="$(diagnostic 4200 "$state")" STUB_PS_TABLE="$ps_table" run_list "$session_row" "$panes_live")"
  assert_missing "$out" "HUD: outdated" "$state builds are never marked by age"
done

# A probe that cannot resolve the HUD process stays silent: unmarked means
# "not known stale", never "verified fresh".
out="$(STUB_DIAGNOSTICS="$(diagnostic 4200 outdated)" run_list "$session_row" "$panes_live")"
assert_missing "$out" "HUD: outdated" "an unresolvable probe never marks"

# Every row shares one tmux pane snapshot and one process snapshot.
query_log="$TEST_HOME/queries"
STUB_QUERY_LOG="$query_log" run_list "$sessions" "$panes" >/dev/null
[[ "$(grep -c '^tmux list-panes$' "$query_log")" == 1 ]]
[[ "$(grep -c '^tmux list-sessions$' "$query_log")" == 1 ]]
[[ "$(grep -c '^ps ' "$query_log")" == 1 ]]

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

# A shell parent is supported, and unrelated Node/lookalike script names are excluded.
out="$(STUB_DIAGNOSTICS="$(diagnostic 4202 outdated)" STUB_PS_TABLE="4200 1 05-00:00:00 zsh /bin/zsh
4201 4200 05-00:00:00 node node $ROOT_DIR/dist/index.js.bak
4202 4200 05-00:00:00 node node $ROOT_DIR/dist/index.js
4300 1 00:01 node node $ROOT_DIR/dist/index.js" run_list "$session_row" "$panes_live")"
assert_contains "$out" "HUD: outdated" "a descendant HUD under a shell remains detectable"
echo "test-list-sessions: PASS"
