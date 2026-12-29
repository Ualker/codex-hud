# Serialize checkout builds or shell configuration writes on their named lock.
# Retain its inode so queued processes and new arrivals synchronize together.
with_file_lock() (
    local lock="$1" child="" status=0
    shift
    (umask 077; : >> "$lock") || exit 1
    exec 9>>"$lock" || exit 1
    if command -v flock >/dev/null 2>&1; then
        flock -x 9 || exit 1
    else
        # macOS ships Perl with the same flock(2) operation. The shared open
        # file description stays locked in this shell after Perl exits.
        perl -MFcntl=:flock -e 'flock(STDIN, LOCK_EX) or die "build lock: $!\n"' <&9 || exit 1
    fi
    # Forward termination signals to the transaction subshell and wait for its
    # cleanup to complete before releasing fd 9, so a queued writer can never
    # enter mid-rollback. Close fd 9 in the subshell so children cannot retain it.
    forward_lock_signal() {
        local sig="$1" code="$2"
        trap '' INT TERM HUP
        if [[ -n "$child" ]]; then
            kill "-$sig" "$child" 2>/dev/null || true
            wait "$child" 2>/dev/null || true
        fi
        exit "$code"
    }
    trap 'forward_lock_signal INT 130' INT
    trap 'forward_lock_signal TERM 143' TERM
    trap 'forward_lock_signal HUP 129' HUP
    ( "$@" ) 9>&- <&0 &
    child=$!
    wait "$child" || status=$?
    exit "$status"
)

# A current build can be used before Node or the installer has created .cache.
with_checkout_lock() {
    local checkout="$1" name="$2"
    shift 2
    mkdir -p "$checkout/.cache" && with_file_lock "$checkout/.cache/$name.lock" "$@"
}

directory_identity() {
    stat -c '%d:%i' "$1/." 2>/dev/null || stat -f '%d:%i' "$1/."
}

dependency_tree_identity() {
    local files=("$1/node_modules/.")
    [[ ! -f "$1/node_modules/.package-lock.json" ]] || files+=("$1/node_modules/.package-lock.json")
    stat -c '%d:%i:%s:%Y' "${files[@]}" 2>/dev/null || stat -f '%d:%i:%z:%m' "${files[@]}"
}

# The stamp goes through the same activation and rollback as node_modules.
record_dependency_inputs() {
    local root="$1" stamp="${2:-$1/node_modules/.codex-hud-inputs}" mode="${3:-record}"
    mkdir -p "$stamp" &&
        cp "$root/package.json" "$root/package-lock.json" "$stamp/" &&
        node "$root/scripts/runtime-dependencies.mjs" "$root" "$mode" "${4:-}" > "$stamp/required"
}

runtime_dependencies_present() {
    local root="$1" stamp="$1/node_modules/.codex-hud-inputs" file identity
    [[ -d "$root/node_modules" ]] || return 1
    if ! cmp -s "$root/package.json" "$stamp/package.json"; then
        stamp="$root/.cache/legacy-dependency-inputs"
        if [[ ! -f "$stamp/identity" ]] &&
            { [[ -d "$root/.cache" && ! -w "$root/.cache" ]] || [[ ! -d "$root/.cache" && ! -w "$root" ]]; }; then
            # A read-only pre-stamp installation can still launch its existing build.
            node "$root/scripts/runtime-dependencies.mjs" "$root" verify > /dev/null
            return
        fi
        [[ -f "$stamp/identity" ]] || return 1
        identity=$(<"$stamp/identity")
        [[ "$(dependency_tree_identity "$root")" == "$identity" ]] || return 1
        cmp -s "$root/package.json" "$stamp/package.json" || return 1
    fi
    cmp -s "$root/package-lock.json" "$stamp/package-lock.json" &&
        [[ -f "$stamp/required" ]] || return 1
    while IFS= read -r -d '' file; do
        [[ -f "$root/$file" ]] || return 1
    done < "$stamp/required"
}

# A pre-stamp install or one built before a package script changed may
# already have the exact dependencies. Prove this once under the lock,
# without writing through a node_modules symlink shared by other checkouts.
adopt_legacy_dependencies() (
    local root="$1" stamp="$1/.cache/legacy-dependency-inputs" temp identity
    local prior="$1/node_modules/.codex-hud-inputs"
    [[ -d "$root/node_modules" ]] || return 1
    identity=$(dependency_tree_identity "$root") || return 1
    if [[ -f "$stamp/identity" && "$(<"$stamp/identity")" == "$identity" ]]; then
        prior="$stamp"
    fi
    if [[ -d "$prior" ]]; then
        # Missing files with unchanged inputs still require ci. When the HUD
        # version changed, verify the entire lock apart from its two release fields.
        if cmp -s "$root/package.json" "$prior/package.json"; then return 1; fi
    else
        prior=""
    fi
    temp=$(mktemp -d "$root/.cache/.legacy-inputs.XXXXXX") || return 1
    trap 'rm -rf "$temp"' EXIT
    record_dependency_inputs "$root" "$temp" verify "$prior" &&
        cmp -s "$root/package.json" "$temp/package.json" &&
        cmp -s "$root/package-lock.json" "$temp/package-lock.json" &&
        [[ "$(dependency_tree_identity "$root")" == "$identity" ]] || return 1
    printf '%s\n' "$identity" > "$temp/identity" &&
        rm -rf "$stamp" && mv "$temp" "$stamp"
)

has_build_inputs() {
    [[ -f "$1/tsconfig.json" || -f "$1/src/index.ts" || -f "$1/dist/.codex-hud-build.json" ]]
}

# Stamps cover package entrypoints. Only loading those entrypoints with the
# selected Node also catches missing internal modules before respawn-pane -k.
verify_renderer_imports() {
    has_build_inputs "$1" || return 0
    node "$1/scripts/runtime-dependencies.mjs" "$1" imports
}

runtime_needs_build() {
    local checkout="$1" namespace
    [[ -f "$checkout/dist/index.js" && -f "$checkout/dist/namespace.js" ]] || return 0
    # A legacy runtime-only distribution has no compiler inputs to rebuild.
    # A source checkout without a manifest is rebuilt once under the lock.
    has_build_inputs "$checkout" || return 1
    if [[ "${2:-}" == namespace ]]; then
        # Reuse the launcher's namespace process for the content check.
        namespace=$(node "$checkout/scripts/build.mjs" check "$checkout" --namespace) || return 0
        if [[ "$namespace" =~ ^[a-f0-9]{16}$ ]]; then DATA_NAMESPACE="$namespace"; fi
        return 1
    fi
    ! node "$checkout/scripts/build.mjs" check "$checkout" >/dev/null
}
