#!/usr/bin/env bash
set -euo pipefail
export HUD_TEST_REAL_NODE="$(command -v node)"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SOURCE_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
FAKE_BIN_DIR="$(mktemp -d)"
TEST_HOME="$(mktemp -d)"
LOG_DIR="$(mktemp -d)"
ZDOTDIR_DIR="$TEST_HOME/zdotdir"
FISH_CONFIG_DIR="$TEST_HOME/alternate config | test/fish"
FISH_CONFIG="$FISH_CONFIG_DIR/config.fish"
MARKER="# codex-hud alias"
FISH_BIN="$(command -v fish || true)"
PROXY_FIXTURE="$TEST_HOME/proxy.fish"

cleanup() {
  rm -rf "$FAKE_BIN_DIR" "$TEST_HOME" "$LOG_DIR"
}
trap cleanup EXIT

# Installation activates generated artifacts. Keep this test off the checkout
# that supplied the suite and its active HUDs.
ROOT_DIR="$LOG_DIR/codex-hud"
mkdir -p "$ROOT_DIR"
cp -R "$SOURCE_DIR/bin" "$SOURCE_DIR/scripts" "$SOURCE_DIR/package.json" "$SOURCE_DIR/package-lock.json" "$SOURCE_DIR/install.sh" "$SOURCE_DIR/uninstall.sh" "$ROOT_DIR/"

mkdir -p "$ZDOTDIR_DIR" "$FISH_CONFIG_DIR"
touch "$TEST_HOME/.bashrc"
mkdir -p "$TEST_HOME/dotfiles"
printf '# user footer\n' > "$TEST_HOME/dotfiles/zshrc"
chmod 640 "$TEST_HOME/dotfiles/zshrc"
ln -s ../dotfiles/zshrc "$ZDOTDIR_DIR/.zshrc"
touch "$TEST_HOME/dotfiles/profile"
chmod 640 "$TEST_HOME/dotfiles/profile"
ln -s profile "$TEST_HOME/dotfiles/profile-link"
ln -s dotfiles/profile-link "$TEST_HOME/.bash_profile"

cat > "$FISH_CONFIG" <<EOF
alias codex '$ROOT_DIR/bin/codex-hud'
alias cx '$ROOT_DIR/bin/codex-hud'
alias codex-resume '$ROOT_DIR/bin/codex-hud resume'
alias codex-hud-install '$ROOT_DIR/bin/codex-hud-install'
alias codex-hud-sync '$ROOT_DIR/bin/codex-hud-sync'
alias codex-hud-upgrade '$ROOT_DIR/bin/codex-hud-upgrade'
alias codex-hud-uninstall '$ROOT_DIR/bin/codex-hud-uninstall'

alias codex-hud '$ROOT_DIR/bin/codex-hud'  $MARKER
alias codex '$ROOT_DIR/bin/codex-hud'  $MARKER
EOF

cat > "$PROXY_FIXTURE" <<EOF
# User-owned overrides must stay after the managed aliases.
function __codex_hud_test_proxy_run
    env http_proxy=http://127.0.0.1:9897 "$FAKE_BIN_DIR/proxy-target" \$argv
end
function codex
    __codex_hud_test_proxy_run '$ROOT_DIR/bin/codex-hud' \$argv
end
function codex-resume
    __codex_hud_test_proxy_run '$ROOT_DIR/bin/codex-hud' resume \$argv
end
function codex-hud-install
    __codex_hud_test_proxy_run '$ROOT_DIR/bin/codex-hud-install' \$argv
end
# Preserve this unrelated user footer too.
EOF
cat "$PROXY_FIXTURE" >> "$FISH_CONFIG"

cat > "$FAKE_BIN_DIR/proxy-target" <<'FAKE'
#!/usr/bin/env bash
printf 'proxy=%s' "${http_proxy:-missing}"
printf ' <%s>' "$@"
printf '\n'
FAKE
chmod +x "$FAKE_BIN_DIR/proxy-target"

cat > "$FAKE_BIN_DIR/node" <<'FAKE'
#!/usr/bin/env bash
if [[ "${1:-}" == */dist/namespace.js ]]; then exec "$HUD_TEST_REAL_NODE" "$@"; fi
if [[ "${1:-}" == "--version" ]]; then
  echo "v22.17.0"
  exit 0
fi
exit 0
FAKE

