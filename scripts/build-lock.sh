# Serialize checkout builds or shell configuration writes on their named lock.
# Retain its inode so queued processes and new arrivals synchronize together.
with_file_lock() (
    local lock="$1"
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
    # The parent holds the lock until the transaction's EXIT cleanup finishes.
    # Close it in the subshell so npm and any long-lived children cannot keep it.
    ( "$@" ) 9>&-
)

with_build_lock() {
    local checkout="$1"
    shift
    mkdir -p "$checkout/.cache" && with_file_lock "$checkout/.cache/build.lock" "$@"
}

runtime_dependencies_present() {
    local checkout="$1"
    [[ -d "$checkout/node_modules" ]] || return 1
    # npm writes its hidden lock after a successful install. Also accept valid
    # pre-existing dependency trees without it (including linked installs).
    [[ -f "$checkout/node_modules/.package-lock.json" ]] || node -e '
        const fs = require("node:fs"), path = require("node:path");
        const root = process.argv[1], { dependencies } = require(path.join(root, "package.json"));
        process.exit(Object.keys(dependencies || {}).every(name =>
            fs.existsSync(path.join(root, "node_modules", name, "package.json"))) ? 0 : 1);
    ' "$checkout"
}

runtime_needs_build() {
    local checkout="$1" entry="$1/dist/index.js"
    [[ ! -f "$entry" || ! -f "$checkout/dist/namespace.js" ]] ||
        find "$checkout/src" -type f \( -name '*.ts' -o -name '*.tsx' \) -newer "$entry" -print -quit | grep -q .
}
