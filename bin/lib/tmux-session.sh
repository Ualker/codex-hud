# Recover the entrypoint from the wrapper's final "bash <renderer>" or the
# older "node <index>" command. Decode tmux's display quoting, then Bash's
# single generated word. Nothing from pane_start_command is executed.
hud_checkout_from_command() {
    local command="$1" word entry suffix quote="'" escaped_quote="\\'"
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
    case "$command" in
        'cd '*' && exec env '*CODEX_HUD_MAIN_PANE=*|'bash '*|'node '*|'exec bash '*|'exec node '*) ;;
        *) return 1 ;;
    esac
    command=" $command"
    case "$command" in
        *' bash '*'/bin/codex-hud-renderer'*) word="${command##* bash }"; suffix=/bin/codex-hud-renderer ;;
        *' node '*'/dist/index.js'*) word="${command##* node }"; suffix=/dist/index.js ;;
        *) return 1 ;;
    esac
    case "$word" in
        \$\'*\')
            word="${word:2:${#word}-3}"
            word=${word//"$escaped_quote"/$quote}
            printf -v entry '%b' "$word" ;;
        \'*\'|\"*\") entry="${word:1:${#word}-2}" ;;
        /*) IFS= read entry <<< "$word" || return 1 ;;
        *) return 1 ;;
    esac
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
