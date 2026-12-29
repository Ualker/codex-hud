# Codex executable selection, argument routing and per-invocation settings.

resolve_codex_cli() {
    if [[ "${CMUX_CODEX_HOOKS_DISABLED:-}" != "1" ]]; then
        prepare_cmux_codex_hook_router
        local cmux_shim="${CMUX_CODEX_WRAPPER_SHIM:-}"
        if [[ -n "$cmux_shim" ]]; then
            if [[ -x "$cmux_shim" && ! "$cmux_shim" -ef "$SCRIPT_DIR/codex-hud" ]]; then
                CODEX_CLI_PATH="$cmux_shim"
                return 0
            fi

            # cmux stores per-surface shims under the macOS temporary directory.
            # A long-lived terminal can retain that path after the file is cleaned,
            # so recover through the stable wrapper instead of silently losing all
            # lifecycle hooks by launching the raw Codex binary.
            local cmux_wrapper=""
            local cmux_candidate=""
            local cmux_wrapper_cli="${CMUX_LIVE_TMUX_CONTEXT_REAL_CLI:-${CMUX_BUNDLED_CLI_PATH:-}}"
            if [[ -n "$cmux_wrapper_cli" ]]; then
                cmux_candidate="$(dirname "$cmux_wrapper_cli")/cmux-codex-wrapper"
                if [[ -x "$cmux_candidate" ]]; then
                    cmux_wrapper="$cmux_candidate"
                fi
            fi

            if [[ -z "$cmux_wrapper" ]]; then
                cmux_candidate="/Applications/cmux.app/Contents/Resources/bin/cmux-codex-wrapper"
                if [[ -x "$cmux_candidate" ]]; then
                    cmux_wrapper="$cmux_candidate"
                fi
            fi

            if [[ -z "$cmux_wrapper" ]]; then
                local cmux_cli
                cmux_cli=$(command -v cmux 2>/dev/null || true)
                if [[ -n "$cmux_cli" ]]; then
                    cmux_candidate="$(dirname "$cmux_cli")/cmux-codex-wrapper"
                    if [[ -x "$cmux_candidate" ]]; then
                        cmux_wrapper="$cmux_candidate"
                    fi
                fi
            fi

            if [[ -n "$cmux_wrapper" ]]; then
                warn "cmux Codex shim is unavailable at $cmux_shim; using stable wrapper: $cmux_wrapper"
                CODEX_CLI_PATH="$cmux_wrapper"
                return 0
            fi

            warn "cmux Codex shim is unavailable at $cmux_shim and no stable cmux-codex-wrapper was found; starting Codex without cmux lifecycle hooks"
        fi
    fi

    local path
    path=$(command -v codex 2>/dev/null || true)
    if [[ -z "$path" ]]; then
        error "codex CLI is not found in PATH.

Install Codex CLI from: https://github.com/openai/codex"
    fi
    if [[ "$path" -ef "$SCRIPT_DIR/codex-hud" ]]; then
        error "codex resolves to codex-hud wrapper. Fix your alias to point to the real codex CLI."
    fi
    CODEX_CLI_PATH="$path"
}

# Both the HUD directory and subcommand scans must skip the same option values.
codex_option_takes_value() {
    case "$1" in
        -c|--config|-p|--profile|-m|--model|-s|--sandbox|-a|--ask-for-approval|-C|--cd|\
        -i|--image|--enable|--disable|--local-provider|--add-dir|--remote|--remote-auth-token-env|--env)
            return 0 ;;
        *) return 1 ;;
    esac
}

# The installed codex alias must preserve stdout and exit status for queries.
# Only the first positional can be a subcommand. After resume/fork, a name
# like "exec" is a session, but a separate --help or -V is still a CLI flag.
# Treat everything after -- as literal, even when it looks like an option.
has_passthrough_command() {
    local positional=0
    while [[ "$#" -gt 0 ]]; do
        if codex_option_takes_value "$1"; then
            [[ "$#" -ge 2 ]] || return 1
            shift 2
            continue
        fi
        case "$1" in
            --) return 1 ;;
            --help|-h|--version|-V) return 0 ;;
            --*=*) codex_option_takes_value "${1%%=*}" || return 1 ;;
            --cloud|--oss|--full-auto|--dangerously-bypass-approvals-and-sandbox|--yolo|--search|--no-alt-screen|\
            --strict-config|--approve-for-me|--dangerously-bypass-hook-trust|--worktree|--no-daemon) ;;
            --last|--all|--include-non-interactive) [[ "$positional" == 1 ]] || return 1 ;;
            -?*) codex_option_takes_value "${1:0:2}" || return 1 ;;
            exec|e|review|login|logout|mcp|plugin|mcp-server|app-server|exec-server|\
            remote-control|app|completion|update|doctor|sandbox|debug|apply|a|\
            archive|delete|unarchive|cloud|features|help|agents|queue|migrate-rollouts|migrate-nfs-db)
                [[ "$positional" == 1 ]] || return 0 ;;
            *) positional=1 ;;
        esac
        shift
    done
    return 1
}

