#!/usr/bin/env bash
#
# install.sh - Install codex-hud with automatic shell alias configuration
#

set -e

# Colors
RED=$'\033[0;31m'
GREEN=$'\033[0;32m'
YELLOW=$'\033[1;33m'
BLUE=$'\033[0;34m'
CYAN=$'\033[0;36m'
BOLD=$'\033[1m'
NC=$'\033[0m'

# Get the directory where this script is located
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/scripts/shell-rc.sh"
source "$SCRIPT_DIR/scripts/build-lock.sh"
WRAPPER_PATH="$SCRIPT_DIR/bin/codex-hud"
INSTALL_CMD_PATH="$SCRIPT_DIR/bin/codex-hud-install"
SYNC_CMD_PATH="$SCRIPT_DIR/bin/codex-hud-sync"
UPGRADE_CMD_PATH="$SCRIPT_DIR/bin/codex-hud-upgrade"
UNINSTALL_CMD_PATH="$SCRIPT_DIR/bin/codex-hud-uninstall"
BACKUP_FILE="$HOME/.codex-hud-backup-aliases"
MARKER="# codex-hud alias"
SOURCE_MARKER="# codex-hud: load bashrc"
MODE="install"
UPGRADE_TRANSACTION_ROOT=""
UPGRADE_WORKTREE=""
UPGRADE_BACKUP_ROOT=""
UPGRADE_ORIGINAL_HEAD=""
UPGRADE_ARTIFACTS_ACTIVATED="0"
UPGRADE_NEW_NODE_MODULES="0"
UPGRADE_NEW_DIST="0"
UPGRADE_HAD_NODE_MODULES="0"
UPGRADE_HAD_DIST="0"

# Print functions
error() { echo -e "${RED}Error:${NC} $1" >&2; exit 1; }
warn() { echo -e "${YELLOW}Warning:${NC} $1" >&2; }
info() { echo -e "${GREEN}[OK]${NC} $1"; }
step() { echo -e "${BLUE}==>${NC} $1"; }
header() { echo -e "\n${BOLD}${CYAN}$1${NC}\n"; }

# Check if a command exists
command_exists() {
    command -v "$1" >/dev/null 2>&1
}

show_help() {
    cat << EOF
Codex HUD installer / sync / upgrade utility

Usage:
  ./install.sh              Install or refresh codex-hud in the current checkout
  ./install.sh --sync       Rebuild and refresh aliases for the current checkout
  ./install.sh --upgrade    Pre-build the tracking branch update, then fast-forward and sync
  ./install.sh --help       Show this help message

Quick command wrappers:
  ./bin/codex-hud-install
  ./bin/codex-hud-sync
  ./bin/codex-hud-upgrade
  ./bin/codex-hud-uninstall

Launch aliases:
  codex, cx, codex-hud, codex-resume
EOF
}

# Detect OS for package manager
detect_os() {
    if [[ "$OSTYPE" == "darwin"* ]]; then
        echo "macos"
    elif [[ -f /etc/debian_version ]]; then
        echo "debian"
    elif [[ -f /etc/redhat-release ]]; then
        echo "redhat"
    elif [[ -f /etc/arch-release ]]; then
        echo "arch"
    elif [[ -f /etc/alpine-release ]]; then
        echo "alpine"
    else
        echo "unknown"
    fi
}

# Install tmux automatically
install_tmux() {
    local os
    os=$(detect_os)
    
    step "Installing tmux..."
    
    case "$os" in
        macos)
            if command_exists brew; then
                brew install tmux
            else
                error "Homebrew not found. Please install Homebrew first: https://brew.sh"
            fi
            ;;
        debian)
            if command_exists sudo; then
                sudo apt-get update && sudo apt-get install -y tmux
            else
                apt-get update && apt-get install -y tmux
            fi
            ;;
        redhat)
            if command_exists sudo; then
                sudo yum install -y tmux || sudo dnf install -y tmux
            else
                yum install -y tmux || dnf install -y tmux
            fi
            ;;
        arch)
            if command_exists sudo; then
                sudo pacman -S --noconfirm tmux
            else
                pacman -S --noconfirm tmux
            fi
            ;;
        alpine)
            if command_exists sudo; then
                sudo apk add tmux
            else
                apk add tmux
            fi
            ;;
        *)
            error "Could not detect OS for automatic tmux installation.

