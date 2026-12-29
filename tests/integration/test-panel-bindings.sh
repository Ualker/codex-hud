#!/usr/bin/env bash
# Exercise tmux's canonical list-keys output on both Linux and macOS.
set -euo pipefail
cd "$(dirname "$0")/../.."
root=$(mktemp -d /tmp/hud-map.XXXXXXXX)
unset TMUX TMUX_PANE ZDOTDIR XDG_CONFIG_HOME CODEX_HOME CODEX_SESSIONS_PATH
export TMUX_TMPDIR="$root" HOME="$root" SHELL=/bin/bash
trap 'tmux kill-server 2>/dev/null || :; rm -rf "$root"' EXIT
source bin/lib/common.sh
source bin/lib/cmux.sh
source bin/lib/tmux-session.sh
tmux -f /dev/null new-session -ds lab -x 100 -y 36 'exec sleep 120'
for key in H S N; do tmux unbind-key -T prefix "$key" || :; done
states() { printf '%s %s %s' "$(hud_binding H)" "$(hud_binding S)" "$(hud_binding N)"; }

# Reclaim the previous release's exact commands only. Reload never takes a
# newly freed key when the user has deliberately unbound it.
tmux bind-key -T prefix H run-shell "$HUD_TOGGLE_COMMAND"
tmux bind-key -T prefix N if-shell -b "$HUD_NATIVE_COMMAND" "$HUD_NATIVE_NOTICE"
[[ "$(states)" == 'legacy free legacy' ]]
install_panel_bindings reload
[[ "$(states)" == 'hud free free' ]]
install_panel_bindings auto
[[ "$(states)" == 'hud hud free' ]]
defaults="$(tmux list-keys -T prefix)"
[[ "$defaults" == *'#{client_pid}:#{client_created}'* ]]
tmux bind-key -T prefix H if-shell -F "$PANEL_GUARD" "run-shell -C '$(panel_command H "")'" "$PANEL_MISSING"
[[ "$(states)" == 'legacy hud free' ]]
install_panel_bindings reload
[[ "$(tmux list-keys -T prefix)" == "$defaults" ]]
for h in "$GUARDED_TOGGLE_COMMAND" "$LEGACY_TOGGLE_COMMAND"; do
    tmux bind-key -T prefix H run-shell "$h"
    tmux bind-key -T prefix N run-shell -b "$LEGACY_NATIVE_COMMAND"
    [[ "$(states)" == 'legacy hud legacy' ]]
    install_panel_bindings 0
    [[ "$(states)" == 'legacy hud legacy' ]]
    install_panel_bindings auto
    [[ "$(tmux list-keys -T prefix)" == "$defaults" ]]
done

tmux bind-key -r -T prefix H run-shell "$HUD_TOGGLE_COMMAND"
tmux bind-key -r -T prefix N run-shell -b "$LEGACY_NATIVE_COMMAND"
tmux bind-key -T prefix S display-message 'codex-statusline --watch'
[[ "$(states)" == 'user user user' ]]
! has_statusline_viewer
custom="$(tmux list-keys -T prefix)"
install_panel_bindings auto
install_panel_bindings reload
[[ "$(tmux list-keys -T prefix)" == "$custom" ]]
install_panel_bindings 1
[[ "$(states)" == 'hud user user' ]]
tmux bind-key -T prefix S run-shell -C 'display-popup -E -w 94% -h 78% "/tmp/fixture/bin/codex-statusline --watch --pane #{pane_id}"'
has_statusline_viewer
[[ "$(states)" == 'hud user user' ]]

