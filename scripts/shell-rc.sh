#!/usr/bin/env bash
# Shared by install/uninstall. Rewrite the target of a dotfile symlink while
# preserving its mode/metadata, using an atomic rename on the same filesystem.
resolve_rc_path() {
    local rc_path="$1" link hops=0
    while [[ -L "$rc_path" ]]; do
        hops=$((hops + 1))
        if (( hops > 40 )); then
            echo "Unable to resolve RC symlink: $1" >&2
            return 1
        fi
        link=$(readlink "$rc_path") || return 1
        case "$link" in
            /*) rc_path="$link" ;;
            *) rc_path="$(dirname "$rc_path")/$link" ;;
        esac
    done
    if [[ -e "$rc_path" && ! -f "$rc_path" ]]; then
        echo "RC target is not a regular file: $rc_path" >&2
        return 1
    fi
    printf '%s\n' "$rc_path"
}

prepare_rc_temp() {
    local rc_path="$1" temp_path
    temp_path=$(mktemp "${rc_path}.codex-hud.XXXXXX") || return 1
    if ! cp -p "$rc_path" "$temp_path"; then
        rm -f "$temp_path"
        return 1
    fi
    printf '%s\n' "$temp_path"
}

replace_rc_file() {
    local rc_path="$1" temp_path="$2"
    if cmp -s "$rc_path" "$temp_path"; then
        rm -f "$temp_path"
    elif ! mv -f "$temp_path" "$rc_path"; then
        rm -f "$temp_path"
        return 1
    fi
}


# Backups made by older installers lack source positions. Only restore complete
# declarations; an old first line of a multiline alias cannot be reassembled
# from that record without guessing where its missing continuation belonged.
restore_rc_aliases() {
    [[ -d "$BACKUP_FILE.d" ]] || return 0
    local entry rc_path temp_file alias_line alias_name conflict owner
    local -a syntax_check
    for entry in "$BACKUP_FILE.d"/rc.*; do
        [[ -f "$entry/path" && -f "$entry/aliases" ]] || continue
        IFS= read -r rc_path < "$entry/path" || continue
        if [[ ! -f "$entry/owner" ]]; then
            warn "Alias backup has no verified checkout; retained: $entry"
            continue
        fi
        IFS= read -r owner < "$entry/owner" || continue
        [[ "$owner" == "$WRAPPER_PATH" ]] || continue
        if [[ ! -f "$rc_path" ]]; then
            warn "Original RC file is unavailable; backup retained: $entry"
            continue
        fi
        rc_path=$(resolve_rc_path "$rc_path") || return 1
        if [[ "${1:-}" == preview ]]; then
            info "Would check legacy aliases for conflicts before restoring them to $rc_path"
            continue
        fi
        # A newer checkout may already own this file if its install was
        # interrupted after replacing the aliases and before claiming backups.
        if grep -Eq '^alias .*  # codex-hud alias$' "$rc_path"; then continue; fi
        temp_file=$(prepare_rc_temp "$rc_path") || return 1
        syntax_check=(bash --noprofile --norc -n)
        case "$rc_path" in
            *.fish) if command -v fish >/dev/null; then syntax_check=(fish --no-config -n); fi ;;
            *zshrc) if command -v zsh >/dev/null; then syntax_check=(zsh -fn); fi ;;
        esac
        conflict=0
        while IFS= read -r alias_line || [[ -n "$alias_line" ]]; do
            [[ -n "$alias_line" ]] || continue
            if [[ "$alias_line" == *'\' ]] || ! printf '%s\n' "$alias_line" | env -u BASH_ENV -u ENV "${syntax_check[@]}" 2>/dev/null; then
                warn "Incomplete legacy alias in $entry; retained for recovery with the original RC."
                conflict=1
                continue
            fi
            if grep -Fxq -- "$alias_line" "$temp_file"; then continue; fi
            alias_name=$(printf '%s\n' "$alias_line" | sed -E 's/^alias ([^= ]+).*/\1/')
            if grep -Eq "^alias $alias_name(=| )" "$temp_file"; then
                conflict=1
                continue
            fi
            printf '\n%s\n' "$alias_line" >> "$temp_file" || return 1
        done < "$entry/aliases"
        replace_rc_file "$rc_path" "$temp_file" || return 1
        if [[ "$conflict" == 1 ]]; then
            warn "Some aliases could not be restored to $rc_path; backup retained: $entry"
        else
            rm -f "$entry/path" "$entry/aliases" "$entry/owner"
            rmdir "$entry"
            info "Restored aliases to $rc_path"
        fi
    done
    if [[ "${1:-}" != preview ]]; then rmdir "$BACKUP_FILE.d" 2>/dev/null || true; fi
}

