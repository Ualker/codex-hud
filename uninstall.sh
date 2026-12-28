#!/usr/bin/env bash
#
# uninstall.sh - Uninstall codex-hud and restore original configuration
#

set -e

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
CYAN='\033[0;36m'
BOLD='\033[1m'
NC='\033[0m'

# Get the directory where this script is located (follows symlinks when invoked via symlink)
_src="${BASH_SOURCE[0]}"
if [[ -L "$_src" ]]; then
    while [[ -L "$_src" ]]; do
        _dir="$(cd -P "$(dirname "$_src")" && pwd)"
        _tgt="$(readlink "$_src")"
        case "$_tgt" in /*) _src="$_tgt" ;; *) _src="$_dir/$_tgt" ;; esac
    done
    SCRIPT_DIR="$(cd -P "$(dirname "$_src")" && pwd)"
else
    SCRIPT_DIR="$(cd "$(dirname "$_src")" && pwd)"
fi
unset _src _dir _tgt
source "$SCRIPT_DIR/scripts/shell-rc.sh"
source "$SCRIPT_DIR/scripts/build-lock.sh"
WRAPPER_PATH="$SCRIPT_DIR/bin/codex-hud"
INSTALL_CMD_PATH="$SCRIPT_DIR/bin/codex-hud-install"
SYNC_CMD_PATH="$SCRIPT_DIR/bin/codex-hud-sync"
UPGRADE_CMD_PATH="$SCRIPT_DIR/bin/codex-hud-upgrade"
UNINSTALL_CMD_PATH="$SCRIPT_DIR/bin/codex-hud-uninstall"
BACKUP_FILE="$HOME/.codex-hud-backup-aliases"
MARKER="# codex-hud alias"

# Print functions
error() { printf '%bError:%b %s\n' "$RED" "$NC" "$1" >&2; exit 1; }
warn() { printf '%bWarning:%b %s\n' "$YELLOW" "$NC" "$1" >&2; }
info() { printf '%b✓%b %s\n' "$GREEN" "$NC" "$1"; }
step() { printf '%b==>%b %s\n' "$BLUE" "$NC" "$1"; }
header() { printf '\n%b%b%s%b\n\n' "$BOLD" "$CYAN" "$1" "$NC"; }

show_help() {
    cat << EOF
Codex HUD uninstaller

Usage:
  ./uninstall.sh        Remove aliases and stop owned HUD observers (keep Codex running)
  ./uninstall.sh --help Show this help message

Quick command wrapper:
  ./bin/codex-hud-uninstall
EOF
}

# Detect user's shell without failing on empty $SHELL under set -e
detect_shell() {
    local shell_name
    shell_name=$(basename "${SHELL:-}" 2>/dev/null || true)
    printf '%s\n' "$shell_name"
}

# Get zsh rc file location (respects ZDOTDIR when set)
get_zsh_rc_file() {
    if [[ -n "${ZDOTDIR:-}" ]]; then
        if [[ ! -d "$ZDOTDIR" ]]; then
            error "ZDOTDIR is set but does not exist: $ZDOTDIR"
        fi
        local rc_file="$ZDOTDIR/.zshrc"
        if [[ -e "$rc_file" ]] && [[ ! -w "$rc_file" ]]; then
            error "ZDOTDIR is set but rc file is not writable: $rc_file"
        fi
        echo "$rc_file"
        return 0
    fi
    echo "$HOME/.zshrc"
}

# Get the RC file for a given shell
get_rc_file() {
    local shell_name="$1"
    case "$shell_name" in
        bash)
            if [[ -f "$HOME/.bashrc" ]]; then
                echo "$HOME/.bashrc"
            elif [[ -f "$HOME/.bash_profile" ]]; then
                echo "$HOME/.bash_profile"
            else
                echo "$HOME/.bashrc"
            fi
            ;;
        zsh)
            get_zsh_rc_file
            ;;
        fish)
            printf '%s\n' "${XDG_CONFIG_HOME:-$HOME/.config}/fish/config.fish"
            ;;
        *)
            echo ""
            ;;
    esac
}

remove_alias() {
    local path="$1" shell_name="$2" rc
    [[ -f "$path" ]] || return 0
    rc=$(resolve_rc_path "$path") || return 1
    rewrite_managed_aliases "$rc" "$shell_name"
}

# Retire only this checkout's publications. Never signal the foreground CLI.
kill_sessions() {
    command -v tmux >/dev/null 2>&1 || return 0
    source "$SCRIPT_DIR/bin/lib/cmux.sh"
    source "$SCRIPT_DIR/bin/lib/tmux-session.sh"
    local session hud main command owner actual pane_session id state cleanup key guard result target panes layout proof stopped_id stopped_main
    while IFS= read -r session; do
        [[ -n "$session" ]] || continue
        hud=$(tmux show-option -t "$session" -qv @codex_hud_pane 2>/dev/null || true)
        main=$(tmux show-option -t "$session" -qv @codex_hud_main_pane 2>/dev/null || true)
        [[ "$main" =~ ^%[0-9]+$ && "$hud" != "$main" ]] || continue
        layout=$(tmux show-option -t "$session" -qv @codex_hud_layout 2>/dev/null || true)
        [[ "$hud" =~ ^%[0-9]+$ || ( -z "$hud" && "$layout" == native ) ]] || continue
        id=$(tmux display-message -p -t "=$session:" '#{session_id}') || continue
        [[ "$id" =~ ^\$[0-9]+$ ]] || continue
        owner=$(LC_ALL=C.UTF-8 tmux show-option -t "$session" -qv @codex_hud_root 2>/dev/null || true)
        pane_session=$(tmux display-message -p -t "$main" '#{session_name}' 2>/dev/null || true)
        [[ "$pane_session" == "$session" ]] || continue
        # Keep the original session name and user shell. An already closed
        # split must not be recreated automatically after uninstall, either.
        guard="#{&&:#{==:#{session_id},$id},#{==:#{@codex_hud_main_pane},$main}}"
        guard="#{&&:$guard,#{==:#{@codex_hud_pane},$hud}}"
        cleanup="set-option -q -t '$id' @codex_hud_unmanaged 1"
        if [[ -z "$hud" ]]; then
            [[ "$owner" -ef "$SCRIPT_DIR" ]] || continue
            if ! proof=$(node "$SCRIPT_DIR/dist/observer/control.js" stop "$session"); then
                warn "Keeping $session. Could not confirm its observer stopped."
                continue
            fi
            read -r stopped_id stopped_main state <<< "$proof"
            [[ "$stopped_id" == "$id" && "$stopped_main" == "$main" && "$state" =~ ^[1-9][0-9]*$ ]] || continue
            target="$main"
            guard="#{&&:$guard,#{==:#{pane_pid},$state}}"
            guard="#{&&:$guard,#{==:#{@codex_hud_layout},native}}"
            guard="#{&&:$guard,#{==:#{@codex_hud_supervisor},}}"
            guard="#{&&:$guard,#{==:#{@codex_hud_channel},}}"
        else
            pane_session=$(tmux display-message -p -t "$hud" '#{session_name}' 2>/dev/null || true)
        fi
        if [[ -n "$hud" && -z "$pane_session" && "$owner" -ef "$SCRIPT_DIR" ]]; then
            panes=$(tmux list-panes -a -F '#{pane_id}') || continue
            if grep -Fxq "$hud" <<< "$panes"; then continue; fi
            target="$main"
            actual="$SCRIPT_DIR"
        elif [[ -n "$hud" ]]; then
            [[ "$pane_session" == "$session" ]] || continue
            # A root marker alone cannot authorize killing a reused pane.
            state=$(tmux display-message -p -t "$hud" '#{?pane_dead,dead,#{pane_pid}}') || continue
            [[ "$state" == dead || "$state" =~ ^[1-9][0-9]*$ ]] || continue
            command=$(LC_ALL=C.UTF-8 tmux display-message -p -t "$hud" '#{pane_start_command}') || continue
            target="$hud"
            guard="#{&&:$guard,#{==:#{?pane_dead,dead,#{pane_pid}},$state}}"
            actual=$(hud_checkout_from_command "$command") || actual=""
            if [[ "$actual" -ef "$SCRIPT_DIR" ]]; then
                cleanup+="; kill-pane -t '$hud'"
            elif [[ "$owner" -ef "$SCRIPT_DIR" ]]; then
                # A reused %ID can now host a shell or another application.
                # Retire this checkout's registration without touching the
                # process. A live foreign installation still owns its HUD.
                if [[ -n "$actual" && -x "$actual/bin/codex-hud" ]]; then
                    warn "Keeping $session. Its HUD belongs to another installation."
                    continue
                fi
                actual="$SCRIPT_DIR"
            else
                continue
            fi
        fi
        while read -r key _; do
            [[ "$key" =~ ^@codex_hud_[a-z0-9_]+$ && "$key" != @codex_hud_unmanaged ]] || continue
            cleanup+="; set-option -qu -t '$id' $key"
        done < <(tmux show-options -t "$id")
        result=$(tmux if-shell -F -t "$target" "$guard" "$cleanup; display-message -p stopped" '') || continue
        if [[ "$result" != stopped ]]; then
            warn "Registration changed during uninstall in $session. Check the session before retrying."
            continue
        fi
        if [[ -z "$hud" ]]; then
            info "Stopped HUD observer, preserved main pane $main"
            continue
        fi
        remove_resize_hooks "$session" "$actual"
        if [[ -n "$owner" && ! "$owner" -ef "$SCRIPT_DIR" ]]; then
            remove_resize_hooks "$session" "$owner"
        fi
        info "Removed HUD registration for $hud; preserved main pane $main"
    done < <(tmux list-sessions -F '#{session_name}' 2>/dev/null || true)
    # Other checkouts may still depend on the shared binding.
    if ! tmux list-panes -a -F '#{@codex_hud_pane}#{@codex_hud_main_pane}' 2>/dev/null | grep -q '%'; then
        local key
        for key in H S N; do
            case "$(hud_binding "$key")" in
                hud|legacy) tmux unbind-key -T prefix "$key" 2>/dev/null || true ;;
            esac
        done
    fi
}

restore_backup() {
    restore_rc_aliases
    if [[ -f "$BACKUP_FILE" ]]; then
        warn "Legacy alias backup has no source paths; preserved for manual recovery: $BACKUP_FILE"
    fi
}

unconfigure_shells() {
    local zsh_rc path
    zsh_rc=$(get_zsh_rc_file)
    remove_alias "$HOME/.bashrc" bash
    # A later user change may have selected a different login file.
    for path in "$HOME/.bash_profile" "$HOME/.bash_login" "$HOME/.profile"; do
        remove_alias "$path" bash-login
    done
    if [[ -f "$HOME/.bash_profile" ]] && ! grep -Eq '^alias .*  # codex-hud alias$' "$HOME/.bash_profile"; then
        migrate_bash_login
    fi
    remove_alias "$zsh_rc" zsh
    local fish_rc="${XDG_CONFIG_HOME:-$HOME/.config}/fish/config.fish"
    remove_alias "$fish_rc" fish
    if [[ "$fish_rc" != "$HOME/.config/fish/config.fish" ]]; then
        remove_alias "$HOME/.config/fish/config.fish" fish
    fi
    restore_backup
}

# Main uninstall
main() {
    header "Codex HUD Uninstaller"
    
    # Detect shell
    local shell_name
    shell_name=$(detect_shell)
    step "Detected shell: $shell_name"
    
    # Get RC file
    local rc_file
    rc_file=$(get_rc_file "$shell_name")
    
    # Stop observers before removing aliases.
    kill_sessions
    
    with_shell_config_lock unconfigure_shells

    header "Uninstall Complete! 🧹"
    echo "The codex-hud alias has been removed."
    echo ""
    echo "To complete the uninstall, either:"
    echo "  1. Open a new terminal, or"
    echo -e "  2. Run: ${CYAN}source $rc_file${NC}"
    echo ""
    echo "The 'codex' command will now use the original Codex CLI."
    
    if [[ -f "$BACKUP_FILE" ]]; then
        echo ""
        echo "Note: Your original codex alias was backed up to:"
        echo -e "  ${CYAN}$BACKUP_FILE${NC}"
        echo ""
        echo "To restore it manually, copy the alias from that file to your shell config."
    fi
    
    echo ""
    echo "The MCP registration, if present, is kept for running Codex clients."
    echo "After they exit, verify that codex mcp get codex-hud points to this checkout:"
    printf '  %s\n' "$SCRIPT_DIR"
    echo "Only then run codex mcp remove codex-hud before deleting the checkout."
}

case "${1:-}" in
    --help|-h)
        show_help
        exit 0
        ;;
esac

# Run main
main "$@"