main=$(tmux display-message -pt lab '#{pane_id}')
pid=$(tmux display-message -pt "$main" '#{pane_pid}')
set_marker() { tmux set-option -t lab "@codex_hud_$1" "$2"; }
guard() { tmux display-message -pt "$1" "$PANEL_GUARD"; }
set_marker main_pane "$main"
set_marker layout native
set_marker channel 0123456789abcdef0123456789abcdef
[[ "$(guard "$main")" == 0 ]]
tmux set-option -p -t "$main" @codex_hud_main_pid "$pid"
[[ "$(guard "$main")" == 1 ]]
# The external viewer still works with a custom prefix. Only the advertised
# Ctrl+b hint should change. No local CLI or provider is started by the stub.
printf '%s\n' '#!/bin/bash' '[[ "$*" == *--popup* ]] || exit 7' 'echo "$CODEX_HUD_PANEL_KEYS"' > "$root/codex"
chmod +x "$root/codex"
for pair in C-a:- C-b:S; do
    tmux set-option -t lab prefix "${pair%:*}"
    keys=$(PATH="$root:$PATH" TMUX_PANE="$main" TMUX="$(tmux display-message -pt lab '#{socket_path},#{pid},0')" \
        CMUX_CODEX_HOOKS_DISABLED=1 bin/codex-hud --native -- --remote)
    [[ "$keys" == "${pair#*:}" ]] || exit 1
done
[[ "$(states)" == 'hud user user' ]]
second=$(tmux split-window -d -t "$main" -P -F '#{pane_id}' -l 8 'exec sleep 120')
[[ "$(guard "$second")" == 0 ]]
tmux set-option -p -t "$main" @codex_hud_main_pid 1
[[ "$(guard "$main")" == 0 ]]

# A hook installed by an already-running split must keep its target and must
# not resize a replacement process, change focus or cancel a user's zoom.
set_marker layout split
set_marker pane "$second"
set_marker height 8
set_marker base_height 6
set_marker auto 0
set_marker height_adaptive 0
tmux set-option -p -t "$second" @codex_hud_supervisor "$(tmux display-message -pt "$second" '#{pane_pid}')"
height() { tmux display-message -pt "$second" '#{pane_height}'; }
resize() { bin/codex-hud-resize lab "$1"; }
resize client-resized
[[ "$(height)" == 6 ]]
set_marker height_adaptive 1
set_marker height_min 4
set_marker height_max 9
set_marker fit_height 13
resize client-resized
[[ "$(height)" == 9 ]]
set_marker fit_height 2
tmux copy-mode -t "$main"
resize client-resized
[[ "$(height)" == 9 ]]
tmux send-keys -t "$main" -X cancel
resize client-resized
[[ "$(height)" == 4 ]]
tmux resize-pane -t "$second" -y 7
resize pane-resized
resize client-resized
[[ "$(height)" == 7 ]]
tmux set-option -u -t lab @codex_hud_manual_height
tmux resize-pane -Z -t "$main"
resize client-resized
[[ "$(tmux display-message -pt "$main" '#{window_zoomed_flag}')" == 1 ]]
tmux resize-pane -Z -t "$main"
tmux set-option -p -t "$second" @codex_hud_supervisor 1
resize client-resized
[[ "$(height)" == 7 ]]
[[ "$(tmux display-message -pt lab '#{pane_id}')" == "$main" ]]

# Uninstall can retire many split sessions. Probe locales once and remove
# only exact generated commands, preserving neighboring user hook slots.
unset HUD_UTF8_LOCALE
locale_calls="$root/locale.calls"
locale() { echo "$*" >> "$locale_calls"; command locale "$@"; }
tmux set-hook -t lab 'client-resized[17]' 'display-message "user hook"'
before=$(tmux show-hooks -t lab client-resized)
old="$root/old checkout"
tmux set-hook -t lab 'client-resized[4]' "$(LC_ALL=C; legacy_resize_hook_command "$old/bin/codex-hud-resize" lab client-resized)"
tmux set-hook -t lab 'client-resized[6]' "$(resize_hook_command "$old/bin/codex-hud-resize" lab client-resized)"
remove_resize_hooks lab "$old"
remove_resize_hooks lab "$old"
[[ "$(cat "$locale_calls")" == "-a" ]] || { echo 'Expected one locale probe during cleanup' >&2; exit 1; }
[[ "$(tmux show-hooks -t lab client-resized)" == "$before" ]] || { echo 'Resize hook cleanup mismatch' >&2; exit 1; }
echo 'test-panel-bindings: PASS (exact migration, personal keys, main pane and installed resize hooks)'
