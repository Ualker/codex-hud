# The single-key form of list-keys can be empty even for a bound key
# (tmux 3.7c). Installation and removal must agree on the complete command.
# Match the exact bindings installed by the previous split layout. A key
# merely mentioning this checkout may belong to the user.
GUARDED_TOGGLE_COMMAND="test -z '#{@codex_hud_pane}' || tmux if-shell -F -t '#{@codex_hud_pane}' '##{&&:##{==:##{pane_pid},##{@codex_hud_supervisor}},##{==:##{session_id},#{session_id}}}' 'send-keys -t #{@codex_hud_pane} C-t' ''"
HUD_TOGGLE_COMMAND="if test '#{&&:#{window_zoomed_flag},#{?@codex_hud_native,1,0}}' = 1; then tmux display-message -t '#{pane_id}' 'Native HUD active. Use Prefix+N or codex-hud --switch classic.'; else $GUARDED_TOGGLE_COMMAND; fi"
LEGACY_TOGGLE_COMMAND="tmux if-shell -F '#{@codex_hud_pane}' 'send-keys -t #{@codex_hud_pane} C-t' ''"
NATIVE_ACTION="#{q:@codex_hud_root}/bin/codex-hud --switch toggle --target #{pane_id} >/dev/null 2>&1"
NATIVE_FALLBACK="HUD switch blocked. Check the prompt and run codex-hud --switch toggle --dry-run."
LEGACY_NATIVE_COMMAND="test #{?@codex_hud_root,1,0} = 0 || PATH=#{q:@codex_hud_path} $NATIVE_ACTION || tmux display-message -t #{pane_id} '$NATIVE_FALLBACK'"
HUD_NATIVE_COMMAND="test #{?@codex_hud_root,1,0} = 1 && ! PATH=#{q:@codex_hud_path} CODEX_HUD_SWITCH_KEY=1 $NATIVE_ACTION"
HUD_NATIVE_NOTICE="display-message -d 4500 '#{?@codex_hud_switch_notice,#{@codex_hud_switch_notice},$NATIVE_FALLBACK}' ; set-option -qu @codex_hud_switch_notice"

PANEL_GUARD='#{&&:#{==:#{@codex_hud_layout},native},#{&&:#{==:#{pane_id},#{@codex_hud_main_pane}},#{&&:#{==:#{pane_pid},#{@codex_hud_main_pid}},#{?@codex_hud_channel,1,0}}}}'
PANEL_MISSING="display-message 'Open the panel from the managed Codex pane. Check codex-hud --doctor if unavailable.'"
panel_command() {
    # display-popup does not expand formats in shell-command or -e. Ask
    # tmux to expand once, quote each dynamic word for its command parser,
    # then execute the popup as argv (no shell or project rc file).
    local view=overview unset_args="" key client='#{client_pid}:#{client_created}'
    if [[ $# -gt 1 ]]; then client="$2"; fi
    [[ "$1" != S ]] || view=current
    for key in "${CMUX_ISOLATED_VARS[@]}"; do unset_args+=" -u $key"; done
    printf '%s' "display-popup -E -w 94% -h 78% /usr/bin/env$unset_args #{q:@codex_hud_node} #{q:@codex_hud_root}/dist/panel/client.js $view #{pane_id} #{q:@codex_hud_channel}${client:+ $client}"
}

hud_binding() {
    local key="$1" rows="${2:-}" row command
    local prefix="^bind-key[[:space:]]+(-r[[:space:]]+)?-T[[:space:]]+prefix[[:space:]]+$key[[:space:]]+(.+)$"
    if [[ $# == 1 ]]; then rows=$(tmux -u list-keys -T prefix 2>/dev/null) || return 1; fi
    while IFS= read -r row; do
        [[ "$row" =~ $prefix ]] || continue
        command="$key:${BASH_REMATCH[2]}"
        if [[ -n "${BASH_REMATCH[1]}" ]]; then
            echo user
        else
            case "$command" in
                "$key:if-shell -F \"$PANEL_GUARD\" \"run-shell -C '$(panel_command "$key")'\" \"$PANEL_MISSING\"") echo hud ;;
                "$key:if-shell -F \"$PANEL_GUARD\" \"run-shell -C '$(panel_command "$key" "")'\" \"$PANEL_MISSING\"") echo legacy ;;
                "H:run-shell \"$HUD_TOGGLE_COMMAND\""|"N:if-shell -b \"$HUD_NATIVE_COMMAND\" \"$HUD_NATIVE_NOTICE\"") echo legacy ;;
                "H:run-shell \"$LEGACY_TOGGLE_COMMAND\""|"H:run-shell \"$GUARDED_TOGGLE_COMMAND\""|\
                "N:run-shell -b \"$LEGACY_NATIVE_COMMAND\"") echo legacy ;;
                *) echo user ;;
            esac
        fi
        return
    done <<< "$rows"
    echo free
}