Please install tmux manually:
  Linux (Debian/Ubuntu): sudo apt install tmux
  Linux (RHEL/CentOS):   sudo yum install tmux
  Linux (Arch):          sudo pacman -S tmux
  macOS:                 brew install tmux"
            ;;
    esac
    
    # Verify installation
    if command_exists tmux; then
        info "tmux installed successfully!"
    else
        error "tmux installation failed. Please install manually."
    fi
}

# Check and install dependencies
check_dependencies() {
    step "Checking dependencies..."
    
    # Check Node.js
    if ! command_exists node; then
        error "Node.js is required but not installed.
        
Install Node.js 20.19+ from: https://nodejs.org/"
    fi
    
    if ! node -e '
const [major, minor] = process.versions.node.split(".").map(Number);
process.exit(major > 20 || (major === 20 && minor >= 19) ? 0 : 1);
' >/dev/null 2>&1; then
        error "Node.js 20.19+ is required (found $(node --version))"
    fi
    info "Node.js $(node --version)"
    node "$SCRIPT_DIR/scripts/sqlite-backend.mjs" || error "A working SQLite backend is required for session binding."
    
    # Check npm
    if ! command_exists npm; then
        error "npm is required but not installed."
    fi
    info "npm $(npm --version)"
    
    # Check tmux - offer to install if missing
    if ! command_exists tmux; then
        warn "tmux is not installed."
        echo ""
        read -p "Would you like to install tmux automatically? [Y/n] " -n 1 -r
        echo ""
        if [[ $REPLY =~ ^[Yy]$ ]] || [[ -z $REPLY ]]; then
            install_tmux
        else
            warn "tmux is required for the HUD display. You can install it later."
        fi
    else
        info "tmux $(tmux -V)"
    fi
    
    # Check codex (optional)
    if command_exists codex; then
        info "codex CLI found"
    else
        warn "codex CLI not found in PATH. Install from: https://github.com/openai/codex"
    fi
}

# Detect user's shell
detect_shell() {
    local shell_name
    shell_name=$(basename "$SHELL")
    echo "$shell_name"
}

# Get zsh rc file location (respects ZDOTDIR when set)
get_zsh_rc_file() {
    if [[ -n "${ZDOTDIR:-}" ]]; then
        if [[ ! -d "$ZDOTDIR" ]]; then
            error "ZDOTDIR is set but does not exist: $ZDOTDIR"
        fi
        local rc_file="$ZDOTDIR/.zshrc"
        if [[ -e "$rc_file" ]] && [[ ! -w "$rc_file" ]]; then
            error "ZDOTDIR is set but rc file is not writable: $rc_file"
        fi
        echo "$rc_file"
        return 0
    fi
    echo "$HOME/.zshrc"
}

# Get the RC file for a given shell
get_rc_file() {
    local shell_name="$1"
    case "$shell_name" in
        bash)
            echo "$HOME/.bashrc"
            ;;
        zsh)
            get_zsh_rc_file
            ;;
        fish)
            echo "$HOME/.config/fish/config.fish"
            ;;
        *)
            echo ""
            ;;
    esac
}

