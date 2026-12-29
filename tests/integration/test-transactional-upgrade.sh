#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
TEST_ROOT="$(mktemp -d /tmp/codex-hud-transactional-upgrade-XXXXXX)"
# Git reports canonical worktree paths, including /private/tmp on macOS.
TEST_ROOT="$(cd "$TEST_ROOT" && pwd -P)"
REMOTE="$TEST_ROOT/remote.git"
SEED="$TEST_ROOT/seed"
PUBLISHER="$TEST_ROOT/publisher"
FAKE_BIN="$TEST_ROOT/fake-bin"
HOME_DIR="$TEST_ROOT/home"
NPM_LOG="$TEST_ROOT/npm.log"
TRACKING_BRANCH="integrate/v1"

cleanup() {
  rm -rf "$TEST_ROOT"
}
trap cleanup EXIT

mkdir -p "$SEED/bin" "$FAKE_BIN" "$HOME_DIR"
git init --bare --quiet "$REMOTE"
git -C "$SEED" init --quiet -b "$TRACKING_BRANCH"
git -C "$SEED" config user.email codex-hud-transaction-test@example.com
git -C "$SEED" config user.name 'Codex HUD Transaction Test'
cp "$ROOT_DIR/install.sh" "$SEED/install.sh"
mkdir -p "$SEED/scripts" "$SEED/src"
cp "$ROOT_DIR/tsconfig.json" "$SEED/"
cp "$ROOT_DIR/scripts/build.mjs" "$ROOT_DIR/scripts/build-identity.mjs" "$ROOT_DIR/scripts/build-identity.d.mts" "$SEED/scripts/"
printf 'export const version = 1;\n' > "$SEED/src/index.ts"
: > "$SEED/src/namespace.ts"
cp "$ROOT_DIR/scripts/shell-rc.sh" "$SEED/scripts/shell-rc.sh"
cp "$ROOT_DIR/scripts/build-lock.sh" "$ROOT_DIR/scripts/runtime-dependencies.mjs" "$ROOT_DIR/scripts/sqlite-backend.mjs" "$SEED/scripts/"
for name in codex-hud codex-hud-install codex-hud-sync codex-hud-upgrade codex-hud-uninstall; do
  printf '#!/usr/bin/env bash\nexit 0\n' > "$SEED/bin/$name"
done
chmod +x "$SEED/install.sh" "$SEED/bin/"*
printf '{"name":"transaction-fixture","version":"0.1.0"}\n' > "$SEED/package.json"
printf '{"name":"transaction-fixture","version":"0.1.0","lockfileVersion":3,"packages":{"":{"name":"transaction-fixture","version":"0.1.0"}}}\n' > "$SEED/package-lock.json"
printf 'node_modules/\ndist/\n' > "$SEED/.gitignore"
mkdir -p "$SEED/node_modules"
printf 'tracked-dependency\n' > "$SEED/node_modules/tracked.txt"
printf 'base\n' > "$SEED/version.txt"
git -C "$SEED" add install.sh scripts bin src tsconfig.json package.json package-lock.json version.txt .gitignore
git -C "$SEED" add -f node_modules/tracked.txt
git -C "$SEED" commit --quiet -m base
git -C "$SEED" remote add origin "$REMOTE"
git -C "$SEED" push --quiet --set-upstream origin "$TRACKING_BRANCH"
git --git-dir="$REMOTE" symbolic-ref HEAD "refs/heads/$TRACKING_BRANCH"

for case_name in install-fail build-fail broken-output tracked-dirty activation-fail recovery-fail success tracked-target untracked-collision; do
  git clone --quiet "$REMOTE" "$TEST_ROOT/$case_name"