# An alias body is parsed again when invoked. Quote the command path for
# that parse, then quote the whole body when writing the RC assignment.
alias_literal() {
    local value="$1"
    if [[ "$2" == "fish" ]]; then
        value=${value//\\/\\\\}
    fi
    printf "'"
    while [[ "$value" == *"'"* ]]; do
        printf '%s%s' "${value%%\'*}" "'\\''"
        value="${value#*\'}"
    done
    printf "%s'" "$value"
}

# The doctor compares this exact line without sourcing a user's RC file.
managed_alias_line() {
    local name="$1" target="$2" shell_name="$3" marker="$4" separator="=" body="$2"
    [[ "$shell_name" != "fish" ]] || separator=" "
    if [[ "$target" == *[!a-zA-Z0-9_./-]* ]]; then
        body=$(alias_literal "$target" "$shell_name") || return 1
    fi
    [[ "$name" != "codex-resume" ]] || body+=" resume"
    printf 'alias %s%s%s  %s\n' "$name" "$separator" "$(alias_literal "$body" "$shell_name")" "$marker"
}

write_aliases() {
    local shell_name="$1"
    local name target owner
    printf '%s\n' '# >>> codex-hud managed aliases >>>' || return 1
    if [[ "$shell_name" == bash-login ]]; then
        printf -v owner '%q' "$WRAPPER_PATH"
        printf 'if [ -n "${BASH_VERSION:-}" ] && ! alias codex-hud >/dev/null 2>&1; then  %s login %s\n' "$MARKER" "$owner" || return 1
    fi
    for name in codex-hud codex cx codex-resume codex-hud-install codex-hud-sync codex-hud-upgrade codex-hud-uninstall; do
        case "$name" in
            codex-hud-install) target="$INSTALL_CMD_PATH" ;;
            codex-hud-sync) target="$SYNC_CMD_PATH" ;;
            codex-hud-upgrade) target="$UPGRADE_CMD_PATH" ;;
            codex-hud-uninstall) target="$UNINSTALL_CMD_PATH" ;;
            *) target="$WRAPPER_PATH" ;;
        esac
        managed_alias_line "$name" "$target" "$shell_name" "$MARKER" || return 1
    done
    if [[ "$shell_name" == bash-login ]]; then
        printf 'fi  %s login %s\n' "$MARKER" "$owner" || return 1
    fi
    printf '%s\n' '# <<< codex-hud managed aliases <<<'
}

# Backups follow the active installer for this RC. This transfers pre-owner
# records only after its HUD aliases were actually claimed or removed.
claim_alias_backups() {
    local rc="$1" entry path
    for entry in "$BACKUP_FILE.d"/rc.*; do
        [[ -f "$entry/path" && -f "$entry/aliases" ]] || continue
        IFS= read -r path < "$entry/path" || continue
        [[ "$path" == "$rc" ]] || continue
        printf '%s\n' "$WRAPPER_PATH" > "$entry/owner" || return 1
    done
    return 0
}

with_shell_config_lock() {
    with_file_lock "$BACKUP_FILE.lock" "$@"
}

