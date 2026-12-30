# cmux session environment isolation and hook routing helpers.
# Single source of truth for cmux secret and bootstrap variables.
CMUX_SECRET_VARS=(CMUX_SOCKET_CAPABILITY CMUX_SOCKET_PASSWORD)
CMUX_ISOLATED_VARS=(CMUX_SOCKET_CAPABILITY CMUX_SOCKET_PASSWORD CMUX_LAUNCH_CREDENTIAL CMUX_TUI_SHELL_STATE CMUX_TUI_AGENT_SHIMS CLAUDE_CODE_PLUGIN_DIRS CMUX_TUI_HOOK CMUX_SESSION_OUTER_ZSH CMUX_SESSION_PLAN)

CMUX_CLEAN_ENV=(env)
for _cmux_name in "${CMUX_ISOLATED_VARS[@]}"; do
    CMUX_CLEAN_ENV+=(-u "$_cmux_name")
done
unset _cmux_name

prepare_cmux_codex_hook_router() {
    [[ -n "${CMUX_SURFACE_ID:-}" && "${CMUX_CODEX_HOOKS_DISABLED:-}" != "1" ]] || return 0

    local hook_router="${CMUX_CODEX_HOOK_ROUTER:-}"
    [[ -n "$hook_router" && -x "$hook_router" && ! "$hook_router" -ef "$SCRIPT_DIR/codex-hud" ]] || return 0

    # Make every cmux wrapper invocation pass through the user-owned inject
    # guard, even when the launching shell still carries the app-bundled CLI.
    # Preserve one explicit real CLI so the router cannot recurse into itself.
    local current_bundled_cli="${CMUX_BUNDLED_CLI_PATH:-}"
    local current_real_cli="${CMUX_LIVE_TMUX_CONTEXT_REAL_CLI:-}"
    if [[ -z "$current_real_cli" || "$current_real_cli" -ef "$hook_router" || ! -x "$current_real_cli" ]]; then
        if [[ -n "$current_bundled_cli" && ! "$current_bundled_cli" -ef "$hook_router" && -x "$current_bundled_cli" ]]; then
            current_real_cli="$current_bundled_cli"
        elif [[ -x "/Applications/cmux.app/Contents/Resources/bin/cmux" ]]; then
            current_real_cli="/Applications/cmux.app/Contents/Resources/bin/cmux"
        fi
    fi
    if [[ -n "$current_real_cli" && ! "$current_real_cli" -ef "$hook_router" ]]; then
        export CMUX_LIVE_TMUX_CONTEXT_REAL_CLI="$current_real_cli"
    fi
    export CMUX_BUNDLED_CLI_PATH="$hook_router"
}

cmux_session_variable() {
    case "$1" in
        CMUX_CODEX_PID|CMUX_CODEX_HOOK_CMUX_BIN|CMUX_AGENT_LAUNCH_*|\
        CMUX_SESSION_OUTER_ZSH|CMUX_SESSION_PLAN|\
        CMUX_LAUNCH_CREDENTIAL|CMUX_TUI_SHELL_STATE|CMUX_TUI_AGENT_SHIMS|CLAUDE_CODE_PLUGIN_DIRS|CMUX_TUI_HOOK|\
        CMUX_SOCKET_CAPABILITY|CMUX_SOCKET_PASSWORD) return 1 ;;
        *) return 0 ;;
    esac
}

cmux_preserve_global_variable() {
    case "$1" in
        CMUX_*_HOOKS_DISABLED|CMUX_CLAUDE_INTEGRATION_DISABLED|\
        CMUX_SOCKET_CAPABILITY|CMUX_SOCKET_PASSWORD) return 0 ;;
        *) return 1 ;;
    esac
}

tmux_config_quote() {
    local value="$1"
    value="${value//\\/\\\\}"
    value="${value//\"/\\\"}"
    value="${value//\$/\\\$}"
    if [[ "$value" == \~* ]]; then
        value="\\$value"
    fi
    printf '"%s"' "$value"
}

# Deliver socket credentials via tmux stdin (source-file -) so secrets never
# appear in process argv (`ps`). Reject values containing CR/LF so they cannot
# inject extra tmux commands into the config stream.
apply_cmux_secret_environment_to_session() {
    local name value config=""
    for name in "${CMUX_SECRET_VARS[@]}"; do
        value="${!name:-}"
        if [[ -n "$value" ]]; then
            if [[ "$value" == *$'\n'* || "$value" == *$'\r'* ]]; then
                warn "Skipping multiline $name value; single-line credentials are required."
                continue
            fi
            config+="set-environment -t $(tmux_config_quote "$1") ${name} $(tmux_config_quote "$value")"$'\n'
        fi
    done
    if [[ -n "$config" ]]; then
        printf '%s' "$config" | tmux source-file -
    fi
}

# Bind cmux's per-surface context and Codex data roots to this tmux session.
# Existing servers otherwise reuse their own stale global environment.
build_cmux_tmux_environment_args() {
    local name
    CMUX_TMUX_ENV_ARGS=()

    while IFS= read -r name; do
        [[ -n "$name" ]] || continue
        cmux_session_variable "$name" || continue
        CMUX_TMUX_ENV_ARGS+=("-e" "${name}=${!name}")
    done < <(env | sed -n 's/^\(CMUX_[A-Za-z0-9_]*\)=.*/\1/p' | LC_ALL=C sort -u)
    for name in "${CODEX_DATA_ENV_VARS[@]}"; do
        if [[ -n "${!name:-}" ]]; then
            CMUX_TMUX_ENV_ARGS+=("-e" "${name}=${!name}")
        fi
    done
}

tmux_supports_new_session_environment() {
    tmux list-commands 2>/dev/null | grep -Eq '^new-session .*\[-e environment\]'
}

apply_cmux_tmux_environment_to_session() {
    local index
    local entry
    local name

    for ((index = 1; index < ${#CMUX_TMUX_ENV_ARGS[@]}; index += 2)); do
        entry="${CMUX_TMUX_ENV_ARGS[$index]}"
        name="${entry%%=*}"
        tmux set-environment -t "$1" "$name" "${entry#*=}"
    done
}

# Strip secret/bootstrap cmux variables from the launcher environment before
# invoking `tmux new-session`, so a newly started tmux server cannot absorb
# raw credentials into its global environment table.
tmux_new_session_isolated() {
    "${CMUX_CLEAN_ENV[@]}" tmux "$@"
}
