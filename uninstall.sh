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
  ./uninstall.sh           Remove managed aliases and verified HUDs, keep Codex running
  ./uninstall.sh --dry-run Preview the affected files and HUDs without changing anything
  ./uninstall.sh --help    Show this help message

Quick command wrapper:
  ./bin/codex-hud-uninstall [--dry-run]
EOF
}

remove_alias() {
    local path="$1" shell_name="$2" rc previous
    [[ -f "$path" ]] || return 0
    rc=$(resolve_rc_path "$path") || return 1
    for previous in "${visited[@]}"; do
        if [[ "$rc" -ef "$previous" ]]; then return 0; fi
    done
    visited+=("$rc")
    if grep -Fq -- "$MARKER" "$rc"; then
        rewrite_managed_aliases "$rc" "$shell_name" "$UNINSTALL_MODE"
    else
        [[ "$?" == 1 ]] # No HUD aliases. Do not stage an unrelated file.
    fi
}

# Retire only this checkout's publications. Never signal the foreground CLI.
kill_sessions() {
    command -v tmux >/dev/null 2>&1 || return 0
    local preview=0 socket="${TMUX:-}" retiring="" registrations action=stop
    if [[ "${UNINSTALL_MODE:-}" == preview ]]; then
        preview=1
        action=preview-stop
        # Even list-sessions would create the socket directory on a new host.
        socket="${socket%%,*}"
        [[ -S "${socket:-${TMUX_TMPDIR:-/tmp}/tmux-$UID/default}" ]] || return 0
    fi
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
            if ! proof=$(NODE_DISABLE_COMPILE_CACHE=1 node "$SCRIPT_DIR/dist/observer/control.js" "$action" "$session"); then
                if [[ "$preview" == 1 ]]; then
                    warn "Keeping $session. Could not verify its observer."
                else
                    warn "Keeping $session. Could not confirm its observer stopped."
                fi
                continue
            fi
            read -r stopped_id stopped_main state _ <<< "$proof"
            [[ "$stopped_id" == "$id" && "$stopped_main" == "$main" && "$state" =~ ^[1-9][0-9]*$ ]] || continue
            if [[ "$preview" == 1 ]]; then
                info "Would stop the HUD observer in $session, keeping the main pane $main"
                retiring+=" $id "
                continue
            fi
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
        if [[ "$preview" == 1 ]]; then
            if [[ "$cleanup" == *kill-pane* ]]; then
                info "Would remove the HUD pane $hud in $session, keeping the main pane $main"
            else
                info "Would remove the stale HUD registration in $session, keeping all panes"
            fi
            retiring+=" $id "
            continue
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
    # Other installations may still need the shared keys. If the inventory
    # is unavailable, leave them alone. Preview excludes only the candidates
    # listed above. Actual removal rechecks after stopping the observers.
    registrations=$(tmux list-panes -a -F '#{session_id} #{@codex_hud_pane}#{@codex_hud_main_pane}' 2>/dev/null) || return 0
    while read -r id panes; do
        [[ "$panes" != *%* || "$retiring" == *" $id "* ]] || return 0
    done <<< "$registrations"
    for key in H S N; do
        case "$(hud_binding "$key")" in
            hud|legacy)
                if [[ "$preview" == 1 ]]; then
                    info "Would remove HUD shortcut Prefix+$key if no other HUD needs it"
                else
                    tmux unbind-key -T prefix "$key" 2>/dev/null || true
                fi ;;
        esac
    done
}

unconfigure_shells() {
    local path visited=()
    remove_alias "$HOME/.bashrc" bash
    # A later user change may have selected a different login file.
    for path in "$HOME/.bash_profile" "$HOME/.bash_login" "$HOME/.profile"; do
        remove_alias "$path" bash-login
    done
    if [[ -f "$HOME/.bash_profile" ]] && ! grep -Eq '^alias .*  # codex-hud alias$' "$HOME/.bash_profile"; then
        migrate_bash_login "$UNINSTALL_MODE"
    fi
    # Current and default paths also cover installations predating receipts.
    remove_alias "${ZDOTDIR:-$HOME}/.zshrc" zsh
    remove_alias "$HOME/.zshrc" zsh
    remove_alias "${XDG_CONFIG_HOME:-$HOME/.config}/fish/config.fish" fish
    remove_alias "$HOME/.config/fish/config.fish" fish
    custom_rc_paths "$UNINSTALL_MODE"
    restore_rc_aliases "$UNINSTALL_MODE"
    if [[ -f "$BACKUP_FILE" ]]; then
        warn "Legacy alias backup has no source paths; preserved for manual recovery: $BACKUP_FILE"
    fi
}

main() {
    if [[ "$UNINSTALL_MODE" == preview ]]; then
        header "Codex HUD uninstall preview (dry run)"
        kill_sessions
        unconfigure_shells
        info "No changes made. Codex panes and MCP registration will be kept."
        return
    fi

    header "Codex HUD Uninstaller"
    kill_sessions
    with_shell_config_lock unconfigure_shells

    header "Uninstall Complete! 🧹"
    echo "Open a new terminal to pick up the original aliases."
    echo "Existing shells retain their loaded aliases until restarted."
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

UNINSTALL_MODE=remove
case "$#:${1:-}" in
    0:) ;;
    1:--help|1:-h) show_help; exit 0 ;;
    1:--dry-run) UNINSTALL_MODE=preview ;;
    *) error "Usage: codex-hud-uninstall [--dry-run | --help]" ;;
esac
main