done
git clone --quiet "$REMOTE" "$PUBLISHER"
git -C "$PUBLISHER" config user.email codex-hud-transaction-test@example.com
git -C "$PUBLISHER" config user.name 'Codex HUD Transaction Test'
printf 'target\n' > "$PUBLISHER/version.txt"
printf 'export const version = 2;\n' > "$PUBLISHER/src/index.ts"
git -C "$PUBLISHER" commit --quiet -am target
git -C "$PUBLISHER" push --quiet origin "$TRACKING_BRANCH"
TARGET_HEAD="$(git -C "$PUBLISHER" rev-parse HEAD)"

cat > "$FAKE_BIN/npm" <<'EOF_NPM'
#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" == "--version" ]]; then
  echo 10.2.4
  exit 0
fi
printf '%s %s\n' "$PWD" "$*" >> "${NPM_LOG:?}"
case "${1:-}" in
  ci)
    if [[ "${FAKE_NPM_FAIL:-}" == "install" ]]; then
      echo 'simulated dependency installation failure' >&2
      exit 41
    fi
    # Stub only the compiler and dependency fetch. Exercise the real
    # manifest, verification, fast-forward and activation across worktrees.
    mkdir -p node_modules/typescript/bin
    cat > node_modules/typescript/bin/tsc <<'COMPILER'
const fs = require('node:fs');
fs.mkdirSync('dist', { recursive: true });
for (const name of ['index', 'namespace']) {
  fs.copyFileSync('src/' + name + '.ts', 'dist/' + name + '.js');
  console.log('TSFILE: dist/' + name + '.js');
}
COMPILER
    git rev-parse HEAD > node_modules/commit
    ;;
  run)
    if [[ "${2:-}" != "build" ]]; then
      echo "unexpected npm run target: ${2:-}" >&2
      exit 2
    fi
    if [[ "${FAKE_NPM_FAIL:-}" == "build" ]]; then
      echo 'simulated TypeScript build failure' >&2
      exit 42
    fi
    if [[ "${FAKE_NPM_FAIL:-}" == "tracked" ]]; then
      printf 'build-mutated-tracked-file\n' > version.txt
    fi
    node scripts/build.mjs
    if [[ "${FAKE_NPM_FAIL:-}" == "broken-output" ]]; then
      printf 'partial copy\n' >> dist/index.js
    fi
    git rev-parse HEAD > dist/commit
    ;;
  *)
    echo "unexpected npm command: $*" >&2
    exit 2
    ;;
esac
EOF_NPM

cat > "$FAKE_BIN/tmux" <<'EOF_TMUX'
#!/usr/bin/env bash
if [[ "${1:-}" == "-V" ]]; then
  echo 'tmux 3.4'
  exit 0
fi
exit 0
EOF_TMUX

chmod +x "$FAKE_BIN/npm" "$FAKE_BIN/tmux"

cat > "$FAKE_BIN/mv" <<'EOF_MV'
#!/usr/bin/env bash
if [[ -n "${PAUSE_ACTIVATION:-}" && "$1" == */candidate/dist ]]; then
  touch "$PAUSE_ACTIVATION/ready"
  until [[ -e "$PAUSE_ACTIVATION/release" ]]; do
    (( SECONDS < 30 )) || exit 45
    sleep 0.05
  done
fi
if [[ -n "${FAKE_MV_FAIL:-}" && "$1" == */candidate/dist ]]; then
  echo 'simulated activation failure' >&2
  exit 43
fi
if [[ "${FAKE_MV_FAIL:-}" == recovery && "$1" == */backup/node_modules ]]; then
  echo 'simulated recovery failure' >&2
  exit 44
