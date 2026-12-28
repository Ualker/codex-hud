#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/fake-tmux/fixture.sh"

export HUD_TEST_REAL_NODE="$(command -v node)"
TEMP_ROOT="$TEST_ROOT/checkout"
mkdir -p "$TEMP_ROOT/bin" "$TEMP_ROOT/src/collectors" "$TEMP_ROOT/dist" "$TEMP_ROOT/node_modules"
cp "$ROOT_DIR/bin/codex-hud" "$ROOT_DIR/bin/codex-hud-observer" "$TEMP_ROOT/bin/"
cp -R "$ROOT_DIR/bin/lib" "$TEMP_ROOT/bin/"
mkdir -p "$TEMP_ROOT/scripts"
cp "$ROOT_DIR/scripts/build-lock.sh" "$ROOT_DIR/scripts/build.mjs" "$ROOT_DIR/scripts/build-identity.mjs" "$ROOT_DIR/scripts/build-identity.d.mts" \
  "$ROOT_DIR/scripts/shell-rc.sh" "$ROOT_DIR/scripts/runtime-dependencies.mjs" "$TEMP_ROOT/scripts/"
cp "$ROOT_DIR/install.sh" "$TEMP_ROOT/"
cp "$ROOT_DIR/package.json" "$TEMP_ROOT/package.json"
cp "$ROOT_DIR/package-lock.json" "$TEMP_ROOT/package-lock.json"
# Exercise adoption of a complete install without the HUD's own stamp.
# Hard-coded package lists can silently miss a new runtime import.
ln -s "$ROOT_DIR"/node_modules/* "$TEMP_ROOT/node_modules/"
if [[ -f "$ROOT_DIR/node_modules/.package-lock.json" ]]; then
  cp "$ROOT_DIR/node_modules/.package-lock.json" "$TEMP_ROOT/node_modules/"
fi
cp "$ROOT_DIR/tsconfig.json" "$TEMP_ROOT/tsconfig.json"
: > "$TEMP_ROOT/src/index.ts"
echo "console.log('0123456789abcdef')" > "$TEMP_ROOT/src/namespace.ts"
mkdir -p "$TEMP_ROOT/src/utils"
echo "export const getCodexDataNamespace = () => '0123456789abcdef'" > "$TEMP_ROOT/src/utils/codex-path.ts"
: > "$TEMP_ROOT/src/collectors/session-finder.ts"
(cd "$TEMP_ROOT" && "$HUD_TEST_REAL_NODE" scripts/build.mjs)
touch "$TEMP_ROOT/src/collectors/session-finder.ts"

cat > "$FAKE_BIN_DIR/node" <<'FAKE'
#!/usr/bin/env bash
if [[ "${1:-}" == */dist/namespace.js || "${1:-}" == */scripts/build.mjs ]]; then
  echo "$*" >> "$HUD_TEST_LAUNCH_LOG"
  exec "$HUD_TEST_REAL_NODE" "$@"
fi
if [[ "${1:-}" == */scripts/runtime-dependencies.mjs ]]; then
  exec "$HUD_TEST_REAL_NODE" "$@"
fi
if [[ "${1:-}" == "--version" ]]; then
  echo "v20.19.0"
  exit 0
fi
exit 0
FAKE

npm_log="$TEMP_ROOT/npm.log"
cat > "$FAKE_BIN_DIR/npm" <<FAKE
#!/usr/bin/env bash
echo "npm \$*" >> "$npm_log"
if [[ "\$*" == "run build" ]]; then exec "$HUD_TEST_REAL_NODE" scripts/build.mjs; fi
exit 0
FAKE

chmod +x "$FAKE_BIN_DIR/node" "$FAKE_BIN_DIR/npm"
export HUD_TEST_LAUNCH_LOG="$TEMP_ROOT/launch.log"

"$TEMP_ROOT/bin/codex-hud" >"$TEMP_ROOT/wrapper.log" 2>&1
[[ ! -s "$npm_log" ]] || { echo "unchanged source unexpectedly rebuilt" >&2; exit 1; }
# The first invocation adopted an existing dependency tree under the lock.
# A normal launch now shares one process for both check and namespace.
: > "$HUD_TEST_LAUNCH_LOG"
"$TEMP_ROOT/bin/codex-hud" >"$TEMP_ROOT/wrapper.log" 2>&1
# Bash 3.2 does not reliably apply errexit to a bare [[ ... ]].
if [[ "$(wc -l < "$HUD_TEST_LAUNCH_LOG")" -ne 1 ]]; then
  echo "expected one build and namespace probe on warm launch" >&2
  cat "$HUD_TEST_LAUNCH_LOG" "$TEMP_ROOT/wrapper.log" >&2
  exit 1
fi
grep -q 'build.mjs check .* --namespace' "$HUD_TEST_LAUNCH_LOG"

echo 'export const changed = true;' > "$TEMP_ROOT/src/collectors/session-finder.ts"
touch -r "$TEMP_ROOT/dist/index.js" "$TEMP_ROOT/src/collectors/session-finder.ts"
"$TEMP_ROOT/bin/codex-hud" >"$TEMP_ROOT/wrapper.log" 2>&1

if ! grep -q '^npm run build$' "$npm_log"; then
  echo "expected a rebuild for a changed nested module with an identical timestamp" >&2
  echo "npm log:" >&2
  cat "$npm_log" >&2
  echo "wrapper output:" >&2
  cat "$TEMP_ROOT/wrapper.log" >&2
  exit 1
fi
grep -q 'changed' "$TEMP_ROOT/dist/collectors/session-finder.js"
"$TEMP_ROOT/bin/codex-hud" >"$TEMP_ROOT/wrapper.log" 2>&1
[[ "$(grep -c '^npm run build$' "$npm_log")" == 1 ]] || { echo "expected exactly one rebuild" >&2; exit 1; }

echo "test-wrapper-build-staleness: PASS"
