#!/usr/bin/env bash
# Called only by the main pane, after the first attach. Read and remove the
# hidden handoff in one tmux command queue, then replace this process.
set -eu
unset handoff
handoff=$(tmux show-environment -h -t "$TMUX_PANE" _CODEX_HUD_REMOTE_AUTH \; \
    set-environment -u -t "$TMUX_PANE" _CODEX_HUD_REMOTE_AUTH)
if [[ "$handoff" != _CODEX_HUD_REMOTE_AUTH=?* ]]; then
    echo "Remote authentication was not delivered to the Codex pane." >&2
    exit 1
fi
export "$1=${handoff#*=}"
shift
exec "$@"
