#!/usr/bin/env bash
# Executed only after tmux has attached. End in the original CLI process so
# foreground identity, the working directory and shell recovery stay intact.
set -eu
cli="$1"
node="$2"
mode="$3"
shift 3
root=$(cd -P "$(dirname "$0")/../.." && pwd)
source "$root/scripts/build-lock.sh"
args=()
if [[ "$mode" == shared ]]; then
    # The daemon is per Codex home. Serialize first registration and build
    # changes. Only the MCP definition is persistent, never the UI preference.
    mkdir -p "$root/.cache"
    if with_file_lock "$root/.cache/statusline.lock" "$node" "$root/dist/statusline/manage.js" launch "$cli"; then
        args+=(--remote unix://)
    else
        echo 'Codex HUD: using the embedded provider for this invocation.' >&2
        mode=embedded
    fi
fi
case "$mode" in
    external)
        tmux set-option -t "$TMUX_PANE" @codex_hud_provider external
        exec "$cli" "$@" ;;
    embedded|no-daemon)
        export CODEX_HUD_PANEL_KEYS
        CODEX_HUD_PANEL_KEYS=$(tmux show-option -qv -t "$TMUX_PANE" @codex_hud_keys)
        override=$("$node" "$root/dist/statusline/registration.js" --popup)
        if [[ "$mode" != no-daemon ]]; then args+=(--no-daemon); fi
        args+=(-c "$override")
        mode=embedded ;;
    shared) ;;
    *) exit 2 ;;
esac
tmux set-option -t "$TMUX_PANE" @codex_hud_provider "$mode"
exec "$cli" "${args[@]}" -c 'tui.alternate_screen="always"' \
    -c 'tui.status_line_provider={server="codex-hud",tool="statusline"}' "$@"