# Backup existing codex aliases if present
backup_existing_aliases() {
    local rc_file="$1"
    
    if [[ ! -f "$rc_file" ]]; then
        return 0
    fi
    
    local existing_aliases=""
    local alias_names=(
        "codex-hud"
        "codex"
        "cx"
        "codex-resume"
        "codex-hud-install"
        "codex-hud-sync"
        "codex-hud-upgrade"
        "codex-hud-uninstall"
    )
    local alias_name
    local alias_line
    for alias_name in "${alias_names[@]}"; do
        alias_line=$(grep "^alias ${alias_name}[= ]" "$rc_file" 2>/dev/null | grep -v "$MARKER" || true)
        if [[ -n "$alias_line" ]]; then
            existing_aliases+="$alias_line"$'\n'
        fi
    done
    
    if [[ -n "$existing_aliases" ]]; then
        warn "Found existing codex alias entries in $rc_file"
        backup_rc_aliases "$rc_file" "$existing_aliases" || return 1
        info "Backed up aliases with their original RC path"
        
        local temp_file
        temp_file=$(prepare_rc_temp "$rc_file") || return 1
        awk '!/^alias (codex-hud|codex|cx|codex-resume|codex-hud-install|codex-hud-sync|codex-hud-upgrade|codex-hud-uninstall)[= ]/' "$rc_file" > "$temp_file" || { rm -f "$temp_file"; return 1; }
        replace_rc_file "$rc_file" "$temp_file" || return 1
    fi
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
    local separator="=" name target body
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
}

strip_managed_aliases() {
    local rc_file
    rc_file=$(resolve_rc_path "$1") || return 1
    local replacement_file="${2:-}"
    local temp_file
    temp_file=$(prepare_rc_temp "$rc_file") || return 1

    awk \
        -v replacement="$replacement_file" \
        -v marker="$MARKER" \
        -v wrapper="$WRAPPER_PATH" \
        -v install_cmd="$INSTALL_CMD_PATH" \
        -v sync_cmd="$SYNC_CMD_PATH" \
        -v upgrade_cmd="$UPGRADE_CMD_PATH" \
        -v uninstall_cmd="$UNINSTALL_CMD_PATH" '
        function emit_replacement(    line) {
            if (replacement != "" && !inserted) {
                while ((getline line < replacement) > 0) {
                    print line
                }
                close(replacement)
                inserted = 1
            }
        }
        function managed_alias(line) {
            return line ~ /^alias (codex-hud|codex|cx|codex-resume|codex-hud-install|codex-hud-sync|codex-hud-upgrade|codex-hud-uninstall)(=| )/
        }
        function current_managed_alias(line) {
            return line == "alias codex-hud=\047" wrapper "\047" ||
                line == "alias codex=\047" wrapper "\047" ||
                line == "alias cx=\047" wrapper "\047" ||
                line == "alias codex-resume=\047" wrapper " resume\047" ||
                line == "alias codex-hud-install=\047" install_cmd "\047" ||
                line == "alias codex-hud-sync=\047" sync_cmd "\047" ||
                line == "alias codex-hud-upgrade=\047" upgrade_cmd "\047" ||
                line == "alias codex-hud-uninstall=\047" uninstall_cmd "\047" ||
                line == "alias codex-hud \047" wrapper "\047" ||
                line == "alias codex \047" wrapper "\047" ||
                line == "alias cx \047" wrapper "\047" ||
                line == "alias codex-resume \047" wrapper " resume\047" ||
                line == "alias codex-hud-install \047" install_cmd "\047" ||
                line == "alias codex-hud-sync \047" sync_cmd "\047" ||
                line == "alias codex-hud-upgrade \047" upgrade_cmd "\047" ||
                line == "alias codex-hud-uninstall \047" uninstall_cmd "\047"
        }
        index($0, marker) {
            emit_replacement()
            if ($0 ~ "^[[:space:]]*" marker "[[:space:]]*$") {
                legacy_block = 1
            }
            next
        }
        legacy_block && managed_alias($0) {
            emit_replacement()
            next
        }
        legacy_block {
            legacy_block = 0
        }
        current_managed_alias($0) {
            emit_replacement()
            next
        }
        {
            print
        }
        END {
            if (replacement != "" && !inserted) {
                print ""
                emit_replacement()
            }
        }
    ' "$rc_file" > "$temp_file" || { rm -f "$temp_file"; return 1; }
    replace_rc_file "$rc_file" "$temp_file"
}