# Read only the options needed to launch the managed session. Preserve the original argv
# and skip values of other options, including prompt-like strings after --.
resolve_launch_options() {
    local opt value
    LAUNCH_CWD="$PWD"
    while [[ "$#" -gt 0 ]]; do
        opt="$1"
        shift
        case "$opt" in
            --remote|--remote=*|--remote-auth-token-env|--remote-auth-token-env=*|--cloud)
                PROVIDER_MODE=external ;;
            --no-daemon) [[ "$PROVIDER_MODE" == external ]] || PROVIDER_MODE=no-daemon ;;
            -p|-p?*|--profile|--profile=*|-c|-c?*|--config|--config=*|--enable|--enable=*|--disable|--disable=*)
                [[ "$PROVIDER_MODE" != shared ]] || PROVIDER_MODE=embedded ;;
        esac
        case "$opt" in
            --) break ;;
            --cd=*|--remote-auth-token-env=*) value="${opt#*=}"; opt="${opt%%=*}" ;;
            -C?*) value="${opt#-C}"; value="${value#=}"; opt=-C ;;
            *)
                codex_option_takes_value "$opt" || continue
                [[ "$#" -gt 0 ]] || error "$opt requires a value"
                value="$1"
                shift
                ;;
        esac
        case "$opt" in
            -C|--cd) LAUNCH_CWD="$value" ;;
            --remote-auth-token-env)
                [[ -z "$REMOTE_AUTH_ENV" ]] || error "Duplicate --remote-auth-token-env"
                [[ "$value" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || error "--remote-auth-token-env requires a variable name"
                REMOTE_AUTH_ENV="$value"
                ;;
        esac
    done
}

# Do not let a new tmux server capture a bearer token in its global environment.
# Passthrough commands keep the caller's environment.
prepare_remote_auth() {
    [[ -n "$REMOTE_AUTH_ENV" ]] || return 0
    case "$REMOTE_AUTH_ENV" in
        HOME|PATH|PWD|SHELL|TMPDIR|TMUX|TMUX_PANE|TMUX_TMPDIR|CODEX_HOME|CODEX_SESSIONS_PATH|\
        CMUX_SOCKET_CAPABILITY|CMUX_SOCKET_PASSWORD|CMUX_LAUNCH_CREDENTIAL|CMUX_TUI_SHELL_STATE|REMOTE_AUTH_ENV|REMOTE_AUTH_VALUE|_CODEX_HUD_REMOTE_AUTH|LAUNCH_CWD)
            error "--remote-auth-token-env requires a dedicated token variable" ;;
    esac
    unset REMOTE_AUTH_VALUE
    # Append a sentinel character so command substitution does not silently
    # strip trailing newlines from the token value before validation.
    local raw_auth
    raw_auth=$(printenv "$REMOTE_AUTH_ENV" && printf 'x') || error "Missing --remote-auth-token-env variable: $REMOTE_AUTH_ENV"
    REMOTE_AUTH_VALUE="${raw_auth%$'\n'x}"
    [[ -n "$REMOTE_AUTH_VALUE" && "$REMOTE_AUTH_VALUE" != *$'\n'* && "$REMOTE_AUTH_VALUE" != *$'\r'* ]] ||
        error "Expected a non-empty single-line --remote-auth-token-env value"
    unset "$REMOTE_AUTH_ENV"
}

# Resolve explicit overrides once, before creating or attaching to a session.
# This also pins account symlinks (including those in a parent directory) and
# keeps --cd from changing the meaning of relative paths. Defaults stay lazy.
resolve_launch_roots() {
    local key value physical
    for key in "${CODEX_DATA_ENV_VARS[@]}"; do
        value="${!key:-}"
        [[ -n "$value" ]] || continue
        [[ "$value" == /* ]] || value="$PWD/$value"
        physical=$(cd -P -- "$value" 2>/dev/null && pwd -P) ||
            error "$key does not exist or is not an accessible directory."
        export "$key=$physical"
    done
}

# Add the native MCP footer only to this interactive invocation. The embedded
# app server shares this pane's controlling tty, including after a resize.
native_statusline() {
    local node_bin override popup="" prefix
    local mode=(--no-daemon)
    if [[ -z "${CODEX_HUD_ICONS+x}" && -n "${CODEX_HUD_DEFAULT_ICONS:-}" ]]; then
        export CODEX_HUD_ICONS="$CODEX_HUD_DEFAULT_ICONS"
    fi
    resolve_launch_roots
    node_bin=$(type -P node) || error "Node.js 20.19+ is required for the native status line."
    node_version_supported || error "Node.js 20.19+ is required for the native status line."
    build_hud
    [[ -f "$HUD_DIR/dist/statusline/server.js" ]] || error "Build the native status line with npm run build."
    # An external viewer remains usable under a custom prefix. Only advertise
    # the literal Ctrl+b shortcut when it reaches that viewer in this pane.
    export CODEX_HUD_PANEL_KEYS=-
    if [[ -n "${TMUX:-}" ]] && has_statusline_viewer; then
        popup=--popup
        if [[ "${TMUX_PANE:-}" =~ ^%[0-9]+$ ]] &&
            prefix=$(tmux display-message -p -t "$TMUX_PANE" '#{prefix}' 2>/dev/null) && [[ "$prefix" == C-b ]]; then
            CODEX_HUD_PANEL_KEYS=S
        fi
    fi
    if [[ "$PROVIDER_MODE" == no-daemon ]]; then mode=(); fi
    override=$("$node_bin" "$HUD_DIR/dist/statusline/registration.js" "$popup") || return 1
    exec "${CMUX_CLEAN_ENV[@]}" \
        "$CODEX_CLI_PATH" "${mode[@]}" -c "$override" -c 'tui.alternate_screen="always"' \
        -c 'tui.status_line_provider={server="codex-hud",tool="statusline"}' "$@"
}