# An independently installed full-view shortcut is user-owned. Recognize
# only its popup command for the footer hint. Never replace or unbind it.
has_statusline_viewer() {
    local prefix='^bind-key[[:space:]]+-T[[:space:]]+prefix[[:space:]]+S[[:space:]]+run-shell -C "display-popup -E -w [0-9]+% -h [0-9]+% (-T \\"[^"\\]*\\" )?'
    local suffix='\\"/[^"\\]*bin/codex-statusline --watch --pane #\{pane_id\}\\""$'
    local rows="${1:-}"
    if [[ $# == 0 ]]; then rows=$(tmux -u list-keys -T prefix 2>/dev/null) || return 1; fi
    grep -Eq "$prefix$suffix" <<< "$rows"
}

# Show a shortcut only if this tmux server actually routes the key.
save_panel_keys() {
    local target="$1" keys="" rows id="" root prefix viewer=0
    if [[ "${2:-}" == refresh ]]; then
        # A reattach may select a legacy session or another checkout. Only
        # update this installation's live main pane, even if focus moved.
        rows=$(tmux -u display-message -p -t "$target" '#{session_id}|#{@codex_hud_main_pane}|#{prefix}|#{@codex_hud_root}') || return 1
        IFS='|' read -r id target prefix root <<< "$rows"
        [[ "$id" =~ ^\$[0-9]+$ && "$target" =~ ^%[0-9]+$ && "$root" -ef "$HUD_DIR" ]] || return 0
    else
        prefix=$(tmux display-message -p -t "$target" '#{prefix}') || return 1
    fi
    if rows=$(tmux -u list-keys -T prefix 2>/dev/null); then
        if has_statusline_viewer "$rows"; then viewer=1; fi
        if [[ "$prefix" == C-b ]]; then
            if [[ "$(hud_binding H "$rows")" == hud ]]; then keys+=H; fi
            if [[ "$(hud_binding S "$rows")" == hud || "$viewer" == 1 ]]; then keys+=S; fi
        fi
    else
        viewer=1
    fi
    if [[ -n "$id" ]]; then
        tmux if-shell -F -t "$target" "#{&&:#{==:#{session_id},$id},#{&&:#{==:#{@codex_hud_unmanaged},},$PANEL_GUARD}}" \
            "set-option -q -t '$target' @codex_hud_keys '${keys:--}' ; set-option -q -t '$target' @codex_hud_external_viewer $viewer"
    else
        tmux set-option -q -t "$target" @codex_hud_keys "${keys:--}"
        tmux set-option -q -t "$target" @codex_hud_external_viewer "$viewer"
    fi
}

install_panel_bindings() {
    local policy="$1" key state rows
    [[ "$policy" != 0 ]] || return 0
    rows=$(tmux -u list-keys -T prefix 2>/dev/null) || return 1
    for key in H S; do
        state=$(hud_binding "$key" "$rows") || return 1
        case "$state" in
            hud) continue ;;
            user) [[ "$policy" == 1 && "$key" == H ]] || continue ;;
            free) [[ "$policy" != reload ]] || continue ;;
        esac
        tmux bind-key -T prefix "$key" if-shell -F "$PANEL_GUARD" "run-shell -C '$(panel_command "$key")'" "$PANEL_MISSING" || return 1
    done
    if [[ "$(hud_binding N "$rows")" == legacy ]]; then
        tmux unbind-key -T prefix N || return 1
    fi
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