# Add our alias to the RC file
add_alias() {
    local rc_file
    rc_file=$(resolve_rc_path "$1") || return 1
    local shell_name="$2"
    
    mkdir -p "$(dirname "$rc_file")"

    # Create RC file if it doesn't exist
    if [[ ! -f "$rc_file" ]]; then
        touch "$rc_file"
    fi
    
    # Back up any user-owned aliases before we rewrite our managed block.
    if ! grep -q "$MARKER" "$rc_file" 2>/dev/null; then
        backup_existing_aliases "$rc_file"
    fi

    # Preserve user overrides after the managed block in every shell, and
    # keep repeated install/sync byte-for-byte stable.
    local replacement_file
    replacement_file=$(mktemp) || return 1
    write_aliases "$replacement_file" "$shell_name" || { rm -f "$replacement_file"; return 1; }
    strip_managed_aliases "$rc_file" "$replacement_file" || { rm -f "$replacement_file"; return 1; }
    rm -f "$replacement_file"

    info "Configured aliases in $rc_file"
}

# Ensure bash login shells load ~/.bashrc
ensure_bashrc_sourced() {
    local bash_profile="$HOME/.bash_profile"
    local bashrc="$HOME/.bashrc"

    if [[ ! -f "$bash_profile" ]]; then
        touch "$bash_profile"
    fi

    if grep -q "$SOURCE_MARKER" "$bash_profile" 2>/dev/null; then
        return 0
    fi

    echo "" >> "$bash_profile"
    echo "$SOURCE_MARKER" >> "$bash_profile"
    echo "if [ -f \"$bashrc\" ]; then" >> "$bash_profile"
    echo "  . \"$bashrc\"" >> "$bash_profile"
    echo "fi" >> "$bash_profile"
}

# Build the project at an explicit checkout path.
build_project_at() {
    local project_dir="$1"
    step "Installing Node.js dependencies..."
    (cd "$project_dir" && npm ci) || return 1
    
    step "Building TypeScript project..."
    (cd "$project_dir" && npm run build) || return 2
    
    info "Build complete"
}

build_project() {
    local status=0
    build_project_at "$SCRIPT_DIR" || status=$?
    case "$status" in
        0) return 0 ;;
        1) error "Failed to install dependencies" ;;
        2) error "Failed to build project" ;;
        *) error "Unexpected build failure" ;;
    esac
}

restore_upgrade_artifact() {
    local name="$1"
    local new_flag="$2"
    local had_flag="$3"
    local destination="$SCRIPT_DIR/$name"
    local backup="$UPGRADE_BACKUP_ROOT/$name"

    if [[ "${!new_flag}" == "1" ]]; then
        rm -rf "$destination" || return 1
        printf -v "$new_flag" '%s' "0"
    fi
    if [[ "${!had_flag}" == "1" ]]; then
        # Never move a backup into an existing directory. A failed restore
        # must remain retryable, including when cleanup runs again on EXIT.
        [[ -e "$backup" || -L "$backup" ]] || return 1
        [[ ! -e "$destination" && ! -L "$destination" ]] || return 1
        mv "$backup" "$destination" || return 1
        printf -v "$had_flag" '%s' "0"
    fi
}

rollback_upgrade_artifacts() {
    if [[ "$UPGRADE_ARTIFACTS_ACTIVATED" == "1" ]]; then
        return 0
    fi
    local status=0
    restore_upgrade_artifact node_modules UPGRADE_NEW_NODE_MODULES UPGRADE_HAD_NODE_MODULES || status=1
    restore_upgrade_artifact dist UPGRADE_NEW_DIST UPGRADE_HAD_DIST || status=1
    return "$status"
}

