#!/usr/bin/env bash
# Exercise the wrapper's own attach command on a private control-mode client.
start_attached_wrapper() {
    local real_tmux input="$TMUX_DIR/client-input" log="$TMUX_DIR/client.log"
    real_tmux=$(command -v tmux)
    cat > "$FAKE_BIN_DIR/tmux" <<'EOF'
#!/bin/sh
if [ "$1" = attach-session ]; then exec "$HUD_TEST_TMUX" -C "$@"; fi
exec "$HUD_TEST_TMUX" "$@"
EOF
    chmod +x "$FAKE_BIN_DIR/tmux"
    mkfifo "$input"
    exec 8<>"$input"
    env -u TMUX TMUX_TMPDIR="$TMUX_DIR" PATH="$FAKE_BIN_DIR:$PATH" \
        HUD_TEST_TMUX="$real_tmux" CODEX_HUD_HEIGHT=5 CODEX_HUD_HEIGHT_AUTO=0 \
        "$ROOT_DIR/bin/codex-hud" --new-session <&8 >"$log" 2>&1 &
    local launcher=$!
    for _ in $(seq 1 200); do
        hud_session=$(env -u TMUX TMUX_TMPDIR="$TMUX_DIR" tmux list-sessions \
            -F '#{session_name} #{session_attached}' | awk '/^codex-hud-.* 1$/ {print $1; exit}')
        [[ -z "$hud_session" ]] || return 0
        kill -0 "$launcher" 2>/dev/null || break
        sleep 0.05
    done
    echo "Expected a new attached HUD session" >&2
    cat "$log" >&2
    return 1
}
