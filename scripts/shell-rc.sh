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


# Each record carries its original resolved path; never concatenate shell dialects.
backup_rc_aliases() (
    umask 077
    local rc_path="$1" aliases="$2" entry
    mkdir -p "$BACKUP_FILE.d" || return 1
    entry=$(mktemp -d "$BACKUP_FILE.d/rc.XXXXXX") || return 1
    printf '%s\n' "$rc_path" > "$entry/path" || return 1
    printf '%s' "$aliases" > "$entry/aliases" || return 1
    printf '%s\n' "$WRAPPER_PATH" > "$entry/owner" || return 1
)

restore_rc_aliases() {
    [[ -d "$BACKUP_FILE.d" ]] || return 0
    local entry rc_path temp_file alias_line alias_name conflict owner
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
        # A newer checkout may already own this file if its install was
        # interrupted after replacing the aliases and before claiming backups.
        if grep -Eq '^alias .*  # codex-hud alias$' "$rc_path"; then continue; fi
        temp_file=$(prepare_rc_temp "$rc_path") || return 1
        conflict=0
        while IFS= read -r alias_line || [[ -n "$alias_line" ]]; do
            [[ -n "$alias_line" ]] || continue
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
            warn "Preserved newer aliases in $rc_path; original backup retained: $entry"
        else
            rm -f "$entry/path" "$entry/aliases" "$entry/owner"
            rmdir "$entry"
            info "Restored aliases to $rc_path"
        fi
    done
    rmdir "$BACKUP_FILE.d" 2>/dev/null || true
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

write_aliases() {
    local rc_file="$1" shell_name="$2"
    local separator="=" name target body owner
    if [[ "$shell_name" == bash-login ]]; then
        printf -v owner '%q' "$WRAPPER_PATH"
        printf 'if [ -n "${BASH_VERSION:-}" ] && ! alias codex-hud >/dev/null 2>&1; then  %s login %s\n' "$MARKER" "$owner" >> "$rc_file" || return 1
    fi
    [[ "$shell_name" != "fish" ]] || separator=" "
    for name in codex-hud codex cx codex-resume codex-hud-install codex-hud-sync codex-hud-upgrade codex-hud-uninstall; do
        case "$name" in
            codex-hud-install) target="$INSTALL_CMD_PATH" ;;
            codex-hud-sync) target="$SYNC_CMD_PATH" ;;
            codex-hud-upgrade) target="$UPGRADE_CMD_PATH" ;;
            codex-hud-uninstall) target="$UNINSTALL_CMD_PATH" ;;
            *) target="$WRAPPER_PATH" ;;
        esac
        body="$target"
        if [[ "$target" == *[!a-zA-Z0-9_./-]* ]]; then
            body=$(alias_literal "$target" "$shell_name") || return 1
        fi
        [[ "$name" != "codex-resume" ]] || body+=" resume"
        printf 'alias %s%s%s  %s\n' "$name" "$separator" "$(alias_literal "$body" "$shell_name")" "$MARKER" >> "$rc_file" || return 1
    done
    if [[ "$shell_name" == bash-login ]]; then
        printf 'fi  %s login %s\n' "$MARKER" "$owner" >> "$rc_file" || return 1
    fi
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
    definitions=$(mktemp) || exit 1
    trap 'rm -f "$definitions" "${temp:-}"' EXIT
    write_aliases "$definitions" "$shell_name" || exit 1
    temp=$(prepare_rc_temp "$rc") || exit 1
    local status=0
    awk -v operation="$operation" '
        NR == FNR {
            owned[$0] = 1
            template[++n] = $0
            line = $0
            if (sub(/[[:space:]]+# codex-hud alias$/, "", line)) owned[line] = 1
            next
        }
        function emit(    i) {
            if (operation != "install" || inserted) return
            for (i=1; i<=n; i++) print template[i]
            inserted = 1
        }
        {
            line = $0
            aliasline = line ~ /^alias (codex-hud|codex|cx|codex-resume|codex-hud-install|codex-hud-sync|codex-hud-upgrade|codex-hud-uninstall)(=| )/
            if (pending) {
                if (aliasline && (operation != "remove" || line in owned)) { emit(); legacy = 1; matched = 1 }
                else print pending
                pending = ""
            }
            if (line ~ /^[[:space:]]*# codex-hud alias[[:space:]]*$/) { pending = line; next }
            if (line in owned || (operation != "remove" && ((legacy && aliasline) ||
                (aliasline && line ~ /[[:space:]]+# codex-hud alias[[:space:]]*$/) ||
                line ~ /^(if \[ -n .*; then|fi)  # codex-hud alias login /))) { emit(); matched = 1; next }
            legacy = 0
            print
        }
        END { if (pending) print pending; emit(); if (operation != "install" && !matched) exit 3 }
    ' "$definitions" "$rc" > "$temp" || status=$?
    [[ "$status" != 3 ]] || exit 0
    [[ "$status" == 0 ]] || exit 1
    if ! cmp -s "$rc" "$temp"; then
        replace_rc_file "$rc" "$temp" || exit 1
        if [[ "$operation" == remove ]] && ! grep -Eq '^alias .*  # codex-hud alias$' "$rc"; then
            claim_alias_backups "$rc" || exit 1
        fi
    fi
)