cleanup_upgrade_transaction() {
    if [[ -z "$UPGRADE_TRANSACTION_ROOT" ]]; then
        return 0
    fi
    if ! rollback_upgrade_artifacts; then
        warn "Runtime recovery is incomplete. Upgrade files retained at: $UPGRADE_TRANSACTION_ROOT"
        warn "Resolve the filesystem error, then restore missing directories before running codex-hud-sync:"
        local name destination backup
        for name in node_modules dist; do
            destination="$SCRIPT_DIR/$name"
            backup="$UPGRADE_BACKUP_ROOT/$name"
            if [[ -e "$backup" || -L "$backup" ]]; then
                printf '  if [ ! -e %q ] && [ ! -L %q ]; then mv %q %q; fi\n' \
                    "$destination" "$destination" "$backup" "$destination" >&2
            fi
        done
        return 1
    fi
    if [[ -n "$UPGRADE_WORKTREE" ]]; then
        git -C "$SCRIPT_DIR" worktree remove --force "$UPGRADE_WORKTREE" >/dev/null 2>&1 || true
    fi
    rm -rf "$UPGRADE_TRANSACTION_ROOT" || return 1
    UPGRADE_TRANSACTION_ROOT=""
    UPGRADE_WORKTREE=""
    UPGRADE_BACKUP_ROOT=""
}

directory_identity() {
    stat -c '%d:%i' "$1" 2>/dev/null || stat -f '%d:%i' "$1"
}

stage_upgrade_artifacts() {
    local target_commit="$1" deps_id dist_id
    if [[ ! -d "$UPGRADE_WORKTREE/node_modules" || ! -d "$UPGRADE_WORKTREE/dist" ]]; then
        return 1
    fi
    deps_id=$(directory_identity "$UPGRADE_WORKTREE/node_modules") || return 1
    dist_id=$(directory_identity "$UPGRADE_WORKTREE/dist") || return 1

    mkdir -p "$UPGRADE_BACKUP_ROOT" || return 1
    if [[ -e "$SCRIPT_DIR/node_modules" ]]; then
        mv "$SCRIPT_DIR/node_modules" "$UPGRADE_BACKUP_ROOT/node_modules" || return 1
        UPGRADE_HAD_NODE_MODULES="1"
    fi
    if ! mv "$UPGRADE_WORKTREE/node_modules" "$SCRIPT_DIR/node_modules"; then
        rollback_upgrade_artifacts
        return 1
    fi
    UPGRADE_NEW_NODE_MODULES="1"

    if [[ -e "$SCRIPT_DIR/dist" ]]; then
        if ! mv "$SCRIPT_DIR/dist" "$UPGRADE_BACKUP_ROOT/dist"; then
            rollback_upgrade_artifacts
            return 1
        fi
        UPGRADE_HAD_DIST="1"
    fi
    if ! mv "$UPGRADE_WORKTREE/dist" "$SCRIPT_DIR/dist"; then
        rollback_upgrade_artifacts
        return 1
    fi
    UPGRADE_NEW_DIST="1"
    [[ "$(git -C "$SCRIPT_DIR" rev-parse HEAD)" == "$target_commit" &&
       "$(directory_identity "$SCRIPT_DIR/node_modules")" == "$deps_id" &&
       "$(directory_identity "$SCRIPT_DIR/dist")" == "$dist_id" ]]
}