fi
# Return control to Bash with a signal pending between rename and the
# next installer statement. Only the private installer runs this stub.
if [[ -n "${INTERRUPT_AT:-}" ]]; then
  if [[ "$2" == */backup/* ]]; then
    point="backup/${2##*/}"
  elif [[ "$1" == */candidate/* ]]; then
    point="activate/${1##*/}"
  else
    point=""
  fi
  if [[ "$point" == "$INTERRUPT_AT" ]]; then
    /bin/mv "$@" || exit 1
    kill -s "${INTERRUPT_SIGNAL:?}" "$PPID"
    exit 0
  fi
fi
exec /bin/mv "$@"
EOF_MV
chmod +x "$FAKE_BIN/mv"

prepare_checkout() {
  local checkout="$1"
  mkdir -p "$HOME_DIR/$(basename "$checkout")"
  mkdir -p "$checkout/node_modules" "$checkout/dist"
  printf 'old-dependencies\n' > "$checkout/node_modules/commit"
  printf 'old-build\n' > "$checkout/dist/commit"
  printf 'keep-untracked\n' > "$checkout/local-note.txt"
}

run_failure_case() {
  local case_name="$1"
  local failure="$2"
  local checkout="$TEST_ROOT/$case_name"
  prepare_checkout "$checkout"
  local before_head
  before_head="$(git -C "$checkout" rev-parse HEAD)"
  set +e
  (
    cd "$checkout"
    HOME="$HOME_DIR/$case_name" XDG_CONFIG_HOME="$HOME_DIR/$case_name/.config" \
      ZDOTDIR="$HOME_DIR/$case_name" \
      SHELL=/bin/bash \
      PATH="$FAKE_BIN:$PATH" \
      NPM_LOG="$NPM_LOG" \
      FAKE_NPM_FAIL="$failure" \
      ./install.sh --upgrade
  ) > "$TEST_ROOT/$case_name.log" 2>&1
  local status=$?
  set -e
  if [[ "$status" -eq 0 ]]; then
    echo "$case_name unexpectedly succeeded" >&2
    exit 1
  fi
  local after_head
  after_head="$(git -C "$checkout" rev-parse HEAD)"
  if [[ "$after_head" != "$before_head" ]]; then
    echo "$case_name changed HEAD before the failing dependency/build step" >&2
    cat "$TEST_ROOT/$case_name.log" >&2
    exit 1
  fi
  if [[ "$(cat "$checkout/node_modules/commit")" != 'old-dependencies' ]]; then
    echo "$case_name changed active node_modules on failure" >&2
    exit 1
  fi
  if [[ "$(cat "$checkout/node_modules/tracked.txt")" != 'tracked-dependency' ]]; then
    echo "$case_name changed a tracked dependency on failure" >&2
    exit 1
  fi
  if [[ "$(cat "$checkout/dist/commit")" != 'old-build' ]]; then
    echo "$case_name changed active dist on failure" >&2
    exit 1
  fi
  if [[ -n "$(git -C "$checkout" status --porcelain --untracked-files=no)" ]]; then
    echo "$case_name left the tracked worktree dirty" >&2
    git -C "$checkout" status --short >&2
    exit 1
  fi
  if [[ "$(cat "$checkout/local-note.txt")" != 'keep-untracked' ]]; then
    echo "$case_name changed an unrelated untracked file" >&2
    exit 1
  fi
}

run_failure_case install-fail install
run_failure_case build-fail build
run_failure_case broken-output broken-output
grep -q 'Staged build verification failed' "$TEST_ROOT/broken-output.log"
run_failure_case tracked-dirty tracked

# Exercise the real EXIT trap after artifact activation, including a restore
# that repeatedly fails. Recoverable files must survive retries and cleanup.
for failure in activation recovery; do
  case_name="$failure-fail"
  checkout="$TEST_ROOT/$case_name"
  prepare_checkout "$checkout"
  set +e
  (
    cd "$checkout"
    HOME="$HOME_DIR/$case_name" XDG_CONFIG_HOME="$HOME_DIR/$case_name/.config" ZDOTDIR="$HOME_DIR/$case_name" SHELL=/bin/bash \
      PATH="$FAKE_BIN:$PATH" NPM_LOG="$NPM_LOG" FAKE_MV_FAIL="$failure" ./install.sh --upgrade
  ) > "$TEST_ROOT/$case_name.log" 2>&1
  status=$?
  set -e
  [[ "$status" -ne 0 ]] || { echo "$case_name unexpectedly succeeded" >&2; exit 1; }
  [[ "$(git -C "$checkout" rev-parse HEAD)" == "$TARGET_HEAD" ]]
  [[ "$(cat "$checkout/dist/commit")" == old-build ]]
  [[ "$(cat "$checkout/local-note.txt")" == keep-untracked ]]
  retained="$(git -C "$checkout" worktree list --porcelain | sed -n 's#^worktree \(.*\)/candidate$#\1#p')"
  if [[ "$failure" == activation ]]; then
    [[ "$(cat "$checkout/node_modules/commit")" == old-dependencies ]]
    [[ -z "$retained" ]] || { echo 'successful rollback retained staging' >&2; exit 1; }
    grep -q 'Previous runtime artifacts were restored' "$TEST_ROOT/$case_name.log"
  else
    [[ -d "$retained" && ! -e "$checkout/node_modules" ]]
    [[ "$(cat "$retained/backup/node_modules/commit")" == old-dependencies ]]
    [[ "$(cat "$retained/backup/node_modules/tracked.txt")" == tracked-dependency ]]
    grep -Fq "$retained/backup" "$TEST_ROOT/$case_name.log"
    grep -Fq 'then mv ' "$TEST_ROOT/$case_name.log"
    if grep -q 'were restored' "$TEST_ROOT/$case_name.log"; then
      echo 'failed recovery falsely claimed success' >&2; exit 1
    fi
  fi
done

SUCCESS_CHECKOUT="$TEST_ROOT/success"
prepare_checkout "$SUCCESS_CHECKOUT"
(
  cd "$SUCCESS_CHECKOUT"
  HOME="$HOME_DIR/success" XDG_CONFIG_HOME="$HOME_DIR/success/.config" \
    ZDOTDIR="$HOME_DIR/success" \
    SHELL=/bin/bash \
    PATH="$FAKE_BIN:$PATH" \
    NPM_LOG="$NPM_LOG" \
    FAKE_NPM_FAIL='' \
    ./install.sh --upgrade
) > "$TEST_ROOT/success.log" 2>&1

if [[ "$(git -C "$SUCCESS_CHECKOUT" rev-parse HEAD)" != "$TARGET_HEAD" ]]; then
  echo 'successful upgrade did not reach the fetched target commit' >&2
  exit 1
fi
if [[ "$(git -C "$SUCCESS_CHECKOUT" branch --show-current)" != "$TRACKING_BRANCH" ]]; then
  echo 'successful upgrade changed the active branch' >&2
  exit 1
fi
if [[ "$(cat "$SUCCESS_CHECKOUT/node_modules/commit")" != "$TARGET_HEAD" ]]; then
  echo 'successful upgrade did not activate target dependencies' >&2
  exit 1
fi
if [[ "$(cat "$SUCCESS_CHECKOUT/node_modules/tracked.txt")" != 'tracked-dependency' ]]; then
  echo 'successful upgrade did not preserve the target tracked dependency' >&2
  exit 1
fi
if [[ "$(cat "$SUCCESS_CHECKOUT/dist/commit")" != "$TARGET_HEAD" ]]; then
  echo 'successful upgrade did not activate the target build' >&2
  exit 1
fi
# The checked-out source normally has a newer timestamp than its prebuilt
# output. Force this ordering even on filesystems with coarse timestamps.
(
  cd "$SUCCESS_CHECKOUT"
  export HOME="$HOME_DIR/success" XDG_CONFIG_HOME="$HOME_DIR/success/.config" PATH="$FAKE_BIN:$PATH" NPM_LOG
  touch -t 203001010000 src/index.ts
  before="$(wc -l < "$NPM_LOG")"
  ./install.sh --ensure-runtime
  [[ "$(wc -l < "$NPM_LOG")" -eq "$before" ]] || { echo 'unexpected rebuild after fast-forward' >&2; exit 1; }
)
if [[ "$(cat "$SUCCESS_CHECKOUT/local-note.txt")" != 'keep-untracked' ]]; then
  echo 'successful upgrade changed an unrelated untracked file' >&2
  exit 1
fi
if [[ -n "$(git -C "$SUCCESS_CHECKOUT" status --porcelain --untracked-files=no)" ]]; then
  echo 'successful upgrade left tracked files dirty' >&2
  git -C "$SUCCESS_CHECKOUT" status --short >&2
  exit 1
fi

printf 'tracked-dependency-v2\n' > "$PUBLISHER/node_modules/tracked.txt"
git -C "$PUBLISHER" add -f node_modules/tracked.txt
git -C "$PUBLISHER" commit --quiet -m tracked-target
git -C "$PUBLISHER" push --quiet origin "$TRACKING_BRANCH"
TRACKED_TARGET_HEAD="$(git -C "$PUBLISHER" rev-parse HEAD)"

TRACKED_TARGET_CHECKOUT="$TEST_ROOT/tracked-target"
prepare_checkout "$TRACKED_TARGET_CHECKOUT"
set +e
(
  cd "$TRACKED_TARGET_CHECKOUT"
  HOME="$HOME_DIR/tracked-target" XDG_CONFIG_HOME="$HOME_DIR/tracked-target/.config" \
    ZDOTDIR="$HOME_DIR/tracked-target" \
    SHELL=/bin/bash \
    PATH="$FAKE_BIN:$PATH" \
    NPM_LOG="$NPM_LOG" \
    FAKE_NPM_FAIL='' \
    ./install.sh --upgrade
) > "$TEST_ROOT/tracked-target.log" 2>&1
tracked_target_status=$?
set -e
if [[ "$tracked_target_status" -ne 0 ]]; then
  echo 'tracked dependency upgrade failed' >&2
  cat "$TEST_ROOT/tracked-target.log" >&2
  exit 1
fi

if [[ "$(git -C "$TRACKED_TARGET_CHECKOUT" rev-parse HEAD)" != "$TRACKED_TARGET_HEAD" ]]; then
  echo 'tracked dependency upgrade did not reach the fetched target commit' >&2
  cat "$TEST_ROOT/tracked-target.log" >&2
  exit 1
fi
if [[ "$(cat "$TRACKED_TARGET_CHECKOUT/node_modules/tracked.txt")" != 'tracked-dependency-v2' ]]; then
  echo 'tracked dependency upgrade did not activate the target tracked dependency' >&2
  exit 1
fi
if [[ "$(cat "$TRACKED_TARGET_CHECKOUT/node_modules/commit")" != "$TRACKED_TARGET_HEAD" ]]; then
  echo 'tracked dependency upgrade did not activate the verified dependency tree' >&2
  exit 1
fi
if [[ "$(cat "$TRACKED_TARGET_CHECKOUT/dist/commit")" != "$TRACKED_TARGET_HEAD" ]]; then
  echo 'tracked dependency upgrade did not activate the verified build' >&2
  exit 1
fi
if [[ "$(cat "$TRACKED_TARGET_CHECKOUT/local-note.txt")" != 'keep-untracked' ]]; then
  echo 'tracked dependency upgrade changed an unrelated untracked file' >&2
  exit 1
fi
if [[ -n "$(git -C "$TRACKED_TARGET_CHECKOUT" status --porcelain --untracked-files=no)" ]]; then
  echo 'tracked dependency upgrade left tracked files dirty' >&2
  git -C "$TRACKED_TARGET_CHECKOUT" status --short >&2
  exit 1
fi

printf 'remote-collision\n' > "$PUBLISHER/collision.txt"
git -C "$PUBLISHER" add collision.txt
git -C "$PUBLISHER" commit --quiet -m untracked-collision-target
git -C "$PUBLISHER" push --quiet origin "$TRACKING_BRANCH"

COLLISION_CHECKOUT="$TEST_ROOT/untracked-collision"
prepare_checkout "$COLLISION_CHECKOUT"
printf 'keep-local-collision\n' > "$COLLISION_CHECKOUT/collision.txt"
COLLISION_ORIGINAL_HEAD="$(git -C "$COLLISION_CHECKOUT" rev-parse HEAD)"
set +e
(
  cd "$COLLISION_CHECKOUT"
  HOME="$HOME_DIR/untracked-collision" XDG_CONFIG_HOME="$HOME_DIR/untracked-collision/.config" \
    ZDOTDIR="$HOME_DIR/untracked-collision" \
    SHELL=/bin/bash \
    PATH="$FAKE_BIN:$PATH" \
    NPM_LOG="$NPM_LOG" \
    FAKE_NPM_FAIL='' \
    ./install.sh --upgrade
) > "$TEST_ROOT/untracked-collision.log" 2>&1
collision_status=$?
set -e
if [[ "$collision_status" -eq 0 ]]; then
  echo 'upgrade unexpectedly overwrote an untracked path added by the target' >&2
  exit 1
fi
if [[ "$(git -C "$COLLISION_CHECKOUT" rev-parse HEAD)" != "$COLLISION_ORIGINAL_HEAD" ]]; then
  echo 'untracked collision moved HEAD before merge rejection' >&2
  cat "$TEST_ROOT/untracked-collision.log" >&2
  exit 1
fi
if [[ "$(cat "$COLLISION_CHECKOUT/collision.txt")" != 'keep-local-collision' ]]; then
  echo 'untracked collision content was overwritten' >&2
  exit 1
fi
if [[ "$(cat "$COLLISION_CHECKOUT/node_modules/commit")" != 'old-dependencies' ]] \
  || [[ "$(cat "$COLLISION_CHECKOUT/dist/commit")" != 'old-build' ]]; then
  echo 'untracked collision changed active runtime artifacts' >&2
  exit 1
fi
if [[ -n "$(git -C "$COLLISION_CHECKOUT" status --porcelain --untracked-files=no)" ]]; then
  echo 'untracked collision left tracked files dirty' >&2
  git -C "$COLLISION_CHECKOUT" status --short >&2
  exit 1
fi

SUCCESS_ZSHRC="$HOME_DIR/success/.zshrc"
if [[ ! -f "$SUCCESS_ZSHRC" ]] \
  || ! grep -Fqx "alias cx='$SUCCESS_CHECKOUT/bin/codex-hud'  # codex-hud alias" "$SUCCESS_ZSHRC"; then
  echo 'successful upgrade did not write the cx alias to the isolated ZDOTDIR' >&2
  cat "$SUCCESS_ZSHRC" 2>/dev/null >&2 || true
  exit 1
fi

install_runs="$(grep -c ' ci --include=dev$' "$NPM_LOG" || true)"
build_runs="$(grep -c ' run build$' "$NPM_LOG" || true)"
if [[ "$install_runs" -ne 9 || "$build_runs" -ne 8 ]]; then
  echo "unexpected staged npm counts: install=$install_runs build=$build_runs" >&2
  cat "$NPM_LOG" >&2
  exit 1
fi

# Interrupted activation must restore both originals even if the latest
# rename was successful. A retry must not leave a nested copy of either tree.
for point in backup/node_modules activate/node_modules backup/dist activate/dist; do
  case_name="interrupted-${point/\//-}"
  checkout="$TEST_ROOT/$case_name"
  git clone --quiet "$REMOTE" "$checkout"
  prepare_checkout "$checkout"
  signal=TERM expected=143
  if [[ "$point" == activate/* ]]; then signal=HUP expected=129; fi
  status=0
  (
    cd "$checkout"
    HOME="$HOME_DIR/$case_name" XDG_CONFIG_HOME="$HOME_DIR/$case_name/.config" \
      ZDOTDIR="$HOME_DIR/$case_name" SHELL=/bin/bash PATH="$FAKE_BIN:$PATH" \
      NPM_LOG="$TEST_ROOT/$case_name.npm.log" INTERRUPT_AT="$point" INTERRUPT_SIGNAL="$signal" \
      ./install.sh --upgrade
  ) > "$TEST_ROOT/$case_name.log" 2>&1 || status=$?
  if [[ "$status" != "$expected" ]]; then
    echo "expected status $expected after $signal at $point, got $status" >&2
    cat "$TEST_ROOT/$case_name.log" >&2
    exit 1
  fi
  [[ "$(cat "$checkout/dist/commit")" == old-build ]]
  [[ "$(cat "$checkout/node_modules/commit")" == old-dependencies ]]
  [[ "$(cat "$checkout/node_modules/tracked.txt")" == tracked-dependency-v2 ]]
  [[ ! -e "$checkout/node_modules/node_modules" && ! -e "$checkout/dist/dist" ]]
  [[ -z "$(find "$checkout/.cache" -name '.codex-hud-update-*' -print)" ]]
done

# Pause A between swapping its dependencies and activating dist. A second
# upgrade sees a newer upstream. A sync must also wait for that same checkout.
checkout="$TEST_ROOT/concurrent"
git clone --quiet "$REMOTE" "$checkout"
prepare_checkout "$checkout"
gate="$TEST_ROOT/activation"
mkdir "$gate"
run_writer() (
  cd "$checkout"
  export HOME="$HOME_DIR/concurrent" XDG_CONFIG_HOME="$HOME_DIR/concurrent/.config" ZDOTDIR="$HOME_DIR/concurrent" SHELL=/bin/bash
  export PATH="$FAKE_BIN:$PATH" NPM_LOG="$gate/npm.log"
  bash -x ./install.sh "$1"
)
wait_for_writer() {
  local deadline=$((SECONDS + 20))
  until "$@"; do
    (( SECONDS < deadline )) || { echo "Timed out waiting for $*" >&2; return 1; }
    sleep 0.05
  done
}
PAUSE_ACTIVATION="$gate" run_writer --upgrade > "$gate/a.log" 2>&1 &
first_writer=$!
wait_for_writer test -f "$gate/ready"
printf 'newer concurrent target\n' > "$PUBLISHER/version.txt"
git -C "$PUBLISHER" commit --quiet -am newer
git -C "$PUBLISHER" push --quiet origin "$TRACKING_BRANCH"
run_writer --upgrade > "$gate/b.log" 2>&1 &
second_writer=$!
run_writer --sync > "$gate/sync.log" 2>&1 &
sync_writer=$!
for log in "$gate/b.log" "$gate/sync.log"; do
  wait_for_writer grep -Eq '^\++ (flock -x 9|perl -MFcntl=:flock)' "$log"
done
[[ ! -e "$checkout/dist" && "$(wc -l < "$gate/npm.log")" -eq 2 ]]
touch "$gate/release"
for writer in "$first_writer" "$second_writer" "$sync_writer"; do wait "$writer"; done
git -C "$checkout" diff --quiet HEAD -- dist node_modules || {
  echo "Concurrent sync and upgrade modified tracked runtime files" >&2
  git -C "$checkout" diff --name-status HEAD -- dist node_modules >&2
  exit 1
}
newest=$(git -C "$PUBLISHER" rev-parse HEAD)
[[ "$(git -C "$checkout" rev-parse HEAD)" == "$newest" ]]
[[ "$(cat "$checkout/dist/commit")" == "$newest" && "$(cat "$checkout/node_modules/commit")" == "$newest" ]]
[[ ! -e "$checkout/node_modules/node_modules" && ! -e "$checkout/dist/dist" ]]

echo "test-transactional-upgrade: PASS tracking_branch=$TRACKING_BRANCH concurrent_writers=3 interrupted_renames=4 activation_rollback=1 failed_recovery_retains_backup=1 success_target=1 tracked_target=1 untracked_collision_head_unchanged=1 install_runs=$install_runs build_runs=$build_runs"