cat > "$FAKE_BIN_DIR/npm" <<FAKE
#!/usr/bin/env bash
echo "npm \$*" >> "$LOG_DIR/npm.log"
case "\$*" in
  "ci --include=dev") mkdir -p node_modules; touch node_modules/.package-lock.json ;;
  "run build") mkdir -p dist; touch dist/index.js dist/namespace.js ;;
esac
exit 0
FAKE

cat > "$FAKE_BIN_DIR/codex" <<'FAKE'
#!/usr/bin/env bash
exit 0
FAKE

cat > "$FAKE_BIN_DIR/tmux" <<FAKE
#!/usr/bin/env bash
cmd="\${1:-}"
shift || true
case "\$cmd" in
  -V)
    echo "tmux 3.4"
    ;;
  list-sessions|list-panes)
    exit 0
    ;;
  display-message)
    exit 0
    ;;
  kill-session|kill-pane)
    echo "tmux \$cmd \$*" >> "$LOG_DIR/tmux.log"
    exit 0
    ;;
  *)
    exit 0
    ;;
esac
FAKE

cat > "$FAKE_BIN_DIR/git" <<FAKE
#!/usr/bin/env bash
echo "git \$*" >> "$LOG_DIR/git.log"
case "\${1:-}" in
  rev-parse)
    if [[ "\${2:-}" == "--is-inside-work-tree" ]]; then
      echo "true"
      exit 0
    fi
    ;;
  status)
    if [[ "\${FAKE_GIT_DIRTY:-}" == "1" ]]; then
      echo " M tracked-file"
    fi
    exit 0
    ;;
esac
exit 0
FAKE

chmod +x "$FAKE_BIN_DIR/node" "$FAKE_BIN_DIR/npm" "$FAKE_BIN_DIR/codex" "$FAKE_BIN_DIR/tmux" "$FAKE_BIN_DIR/git"

export PATH="$FAKE_BIN_DIR:$PATH"
export HOME="$TEST_HOME"
export XDG_CONFIG_HOME="$(dirname "$FISH_CONFIG_DIR")"
export ZDOTDIR="$ZDOTDIR_DIR"
export SHELL="/bin/bash"

assert_alias_present() {
  local file="$1"
  local alias_name="$2"
  if [[ ! -f "$file" ]]; then
    echo "expected rc file to exist: $file" >&2
    exit 1
  fi
  if ! grep -Eq "^alias $alias_name(=| )" "$file"; then
    echo "expected alias $alias_name in $file" >&2
    cat "$file" >&2
    exit 1
  fi
}

assert_alias_absent() {
  local file="$1"
  local alias_name="$2"
  if grep -Eq "^alias $alias_name(=| )" "$file"; then
    echo "expected alias $alias_name to be removed from $file" >&2
    cat "$file" >&2
    exit 1
  fi
}

assert_alias_count() {
  local file="$1"
  local alias_name="$2"
  local expected_count="$3"
  local actual_count
  actual_count=$(grep -Ec "^alias $alias_name(=| )" "$file" || true)
  if [[ "$actual_count" != "$expected_count" ]]; then
    echo "expected $expected_count alias $alias_name entries in $file, got $actual_count" >&2
    cat "$file" >&2
    exit 1
  fi
}