upgrade_checkout_transactionally() {
    command_exists git || error "git is required for codex-hud upgrade."

    (cd "$SCRIPT_DIR" && git rev-parse --is-inside-work-tree >/dev/null 2>&1) || error "Upgrade requires a git checkout: $SCRIPT_DIR"

    local worktree_status
    worktree_status=$(cd "$SCRIPT_DIR" && git status --short --untracked-files=no)
    if [[ -n "$worktree_status" ]]; then
        error "Upgrade requires a clean tracked worktree in $SCRIPT_DIR. Commit or stash tracked changes first."
    fi

    local branch
    branch=$(git -C "$SCRIPT_DIR" symbolic-ref --quiet --short HEAD) \
        || error "Upgrade requires a normal branch; detached HEAD is not supported."
    local upstream
    upstream=$(git -C "$SCRIPT_DIR" rev-parse --abbrev-ref --symbolic-full-name '@{upstream}') \
        || error "Upgrade requires an upstream tracking branch."
    if [[ "$upstream" != */* ]]; then
        error "Unable to resolve the tracking remote and branch from: $upstream"
    fi
    local tracking_remote="${upstream%%/*}"
    local tracking_branch="${upstream#*/}"

    UPGRADE_ORIGINAL_HEAD=$(git -C "$SCRIPT_DIR" rev-parse HEAD)
    step "Fetching the latest $upstream target..."
    git -C "$SCRIPT_DIR" fetch --tags "$tracking_remote" "$tracking_branch" \
        || error "Failed to fetch $upstream"
    local target_commit
    target_commit=$(git -C "$SCRIPT_DIR" rev-parse FETCH_HEAD) \
        || error "Unable to resolve the fetched $upstream target"
    git -C "$SCRIPT_DIR" merge-base --is-ancestor "$UPGRADE_ORIGINAL_HEAD" "$target_commit" \
        || error "The fetched target is not a fast-forward of the active checkout."

    local checkout_parent
    checkout_parent=$(dirname "$SCRIPT_DIR")
    UPGRADE_TRANSACTION_ROOT=$(mktemp -d "$checkout_parent/.codex-hud-update-XXXXXX") \
        || error "Unable to create the upgrade staging directory."
    UPGRADE_WORKTREE="$UPGRADE_TRANSACTION_ROOT/candidate"
    UPGRADE_BACKUP_ROOT="$UPGRADE_TRANSACTION_ROOT/backup"
    trap cleanup_upgrade_transaction EXIT

    step "Creating an isolated upgrade worktree..."
    git -C "$SCRIPT_DIR" worktree add --detach "$UPGRADE_WORKTREE" "$target_commit" >/dev/null \
        || error "Failed to create the isolated upgrade worktree."

    local build_status=0
    build_project_at "$UPGRADE_WORKTREE" || build_status=$?
    case "$build_status" in
        0) ;;
        1) error "Failed to install dependencies in the isolated upgrade worktree; active checkout was not changed." ;;
        2) error "Failed to build the isolated upgrade worktree; active checkout was not changed." ;;
        *) error "Unexpected isolated build failure; active checkout was not changed." ;;
    esac
    if [[ -n "$(git -C "$UPGRADE_WORKTREE" status --short --untracked-files=no)" ]]; then
        error "The isolated build modified tracked files; upgrade aborted before changing the active checkout."
    fi

    if [[ "$(git -C "$SCRIPT_DIR" rev-parse HEAD)" != "$UPGRADE_ORIGINAL_HEAD" ]]; then
        error "Active checkout HEAD changed during staging; upgrade aborted."
    fi
    if [[ -n "$(git -C "$SCRIPT_DIR" status --short --untracked-files=no)" ]]; then
        error "Tracked files in the active checkout changed during staging; upgrade aborted."
    fi
    if [[ "$(git -C "$SCRIPT_DIR" symbolic-ref --quiet --short HEAD)" != "$branch" ]]; then
        error "Active checkout branch changed during staging; upgrade aborted."
    fi
    if [[ "$(git -C "$SCRIPT_DIR" rev-parse --abbrev-ref --symbolic-full-name '@{upstream}')" != "$upstream" ]]; then
        error "Active checkout upstream changed during staging; upgrade aborted."
    fi

    step "Fast-forwarding the verified source..."
    if ! git -C "$SCRIPT_DIR" merge --ff-only "$target_commit"; then
        error "Failed to fast-forward the active checkout; active checkout was not changed."
    fi

    step "Activating the verified build..."
    if ! stage_upgrade_artifacts "$target_commit"; then
        if rollback_upgrade_artifacts; then
            error "Repository was updated, but runtime activation failed. Previous runtime artifacts were restored. Run codex-hud-sync after resolving the filesystem error."
        fi
        error "Repository was updated, but runtime activation and recovery failed. Backups are retained at $UPGRADE_BACKUP_ROOT; see the recovery instructions below."
    fi
    UPGRADE_ARTIFACTS_ACTIVATED="1"
    info "Repository updated"
    cleanup_upgrade_transaction
    trap - EXIT
}

