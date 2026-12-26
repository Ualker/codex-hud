# Sourced by bin/codex-hud; uses its path and reporting helpers.
# Run environment diagnostics
self_check() {
    local failures=0

    echo "Codex HUD self-check"
    echo ""

    if [[ -n "${ZDOTDIR:-}" ]] && [[ ! -d "$ZDOTDIR" ]]; then
        warn "ZDOTDIR is set but does not exist: $ZDOTDIR"
        failures=$((failures + 1))
    fi

    local codex_path
    codex_path=$(command -v codex 2>/dev/null || true)
    if [[ -n "$codex_path" ]]; then
        info "codex: $codex_path"
        if [[ "$codex_path" -ef "$SCRIPT_DIR/codex-hud" ]]; then
            warn "codex resolves to codex-hud wrapper; fix alias to the real codex CLI."
            failures=$((failures + 1))
        fi
    else
        warn "codex CLI not found in PATH"
        failures=$((failures + 1))
    fi

    if command_exists node; then
        info "node $(node --version)"
        if ! node_version_supported; then
            warn "Node.js 20.19+ is required by chokidar 5."
            failures=$((failures + 1))
        fi
        if ! node "$HUD_DIR/scripts/sqlite-backend.mjs"; then
            failures=$((failures + 1))
        fi
    else
        warn "node not found in PATH"
        failures=$((failures + 1))
    fi

    if command_exists tmux; then
        local pane_index version query_flags=()
        # -N (tmux 3.2+) also tells managed clients not to start a server.
        if version=$(tmux -N -V 2>/dev/null); then
            query_flags=(-N)
        elif ! version=$(tmux -V 2>/dev/null); then
            version=unknown
        fi
        info "tmux $version"
        # An installed tmux may have no server until the first HUD starts.
        if pane_index=$(LC_ALL=C tmux "${query_flags[@]}" show-options -gqv pane-base-index 2>&1); then
            if [[ -n "$pane_index" && "$pane_index" != "0" ]]; then
                info "tmux pane-base-index=$pane_index (supported)"
            fi
        else
            case "$pane_index" in
                *"no server running"*|*"No such file or directory"*|*"Connection refused"*) ;;
                *) warn "Unable to read tmux options: $pane_index"; failures=$((failures + 1)) ;;
            esac
        fi
    else
        warn "tmux not found in PATH"
        failures=$((failures + 1))
    fi

    local rc_file expected_alias
    source "$HUD_DIR/scripts/shell-rc.sh"
    rc_file=$(get_shell_rc_file)
    if [[ -z "$rc_file" ]]; then
        warn "Unable to determine shell rc file for: $SHELL"
        failures=$((failures + 1))
    elif [[ ! -f "$rc_file" ]]; then
        warn "RC file not found: $rc_file"
        failures=$((failures + 1))
    elif expected_alias=$(managed_alias_line codex-hud "$SCRIPT_DIR/codex-hud" "${SHELL##*/}" "$ALIAS_MARKER") &&
         grep -Fxq -- "$expected_alias" "$rc_file"; then
        info "Managed codex-hud alias points to this checkout in $rc_file"
    else
        warn "Managed codex-hud alias is missing or targets another checkout in $rc_file. Run codex-hud-sync from this checkout."
        failures=$((failures + 1))
    fi

    # Not a failure: the hook is optional. But with it unset the states that
    # need a human (approval, a failed turn, a hit limit) stay on the pane
    # only, and a user working in another tmux window never hears of them.
    if [[ -n "${CODEX_HUD_NOTIFY_CMD:-}" ]]; then
        info "Notify hook configured (CODEX_HUD_NOTIFY_CMD)"
    else
        info "Notify hook not configured: set CODEX_HUD_NOTIFY_CMD to be paged for approval / failed-turn / limit events (see --help)"
    fi

    source "$HUD_DIR/scripts/build-lock.sh"
    if [[ ! -f "$HUD_DIR/dist/index.js" ]]; then
        warn "HUD build output not found: $HUD_DIR/dist/index.js"
        failures=$((failures + 1))
    elif ! command_exists node; then
        warn "Cannot check HUD build output without Node.js."
    elif runtime_needs_build "$HUD_DIR"; then
        warn "HUD build output is stale. Run codex-hud --reload."
        failures=$((failures + 1))
    else
        info "HUD build output is current"
    fi

    if command_exists node; then
        if [[ -f "$HUD_DIR/dist/doctor.js" ]]; then
            # The path checker returns the number of distinct errors it printed.
            # Guard against signal/crash exit codes (>= 126) inflating the count.
            local doc_status=0
            node "$HUD_DIR/dist/doctor.js" --text-paths || doc_status=$?
            if (( doc_status >= 126 )); then
                warn "HUD path/runtime check terminated abnormally (exit $doc_status)."
                failures=$((failures + 1))
            elif (( doc_status > 0 )); then
                failures=$((failures + doc_status))
            fi
        else
            warn "Cannot check Codex data directories and HUD log until built: npm run build"
            failures=$((failures + 1))
        fi
    fi

    if [[ "$failures" -gt 0 ]]; then
        warn "Self-check found $failures issue(s)."
        exit 1
    fi

    info "Self-check passed."
}
