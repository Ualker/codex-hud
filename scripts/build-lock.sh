# Serialize writers to this checkout. Keep the lock file in place so queued
# processes and new arrivals always open the same inode.
with_build_lock() (
    local checkout="$1"
    shift
    mkdir -p "$checkout/.cache" || exit 1
    exec 9>>"$checkout/.cache/build.lock" || exit 1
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