# Make wrapper executable
setup_wrapper() {
    step "Setting up wrapper script..."
    chmod +x "$WRAPPER_PATH"
    chmod +x "$INSTALL_CMD_PATH" "$SYNC_CMD_PATH" "$UPGRADE_CMD_PATH" "$UNINSTALL_CMD_PATH"
    if [[ -f "$SCRIPT_DIR/bin/codex-hud-resize" ]]; then
        chmod +x "$SCRIPT_DIR/bin/codex-hud-resize"
    fi
    info "Wrapper is executable"
}

# Main installation
main() {
    case "$MODE" in
        install)
            header "Codex HUD Installer"
            ;;
        sync)
            header "Codex HUD Sync"
            ;;
        upgrade)
            header "Codex HUD Upgrade"
            ;;
        *)
            error "Unknown install mode: $MODE"
            ;;
    esac

    # Check dependencies
    check_dependencies

    if [[ "$MODE" == "upgrade" ]]; then
        upgrade_checkout_transactionally
    else
        build_project
    fi
    
    # Setup wrapper
    setup_wrapper
    
    # Detect shell and configure aliases for bash and zsh
    local shell_name
    shell_name=$(detect_shell)
    step "Detected shell: $shell_name"
    
    local bash_rc="$HOME/.bashrc"
    local bash_profile="$HOME/.bash_profile"
    local zsh_rc
    zsh_rc=$(get_zsh_rc_file)
    
    step "Configuring aliases in $bash_rc..."
    add_alias "$bash_rc" "bash"

    step "Ensuring bash login shells load $bash_rc..."
    ensure_bashrc_sourced

    if [[ -f "$bash_profile" ]]; then
        step "Configuring aliases in $bash_profile..."
        add_alias "$bash_profile" "bash"
    fi
    
    step "Configuring aliases in $zsh_rc..."
    add_alias "$zsh_rc" "zsh"

    local fish_config="$HOME/.config/fish/config.fish"
    step "Configuring aliases in $fish_config..."
    add_alias "$fish_config" "fish"
    
    case "$MODE" in
        install)
            header "Installation Complete!"
            ;;
        sync)
            header "Sync Complete!"
            ;;
        upgrade)
            header "Upgrade Complete!"
            ;;
    esac
    echo "To start using codex-hud, either:"
    echo ""
    echo "  1. Open a new terminal, or"
    echo "  2. Run: ${CYAN}source $bash_rc${NC} (bash)"
    echo "     or: ${CYAN}source $zsh_rc${NC} (zsh)"
    echo ""
    echo "Then type ${GREEN}codex${NC}, ${GREEN}cx${NC}, or ${GREEN}codex-hud${NC} to start Codex with the HUD!"
    echo "Or use ${GREEN}codex-resume${NC} to resume with the HUD wrapper."
    echo "Management commands: ${GREEN}codex-hud-sync${NC}, ${GREEN}codex-hud-upgrade${NC}, ${GREEN}codex-hud-uninstall${NC}"
    echo ""
    echo "Configuration options:"
    echo "  ${CYAN}CODEX_HUD_POSITION=top${NC}    - Put HUD on top"
    echo "  ${CYAN}CODEX_HUD_HEIGHT=5${NC}       - Taller HUD pane"
    echo ""
    echo "To uninstall from the repo root: ${YELLOW}./bin/codex-hud-uninstall${NC}"
}

# Parse flags first
case "${1:-}" in
    --help|-h)
        show_help
        exit 0
        ;;
    --sync)
        MODE="sync"
        shift
        ;;
    --upgrade)
        MODE="upgrade"
        shift
        ;;
    --install|"")
        MODE="install"
        [[ "${1:-}" == "--install" ]] && shift
        ;;
    *)
        error "Unknown option: $1"
        ;;
esac

# Run main
with_build_lock "$SCRIPT_DIR" main "$@"