assert_fish_proxy_overrides() {
  # The user footer must survive verbatim, after every generated alias.
  tail -n "$(wc -l < "$PROXY_FIXTURE" | tr -d ' ')" "$FISH_CONFIG" > "$TEST_HOME/footer.actual"
  if ! cmp -s "$PROXY_FIXTURE" "$TEST_HOME/footer.actual"; then
    echo "expected fish user overrides to remain after the managed aliases" >&2
    exit 1
  fi
  if [[ -n "$FISH_BIN" ]]; then
    local actual expected
    actual=$("$FISH_BIN" --no-config -c '
      set -e http_proxy
      source $argv[1]
      codex "argument with spaces" ""
      codex-resume --last
      codex-hud-install --help
      if set -q http_proxy
        echo "proxy leaked into the calling shell" >&2
        exit 1
      end
    ' -- "$FISH_CONFIG")
    expected=$(printf 'proxy=http://127.0.0.1:9897 <%s> <argument with spaces> <>\nproxy=http://127.0.0.1:9897 <%s> <resume> <--last>\nproxy=http://127.0.0.1:9897 <%s> <--help>' \
      "$ROOT_DIR/bin/codex-hud" "$ROOT_DIR/bin/codex-hud" "$ROOT_DIR/bin/codex-hud-install")
    if [[ "$actual" != "$expected" ]]; then
      echo "fish proxy overrides or argument forwarding changed: $actual" >&2
      exit 1
    fi
  fi
}

# Wrappers supply an implicit mode. Help or malformed arguments must never
# enter the build, fetch, uninstall, or even create a shell/checkout lock.
cp "$FISH_CONFIG" "$LOG_DIR/before.fish"
for name in install sync upgrade uninstall; do
  cmd="$ROOT_DIR/bin/codex-hud-$name"
  for help in --help -h; do
    out=$("$cmd" "$help")
    [[ "$out" == *Usage:* ]] || exit 1
  done
  for bad in --unexpected --sync ""; do
    if "$cmd" "$bad" >"$LOG_DIR/rejected" 2>&1; then
      echo "accepted unexpected argument for $name: $bad" >&2
      exit 1
    fi
  done
done
if "$ROOT_DIR/install.sh" --ensure-runtime --unknown >/dev/null 2>&1 ||
   "$ROOT_DIR/uninstall.sh" --dry-run --unknown >/dev/null 2>&1; then exit 1; fi
[[ ! -e "$ROOT_DIR/.cache" && ! -e "$HOME/.codex-hud-backup-aliases.lock" ]] || exit 1
[[ ! -e "$LOG_DIR/npm.log" && ! -e "$LOG_DIR/git.log" && ! -e "$LOG_DIR/tmux.log" ]] || exit 1
cmp "$FISH_CONFIG" "$LOG_DIR/before.fish"

NODE_ENV=production "$ROOT_DIR/bin/codex-hud-install" >"$LOG_DIR/install.log" 2>&1
assert_fish_proxy_overrides

for file in "$HOME/.bashrc" "$HOME/.bash_profile" "$ZDOTDIR/.zshrc" "$FISH_CONFIG"; do
  assert_alias_present "$file" "codex-hud"
  assert_alias_present "$file" "codex"
  assert_alias_present "$file" "cx"
  assert_alias_present "$file" "codex-resume"
  assert_alias_present "$file" "codex-hud-install"
  assert_alias_present "$file" "codex-hud-sync"
  assert_alias_present "$file" "codex-hud-upgrade"
  assert_alias_present "$file" "codex-hud-uninstall"
  assert_alias_count "$file" "codex" "1"
  assert_alias_count "$file" "cx" "1"
  assert_alias_count "$file" "codex-resume" "1"
done

cp "$FISH_CONFIG" "$TEST_HOME/installed.fish"
for file in "$HOME/.bashrc" "$HOME/.bash_profile" "$ZDOTDIR/.zshrc"; do
  echo '# user footer after HUD' >> "$file"
  cp "$file" "$LOG_DIR/$(basename "$file").installed"
done
"$ROOT_DIR/bin/codex-hud-install" >"$LOG_DIR/reinstall.log" 2>&1
assert_fish_proxy_overrides
cmp "$TEST_HOME/installed.fish" "$FISH_CONFIG"
for file in "$HOME/.bashrc" "$HOME/.bash_profile" "$ZDOTDIR/.zshrc"; do
  cmp "$file" "$LOG_DIR/$(basename "$file").installed"
done
[[ -L "$ZDOTDIR/.zshrc" ]]
[[ "$(readlink "$ZDOTDIR/.zshrc")" == ../dotfiles/zshrc ]]
mode=$(stat -c %a "$ZDOTDIR/../dotfiles/zshrc" 2>/dev/null || stat -f %Lp "$ZDOTDIR/../dotfiles/zshrc")
[[ "$mode" == 640 ]]

cat > "$HOME/.bashrc" <<EOF
alias codex='$ROOT_DIR/bin/codex-hud'  $MARKER
alias codex-resume='$ROOT_DIR/bin/codex-hud resume'  $MARKER
EOF

"$ROOT_DIR/bin/codex-hud-sync" >"$LOG_DIR/sync.log" 2>&1
assert_fish_proxy_overrides
cmp "$TEST_HOME/installed.fish" "$FISH_CONFIG"

assert_alias_present "$HOME/.bashrc" "codex-hud-sync"
assert_alias_present "$HOME/.bashrc" "codex-hud-upgrade"
assert_alias_present "$HOME/.bashrc" "codex-hud-uninstall"
assert_alias_present "$HOME/.bashrc" "codex-hud"
assert_alias_present "$HOME/.bashrc" "cx"

if FAKE_GIT_DIRTY=1 "$ROOT_DIR/bin/codex-hud-upgrade" >"$LOG_DIR/upgrade.log" 2>&1; then
  echo "expected upgrade wrapper to reject a dirty tracked worktree" >&2
  exit 1
fi
if ! grep -Fq "Upgrade requires a clean tracked worktree" "$LOG_DIR/upgrade.log"; then
  echo "expected upgrade wrapper to delegate to the transactional preflight" >&2
  cat "$LOG_DIR/upgrade.log" >&2
  exit 1
fi
if ! grep -q '^git status --short --untracked-files=no$' "$LOG_DIR/git.log"; then
  echo "expected upgrade preflight to inspect tracked worktree changes" >&2
  cat "$LOG_DIR/git.log" >&2
  exit 1
fi

# The shell that uninstalls need not inherit the original RC locations.
metadata="$HOME/.codex-hud-backup-aliases.paths"
[[ -f "$metadata" ]]
cp "$metadata" "$LOG_DIR/paths"
cp "$HOME/.bashrc" "$LOG_DIR/active.bashrc"
rm "$HOME/.codex-hud-backup-aliases.lock"
mkdir "$LOG_DIR/readonly"
for command in mktemp touch mkdir rm mv cp chmod; do
  printf '#!/bin/sh\necho %s >> "%s"\nexit 98\n' "$command" "$LOG_DIR/writes" > "$LOG_DIR/readonly/$command"
  chmod +x "$LOG_DIR/readonly/$command"
done
preview=$(env -u ZDOTDIR -u XDG_CONFIG_HOME PATH="$LOG_DIR/readonly:$PATH" \
  "$ROOT_DIR/bin/codex-hud-uninstall" --dry-run)
[[ "$preview" == *"No changes made"* && "$preview" == *"$FISH_CONFIG"* && "$preview" == *"dotfiles/zshrc"* ]] || exit 1
[[ ! -e "$LOG_DIR/writes" && ! -e "$HOME/.codex-hud-backup-aliases.lock" ]] || exit 1
cmp "$metadata" "$LOG_DIR/paths"
cmp "$HOME/.bashrc" "$LOG_DIR/active.bashrc"
cmp "$FISH_CONFIG" "$TEST_HOME/installed.fish"
cmp "$ZDOTDIR/.zshrc" "$LOG_DIR/.zshrc.installed"
env -u ZDOTDIR -u XDG_CONFIG_HOME "$ROOT_DIR/bin/codex-hud-uninstall" >"$LOG_DIR/uninstall.log" 2>&1
[[ ! -e "$metadata" ]] || exit 1
if grep -q 'source ' "$LOG_DIR/uninstall.log"; then exit 1; fi

for file in "$HOME/.bashrc" "$HOME/.bash_profile" "$ZDOTDIR/.zshrc" "$FISH_CONFIG"; do
  assert_alias_absent "$file" "codex-hud"
  assert_alias_absent "$file" "codex"
  assert_alias_absent "$file" "cx"
  assert_alias_absent "$file" "codex-resume"
  assert_alias_absent "$file" "codex-hud-install"
  assert_alias_absent "$file" "codex-hud-sync"
  assert_alias_absent "$file" "codex-hud-upgrade"
  assert_alias_absent "$file" "codex-hud-uninstall"
done

[[ -L "$ZDOTDIR/.zshrc" ]]
mode=$(stat -c %a "$TEST_HOME/dotfiles/zshrc" 2>/dev/null || stat -f %Lp "$TEST_HOME/dotfiles/zshrc")
[[ "$mode" == 640 ]]
grep -q '# user footer after HUD' "$ZDOTDIR/.zshrc"
[[ -L "$HOME/.bash_profile" ]]
[[ -L "$HOME/dotfiles/profile-link" ]]
mode=$(stat -c %a "$HOME/dotfiles/profile" 2>/dev/null || stat -f %Lp "$HOME/dotfiles/profile")
[[ "$mode" == 640 ]]
echo "test-management-commands: PASS"