# Format an exact tmux session target (`=NAME:`) so a vanished session never
# redirects option/hook/pane lookups to a unique prefix match on another session.
exact_session_target() {
    local session="$1"
    if [[ "$session" == \$* || "$session" == =*: ]]; then
        printf '%s\n' "$session"
    elif [[ "$session" == =* ]]; then
        printf '%s:\n' "$session"
    else
        printf '=%s:\n' "$session"
    fi
}

# Recover the entrypoint from the wrapper's final "bash <renderer>" or the
# older "node <index>" command. Tokenize quoted/escaped words so checkout paths
# containing non-ASCII characters or " bash " are parsed unambiguously.
hud_checkout_from_command() {
    local command word="" entry suffix="" fields
    command=$(hud_command_text "$1") || return 1
    case "$command" in
        'cd '*' && exec env '*CODEX_HUD_MAIN_PANE=*|'bash '*|'node '*|'exec bash '*|'exec node '*) ;;
        *) return 1 ;;
    esac
    if [[ "$#" -gt 2 ]]; then
        fields=$(hud_command_fields "$command") || return 1
        [[ "$fields" == *" CODEX_HUD_MAIN_PANE=$2 "* || "$fields" == *" CODEX_HUD_MAIN_PANE='$2' "* ]] || return 1
        [[ "$fields" == *" CODEX_HUD_TMUX_SESSION=$3 "* || "$fields" == *" CODEX_HUD_TMUX_SESSION='$3' "* ]] || return 1
    fi
    # Walk shell words from left to right without eval. Once we pass the
    # launcher preamble (`cd ... &&`, `exec`, `env`, `-u VAR`, `KEY=VAL`), the
    # runner word (`bash` or `node`) is immediately followed by the exact
    # entrypoint argument — even if that path contains ` bash ` or spaces.
    local rest="$command" token next_is_u=0 expecting_entry="" i len ch in_sq in_dq in_ansi esc
    if [[ "$rest" == 'cd '*' && '* ]]; then
        rest="${rest#* && }"
    fi
    while [[ -n "$rest" ]]; do
        rest="${rest#"${rest%%[![:space:]]*}"}"
        [[ -n "$rest" ]] || break
        len=${#rest}
        i=0; in_sq=0; in_dq=0; in_ansi=0; esc=0
        while (( i < len )); do
            ch="${rest:i:1}"
            if (( esc )); then
                esc=0
            elif (( in_ansi )); then
                if [[ "$ch" == '\' ]]; then esc=1
                elif [[ "$ch" == "'" ]]; then in_ansi=0; fi
            elif (( in_sq )); then
                [[ "$ch" == "'" ]] && in_sq=0
            elif (( in_dq )); then
                if [[ "$ch" == '\' ]]; then esc=1
                elif [[ "$ch" == '"' ]]; then in_dq=0; fi
            else
                if [[ "$ch" == '\' ]]; then esc=1
                elif [[ "$ch" == '$' && "${rest:i+1:1}" == "'" ]]; then in_ansi=1; i=$((i + 1))
                elif [[ "$ch" == "'" ]]; then in_sq=1
                elif [[ "$ch" == '"' ]]; then in_dq=1
                elif [[ "$ch" == [[:space:]] ]]; then break
                fi
            fi
            i=$((i + 1))
        done
        token="${rest:0:i}"
        rest="${rest:i}"
        if [[ -n "$expecting_entry" ]]; then
            word="$token"
            suffix="$expecting_entry"
            break
        fi
        if (( next_is_u )); then
            next_is_u=0
            continue
        fi
        case "$token" in
            exec|env) continue ;;
            -u) next_is_u=1; continue ;;
            [A-Za-z_]*=*|\$\'[A-Za-z_]*=*\'|\'[A-Za-z_]*=*\'|\"[A-Za-z_]*=*\") continue ;;
            bash) expecting_entry=/bin/codex-hud-renderer ;;
            node) expecting_entry=/dist/index.js ;;
            *) return 1 ;;
        esac
    done
    [[ -n "$word" && -n "$suffix" ]] || return 1
    entry=$(hud_command_path "$word") || return 1
    [[ "$entry" == /*"$suffix" ]] || return 1
    printf '%s\n' "${entry%$suffix}"
}

# POSIX single-quote a word for /bin/sh (dash, bash, zsh) without Bash-only $'...'.
posix_shell_quote() {
    local value="$1"
    printf "'"
    while [[ "$value" == *"'"* ]]; do
        printf '%s%s' "${value%%\'*}" "'\\''"
        value="${value#*\'}"
    done
    printf "%s'" "$value"
}

resize_hook_command() {
    local shell_cmd
    shell_cmd="$(posix_shell_quote "$1") $(posix_shell_quote "$2") $(posix_shell_quote "$3")"
    shell_cmd="${shell_cmd//\\/\\\\}"
    shell_cmd="${shell_cmd//\"/\\\"}"
    shell_cmd="${shell_cmd//\$/\\\$}"
    # Double `#` so tmux format expansion inside run-shell "..." cannot
    # interpret `#P`, `#T`, or `#(...)` present in a path or session name.
    shell_cmd="${shell_cmd//#/##}"
    printf 'run-shell "%s"' "$shell_cmd"
}

# Match hooks written by older wrappers using Bash printf %q during uninstall.
legacy_resize_hook_command() {
    local shell_cmd ansi="$'" escaped_ansi="\\$'"
    printf -v shell_cmd '%q ' "$1" "$2" "$3"
    shell_cmd="${shell_cmd//\\/\\\\}"
    shell_cmd="${shell_cmd//\"/\\\"}"
    shell_cmd="${shell_cmd//\$/\\\$}"
    shell_cmd=${shell_cmd//"$escaped_ansi"/$ansi}
    printf 'run-shell "%s"' "$shell_cmd"
}

# Only compare complete generated commands. A user hook that mentions the
# same helper can perform other work and must keep its slot.
remove_resize_hooks() {
    local session="$1" root="$2" reason hook command legacy_c legacy_utf8 rows slot previous target
    # Only legacy hook cleanup needs locale-dependent printf %q. Probe once
    # per uninstall, including on older macOS without C.UTF-8.
    if [[ -z "${HUD_UTF8_LOCALE:-}" ]]; then
        local available candidate
        available=$(locale -a 2>/dev/null || true)
        HUD_UTF8_LOCALE=C.UTF-8
        for candidate in C.UTF-8 C.utf8 en_US.UTF-8 en_US.utf8 UTF-8; do
            if [[ $'\n'"$available"$'\n' == *$'\n'"$candidate"$'\n'* ]]; then
                HUD_UTF8_LOCALE="$candidate"
                break
            fi
        done
    fi
    target=$(exact_session_target "$session")
    for reason in client-resized pane-resized; do
        hook="$reason"
        [[ "$reason" != pane-resized ]] || hook=after-resize-pane
        command=$(resize_hook_command "$root/bin/codex-hud-resize" "$session" "$reason") || return 1
        legacy_c=$(LC_ALL=C; legacy_resize_hook_command "$root/bin/codex-hud-resize" "$session" "$reason") || return 1
        legacy_utf8=$(LC_ALL="$HUD_UTF8_LOCALE"; legacy_resize_hook_command "$root/bin/codex-hud-resize" "$session" "$reason") || return 1
        rows=$(LC_ALL="$HUD_UTF8_LOCALE" tmux show-hooks -t "$target" "$hook" 2>/dev/null) || continue
        while read -r slot previous; do
            [[ "$slot" =~ \[([0-9]+)\]$ ]] || continue
            if [[ "$previous" == "$command" || "$previous" == "$legacy_c" || "$previous" == "$legacy_utf8" ]]; then
                tmux set-hook -u -t "$target" "$slot" || return 1
            fi
        done <<< "$rows"
    done
}