# ZDOTDIR and XDG_CONFIG_HOME need not be present in the uninstalling shell.
# Remember only non-default targets. Each NUL-delimited record contains the
# checkout, shell and physical file. Never source these paths or treat the
# record alone as ownership of an alias. Writers hold the shell config lock.
custom_rc_paths() (
    local operation="$1" file="$BACKUP_FILE.paths" owner shell rc temp changed=0
    local keep=()
    if [[ -e "$file" || -L "$file" ]]; then
        [[ -f "$file" && ! -L "$file" && -O "$file" ]] || error "Invalid HUD shell path file: $file"
        while IFS= read -r -d '' owner || [[ -n "$owner" ]]; do
            IFS= read -r -d '' shell && IFS= read -r -d '' rc &&
                [[ "$owner" == /* && "$rc" == /* && ( "$shell" == zsh || "$shell" == fish ) ]] ||
                error "Invalid HUD shell path record in $file"
            if [[ "$owner" == "$WRAPPER_PATH" ]]; then
                if [[ "$operation" != record ]]; then
                    # A replaced symlink must not redirect an old receipt.
                    if [[ ! -L "$rc" ]]; then remove_alias "$rc" "$shell" || exit 1; fi
                    changed=1
                    continue
                fi
                if [[ "$shell" == "$2" && "$rc" == "$3" ]]; then exit 0; fi
            fi
            keep+=("$owner" "$shell" "$rc")
        done < "$file" || exit 1
    fi
    if [[ "$operation" == record ]]; then
        keep+=("$WRAPPER_PATH" "$2" "$3")
    elif [[ "$operation" == preview || "$changed" == 0 ]]; then
        exit 0
    fi
    if (( ${#keep[@]} == 0 )); then rm -f "$file"; exit; fi
    temp=$(mktemp "$file.XXXXXX") || exit 1
    trap 'rm -f "$temp"' EXIT
    printf '%s\0' "${keep[@]}" > "$temp" && mv -f "$temp" "$file"
)

bash_login_file() {
    local path
    for path in "$HOME/.bash_profile" "$HOME/.bash_login" "$HOME/.profile"; do
        if [[ -f "$path" && -r "$path" ]]; then printf '%s\n' "$path"; return; fi
    done
    # This leaves a future ~/.bash_login or ~/.bash_profile effective.
    printf '%s\n' "$HOME/.profile"
}

# Only undo the exact four-line loader once produced by the installer.
remove_legacy_bash_loader() {
    local rc="$1" temp
    temp=$(prepare_rc_temp "$rc") || return 1
    HUD_BASHRC="$HOME/.bashrc" awk '
        $0 == "# codex-hud: load bashrc" {
            marker = $0; count = 0
            while (count < 3 && (getline item) > 0) saved[++count] = item
            path = "\"" ENVIRON["HUD_BASHRC"] "\""
            if (count == 3 && saved[1] == "if [ -f " path " ]; then" && saved[2] == "  . " path && saved[3] == "fi") next
            print marker
            for (i = 1; i <= count; i++) print saved[i]
            next
        }
        { print }
    ' "$rc" > "$temp" || { rm -f "$temp"; return 1; }
    replace_rc_file "$rc" "$temp"
}

migrate_bash_login() {
    local profile="$HOME/.bash_profile" rc preview
    [[ -f "$profile" ]] && grep -Fxq '# codex-hud: load bashrc' "$profile" || return 0
    if [[ "${1:-}" == preview ]]; then
        info "Would check $profile for the legacy HUD loader"
        return
    fi
    rc=$(resolve_rc_path "$profile") || return 1
    preview=$(prepare_rc_temp "$rc") || return 1
    remove_legacy_bash_loader "$preview" || { rm -f "$preview"; return 1; }
    if cmp -s "$rc" "$preview"; then rm -f "$preview"; return 0; fi
    replace_rc_file "$rc" "$preview" || return 1
    # Reveal a pre-existing lower-priority profile only for entirely generated
    # files. User content, backup aliases and dotfile symlinks take precedence.
    if [[ ! -L "$profile" && ( -f "$HOME/.bash_login" || -f "$HOME/.profile" ) ]]; then
        preview=$(prepare_rc_temp "$rc") || return 1
        rewrite_managed_aliases "$preview" bash-login inspect-legacy || { rm -f "$preview"; return 1; }
        if ! grep -q '[^[:space:]]' "$preview" && ! has_alias_backup_for "$rc"; then
            rm -f "$rc" || { rm -f "$preview"; return 1; }
        fi
        rm -f "$preview"
    fi
}

has_alias_backup_for() {
    local rc="$1" entry path
    for entry in "$BACKUP_FILE.d"/rc.*; do
        [[ -f "$entry/path" ]] || continue
        IFS= read -r path < "$entry/path" || continue
        [[ "$path" == "$rc" ]] && return 0
    done
    return 1
}

# Installing takes over tagged HUD aliases in place. Uninstall compares exact
# alias bodies generated for this checkout, including escaped command paths.
rewrite_managed_aliases() (
    local rc="$1" shell_name="$2" operation="${3:-remove}" definitions temp
    definitions=$(write_aliases "$shell_name") || exit 1
    # Preview runs the same matching logic without creating an RC copy.
    if [[ "$operation" == preview ]]; then
        operation=remove
        temp=/dev/null
    else
        temp=$(prepare_rc_temp "$rc") || exit 1
        trap 'rm -f "$temp"' EXIT
    fi
    local status=0 legacy=0 trailing_lf=1
    if [[ -s "$rc" && -n "$(tail -c 1 "$rc")" ]]; then trailing_lf=0; fi
    if ! grep -Eq '^# >>> codex-hud managed aliases >>>( no-final-newline)?$' "$rc" &&
        grep -Eq '(^[[:space:]]*# codex-hud alias[[:space:]]*$|[[:space:]]+# codex-hud alias$)' "$rc"; then
        legacy=1
    fi
    printf '%s\n' "$definitions" | awk -v operation="$operation" -v legacy="$legacy" -v trailingLF="$trailing_lf" '
        NR == FNR {
            template[++n] = $0
            if ($0 ~ /^# [<>][<>][<>] codex-hud managed aliases/) next
            owned[$0] = 1
            line = $0
            if (sub(/[[:space:]]+# codex-hud alias$/, "", line)) oldOwned[line] = 1
            next
        }
        function put(line) {
            if (wrote) printf "\n"
            printf "%s", line
            wrote = 1
        }
        function emit(noEol,    i) {
            if (operation != "install" || inserted) return
            put(template[1] (noEol ? " no-final-newline" : ""))
            for (i = 2; i <= n; i++) put(template[i])
            inserted = 1
        }
        function aliasLine(line) {
            return line ~ /^alias (codex-hud|codex|cx|codex-resume|codex-hud-install|codex-hud-sync|codex-hud-upgrade|codex-hud-uninstall)(=| )/
        }
        function tagged(line) {
            return (aliasLine(line) && line ~ /[[:space:]]+# codex-hud alias$/) ||
                line ~ /^(if \[ -n .*; then|fi)  # codex-hud alias login /
        }
        function oldGenerated(line) {
            return (line in oldOwned) || (aliasLine(line) &&
                line ~ /\/bin\/codex-hud(-install|-sync|-upgrade|-uninstall| resume)?[\047"]$/)
        }
        $0 == template[1] || $0 == template[1] " no-final-newline" {
            if (inside) exit 2
            inside = 1; count = 0; ours = 0; noEol = ($0 != template[1]); next
        }
        inside {
            if ($0 != template[n]) {
                buffer[++count] = $0
                if ($0 in owned) ours = 1
                next
            }
            if (operation == "remove" && !ours) {
                put(template[1] (noEol ? " no-final-newline" : ""))
                for (i = 1; i <= count; i++) put(buffer[i])
                put(template[n])
            } else {
                emit(noEol); matched = 1
                if (noEol && operation != "install") removedAtEnd = NR
                for (i = 1; i <= count; i++) {
                    # Leave a manually edited alias intact even if other lines
                    # in this block still point at the uninstalling checkout.
                    if (operation == "remove" ? !(buffer[i] in owned) : !tagged(buffer[i])) put(buffer[i])
                }
            }
            inside = 0; next
        }
        {
            line = $0
            if (pending) {
                if (oldGenerated(line) && (operation != "remove" || (line in oldOwned))) {
                    emit(); inOldBlock = 1; matched = 1
                } else put(pending)
                pending = ""
            }
            if (legacy && line ~ /^[[:space:]]*# codex-hud alias[[:space:]]*$/) { pending = line; next }
            if (legacy && ((line in owned) || (line in oldOwned) ||
                (operation != "remove" && (tagged(line) || (inOldBlock && oldGenerated(line)))))) {
                emit(); matched = 1; next
            }
            inOldBlock = 0
            put(line)
        }
        END {
            if (inside) exit 2
            if (pending) put(pending)
            if (operation == "install" && !inserted) {
                emit(wrote && !trailingLF)
                trailingLF = 1
            }
            if (wrote && trailingLF && removedAtEnd != NR) printf "\n"
            if (operation != "install" && !matched) exit 3
        }
    ' - "$rc" > "$temp" || status=$?
    [[ "$status" != 3 ]] || exit 0
    [[ "$status" == 0 ]] || exit 1
    if [[ "${3:-}" == preview ]]; then
        info "Would remove this checkout's managed aliases from $rc"
        exit 0
    fi
    if ! cmp -s "$rc" "$temp"; then
        replace_rc_file "$rc" "$temp" || exit 1
        if [[ "$operation" == remove ]] && ! grep -Eq '^alias .*  # codex-hud alias$' "$rc"; then
            claim_alias_backups "$rc" || exit 1
        fi
    fi
)
