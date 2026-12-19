# The single-key form of list-keys can be empty even for a bound key
# (tmux 3.7c). Installation and removal must agree on the complete command.
# A pane ID survives respawn. Compare its own live supervisor PID and session
# inside tmux before sending input. Double hashes defer expansion to the target.
HUD_TOGGLE_COMMAND="test -z '#{@codex_hud_pane}' || tmux if-shell -F -t '#{@codex_hud_pane}' '##{&&:##{==:##{pane_pid},##{@codex_hud_supervisor}},##{==:##{session_id},#{session_id}}}' 'send-keys -t #{@codex_hud_pane} C-t' ''"
LEGACY_TOGGLE_COMMAND="tmux if-shell -F '#{@codex_hud_pane}' 'send-keys -t #{@codex_hud_pane} C-t' ''"
hud_toggle_binding() {
    local rows row
    local prefix='^bind-key[[:space:]]+(-r[[:space:]]+)?-T[[:space:]]+prefix[[:space:]]+H[[:space:]]+(.+)$'
    rows=$(tmux list-keys -T prefix 2>/dev/null) || return 1
    while IFS= read -r row; do
        [[ "$row" =~ $prefix ]] || continue
        if [[ -n "${BASH_REMATCH[1]}" ]]; then
            echo user
        elif [[ "${BASH_REMATCH[2]}" == "run-shell \"$HUD_TOGGLE_COMMAND\"" ]]; then
            echo hud
        elif [[ "${BASH_REMATCH[2]}" == "run-shell \"$LEGACY_TOGGLE_COMMAND\"" ]]; then
            echo legacy
        else
            echo user
        fi
        return
    done <<< "$rows"
    echo free
}

# Only migrate our exact older command. A user may have removed or replaced
# the binding while this HUD was running.
upgrade_toggle_binding() {
    [[ "$(hud_toggle_binding)" == legacy ]] || return 0
    tmux bind-key -T prefix H run-shell "$HUD_TOGGLE_COMMAND"
}

# Decode one path emitted by Bash printf %q, never evaluate a pane command.
hud_command_path() {
    local word="$1" entry quote="'" escaped_quote="\\'"
    case "$word" in
        \$\'*\')
            word="${word:2:${#word}-3}"
            word=${word//"$escaped_quote"/$quote}
            printf -v entry '%b' "$word" ;;
        \'*\'|\"*\") entry="${word:1:${#word}-2}" ;;
        /*) IFS= read entry <<< "$word" || return 1 ;;
        *) return 1 ;;
    esac
    [[ "$entry" == /* ]] || return 1
    printf '%s\n' "$entry"
}

hud_command_text() {
    local command="$1"
    # tmux prints the argv prefix separately from the quoted command.
    if [[ "$command" == 'bash -c "cd '* ]]; then
        command="${command#bash -c }"
    fi
    if [[ "$command" == \"*\" ]]; then
        command="${command:1:${#command}-2}"
        command="${command//\\\\/\\}"
        command="${command//\\\$/\$}"
        command="${command//\\\"/\"}"
    fi
    printf '%s\n' "$command"
}

# Bash %q embeds escaped spaces and ANSI-C quoted strings in a single
# argument. Neither can introduce a new env assignment. Never evaluate the
# pane command or print the extracted fields in a diagnostic.
hud_command_fields() {
    local command
    command=$(hud_command_text "$1") || return 1
    LC_ALL=C sed -E "s/\\\\.|[$]'([^'\\\\]|\\\\.)*'/_/g" <<< "$command"
}

hud_command_privacy() {
    local fields
    fields=$(hud_command_fields "$1") || return 1
    if [[ "$fields" == *" CODEX_HUD_HIDE_TITLES=1 "* ]]; then echo 1; else echo 0; fi
}

# Recover the entrypoint from the wrapper's final "bash <renderer>" or the
# older "node <index>" command.
hud_checkout_from_command() {
    local command word entry suffix fields
    command=$(hud_command_text "$1") || return 1
    case "$command" in
        'cd '*' && exec env '*CODEX_HUD_MAIN_PANE=*|'bash '*|'node '*|'exec bash '*|'exec node '*) ;;
        *) return 1 ;;
    esac
    if [[ "$#" -gt 2 ]]; then
        fields=$(hud_command_fields "$command") || return 1
        [[ "$fields" == *" CODEX_HUD_MAIN_PANE=$2 "* || "$fields" == *" CODEX_HUD_MAIN_PANE='$2' "* ]] || return 1
        [[ "$fields" == *" CODEX_HUD_TMUX_SESSION=$3 "* || "$fields" == *" CODEX_HUD_TMUX_SESSION='$3' "* ]] || return 1
        # Replaying the original argv runs its leading cd before the renderer
        # can switch to the saved worktree. Never kill a HUD that cannot start.
        if [[ "$4" == 1 ]]; then
            local launch_dir="${command#cd }"
            launch_dir=$(hud_command_path "${launch_dir%% && exec env *}") || return 1
            (cd -- "$launch_dir") 2>/dev/null || return 1
        fi
    fi
    command=" $command"
    case "$command" in
        *' bash '*'/bin/codex-hud-renderer'*) word="${command##* bash }"; suffix=/bin/codex-hud-renderer ;;
        *' node '*'/dist/index.js'*) word="${command##* node }"; suffix=/dist/index.js ;;
        *) return 1 ;;
    esac
    # Replaying a direct Node command bypasses the renderer's environment
    # isolation. A targeted reload can migrate it when launch metadata exists.
    if [[ "${4:-}" == 1 || "${2:-}" == replay ]]; then
        [[ "$suffix" == /bin/codex-hud-renderer ]] || return 1
    fi
    entry=$(hud_command_path "$word") || return 1
    [[ "$entry" == /*"$suffix" ]] || return 1
    printf '%s\n' "${entry%$suffix}"
}


resize_hook_command() {
    local shell_cmd ansi="$'" escaped_ansi="\\$'"
    printf -v shell_cmd '%q ' "$1" "$2" "$3"
    shell_cmd="${shell_cmd//\\/\\\\}"
    shell_cmd="${shell_cmd//\"/\\\"}"
    shell_cmd="${shell_cmd//\$/\\\$}"
    # tmux expands $NAME, but preserves the dollar in Bash's ANSI-C quotes.
    shell_cmd=${shell_cmd//"$escaped_ansi"/$ansi}
    printf 'run-shell "%s"' "$shell_cmd"
}

# Only compare complete generated commands. A user hook that mentions the
# same helper can perform other work and must keep its slot.
remove_resize_hooks() {
    local session="$1" root="$2" reason hook command alternate rows slot previous
    for reason in client-resized pane-resized; do
        hook="$reason"
        [[ "$reason" != pane-resized ]] || hook=after-resize-pane
        command=$(LC_ALL=C resize_hook_command "$root/bin/codex-hud-resize" "$session" "$reason") || return 1
        alternate=$(LC_ALL=C.UTF-8 resize_hook_command "$root/bin/codex-hud-resize" "$session" "$reason") || return 1
        rows=$(LC_ALL=C.UTF-8 tmux show-hooks -t "$session" "$hook" 2>/dev/null) || continue
        while read -r slot previous; do
            [[ "$slot" =~ \[([0-9]+)\]$ ]] || continue
            if [[ "$previous" == "$command" || "$previous" == "$alternate" ]]; then
                tmux set-hook -u -t "$session" "$slot" || return 1
            fi
        done <<< "$rows"
    done
}
