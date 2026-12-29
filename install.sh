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

# Get the directory where this script is located (follows symlinks when invoked via symlink)
_src="${BASH_SOURCE[0]}"
if [[ -L "$_src" ]]; then
    while [[ -L "$_src" ]]; do
        _dir="$(cd -P "$(dirname "$_src")" && pwd)"
        _tgt="$(readlink "$_src")"
        case "$_tgt" in /*) _src="$_tgt" ;; *) _src="$_dir/$_tgt" ;; esac
    done
    SCRIPT_DIR="$(cd -P "$(dirname "$_src")" && pwd)"
else
    SCRIPT_DIR="$(cd "$(dirname "$_src")" && pwd)"
fi
unset _src _dir _tgt
source "$SCRIPT_DIR/scripts/shell-rc.sh"
source "$SCRIPT_DIR/scripts/build-lock.sh"
WRAPPER_PATH="$SCRIPT_DIR/bin/codex-hud"
INSTALL_CMD_PATH="$SCRIPT_DIR/bin/codex-hud-install"
SYNC_CMD_PATH="$SCRIPT_DIR/bin/codex-hud-sync"
UPGRADE_CMD_PATH="$SCRIPT_DIR/bin/codex-hud-upgrade"
UNINSTALL_CMD_PATH="$SCRIPT_DIR/bin/codex-hud-uninstall"
BACKUP_FILE="$HOME/.codex-hud-backup-aliases"
MARKER="# codex-hud alias"
MODE=""
BUILD_TRANSACTION_ROOT=""
BUILD_CANDIDATE=""
BUILD_BACKUP_ROOT=""
UPGRADE_ORIGINAL_HEAD=""
BUILD_ARTIFACTS_ACTIVATED="0"
BUILD_NODE_MODULES_ID=""
BUILD_DIST_ID=""

# Print functions (use printf so backslashes or leading dashes are never interpreted)
error() { printf '%bError:%b %s\n' "$RED" "$NC" "$1" >&2; exit 1; }
warn() { printf '%bWarning:%b %s\n' "$YELLOW" "$NC" "$1" >&2; }
info() { printf '%b[OK]%b %s\n' "$GREEN" "$NC" "$1"; }
step() { printf '%b==>%b %s\n' "$BLUE" "$NC" "$1"; }
header() { printf '\n%b%b%s%b\n\n' "$BOLD" "$CYAN" "$1" "$NC"; }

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
        local REPLY="n"
        if [[ -t 0 ]]; then
            read -p "Would you like to install tmux automatically? [Y/n] " -n 1 -r || REPLY="n"
            echo ""
        fi
        if [[ $REPLY =~ ^[Yy]$ ]] || [[ -t 0 && -z $REPLY ]]; then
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
    
    # Register a custom location before publishing aliases. Uninstall checks
    # the contents too, so interruption cannot authorize an unrelated edit.
    if [[ ( "$shell_name" == zsh && "$1" != "$HOME/.zshrc" ) ||
          ( "$shell_name" == fish && "$1" != "$HOME/.config/fish/config.fish" ) ]]; then
        local dir
        dir=$(CDPATH= cd -P -- "$(dirname "$rc_file")" && pwd -P) || return 1
        custom_rc_paths record "$shell_name" "$dir/${rc_file##*/}" || return 1
    fi
    # Preserve user overrides after the managed block in every shell, and
    # keep repeated install/sync byte-for-byte stable.
    rewrite_managed_aliases "$rc_file" "$shell_name" install || return 1
    claim_alias_backups "$rc_file" || return 1

    info "Configured aliases in $rc_file"
}

# Build the project at an explicit checkout path.
build_project_at() {
    local project_dir="$1"
    if [[ "${2:-install}" == install ]]; then
        step "Installing Node.js dependencies..."
        # A source build needs TypeScript even in a production container.
        (cd "$project_dir" && npm ci --include=dev) || return 1
    fi
    
    step "Building TypeScript project..."
    (cd "$project_dir" && npm run build) || return 2
    # Reject incomplete output before an upgrade can move the active HEAD.
    if runtime_needs_build "$project_dir" || ! verify_renderer_imports "$project_dir"; then
        warn "Staged build verification failed."
        return 2
    fi
    
    if [[ "${2:-install}" == install ]]; then
        record_dependency_inputs "$project_dir" || return 2
    fi
    info "Build complete"
}

begin_build_transaction() {
    mkdir -p "$1" || error "Unable to create the build staging parent directory."
    BUILD_TRANSACTION_ROOT=$(mktemp -d "$1/.codex-hud-update-XXXXXX") || error "Unable to create the build staging directory."
    BUILD_CANDIDATE="$BUILD_TRANSACTION_ROOT/candidate"
    BUILD_BACKUP_ROOT="$BUILD_TRANSACTION_ROOT/backup"
    trap cleanup_build_transaction EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM
    trap 'exit 129' HUP
}

build_local_checkout() {
    local dependencies="$1" status=0
    begin_build_transaction "$SCRIPT_DIR/.cache"
    mkdir "$BUILD_CANDIDATE"
    # Include uncommitted sources and project npm settings. Keep the candidate on
    # the same filesystem as the live runtime and outside the files being copied.
    (set -o pipefail
     cd "$SCRIPT_DIR" && tar -cf - --exclude=./.git --exclude=./.cache --exclude=./node_modules --exclude=./dist . |
        tar -xf - -C "$BUILD_CANDIDATE") || error "Failed to stage the current checkout."
    if [[ "$dependencies" == reuse ]]; then
        ln -s "$SCRIPT_DIR/node_modules" "$BUILD_CANDIDATE/node_modules"
    fi
    build_project_at "$BUILD_CANDIDATE" "$dependencies" || status=$?
    case "$status" in
        0) ;;
        1) error "Failed to install dependencies in staging; current runtime preserved." ;;
        *) error "Failed to build the staged checkout; current runtime preserved." ;;
    esac
    if ! stage_build_artifacts "" "$dependencies"; then
        error "Could not activate the staged runtime; check recovery diagnostics."
    fi
    BUILD_ARTIFACTS_ACTIVATED=1
    cleanup_build_transaction
    trap - EXIT INT TERM HUP
}

restore_build_artifact() {
    local name="$1" staged_id="$2"
    local destination="$SCRIPT_DIR/$name"
    local backup="$BUILD_BACKUP_ROOT/$name"
    local staged="$BUILD_CANDIDATE/$name"

    # A signal may run the EXIT trap immediately after any rename. Recover
    # from the actual paths and the staged identity recorded before swapping.
    [[ -n "$staged_id" ]] || return 0
    if [[ ! -e "$staged" && ! -L "$staged" && ( -e "$destination" || -L "$destination" ) ]]; then
        [[ "$(directory_identity "$destination")" == "$staged_id" ]] || return 1
        mv "$destination" "$staged" || return 1
    fi
    if [[ -e "$backup" || -L "$backup" ]]; then
        # Never move a backup into an existing directory. A failed restore
        # must remain retryable, including when cleanup runs again on EXIT.
        [[ ! -e "$destination" && ! -L "$destination" ]] || return 1
        mv "$backup" "$destination" || return 1
    fi
}

rollback_build_artifacts() {
    if [[ "$BUILD_ARTIFACTS_ACTIVATED" == "1" ]]; then
        return 0
    fi
    local status=0
    restore_build_artifact node_modules "$BUILD_NODE_MODULES_ID" || status=1
    restore_build_artifact dist "$BUILD_DIST_ID" || status=1
    return "$status"
}

cleanup_build_transaction() {
    if [[ -z "$BUILD_TRANSACTION_ROOT" ]]; then
        return 0
    fi
    if ! rollback_build_artifacts; then
        warn "Runtime recovery is incomplete. Build files retained at: $BUILD_TRANSACTION_ROOT"
        warn "Resolve the filesystem error, then restore missing directories before running codex-hud-sync:"
        local name destination backup
        for name in node_modules dist; do
            destination="$SCRIPT_DIR/$name"
            backup="$BUILD_BACKUP_ROOT/$name"
            if [[ -e "$backup" || -L "$backup" ]]; then
                printf '  if [ ! -e %q ] && [ ! -L %q ]; then mv %q %q; fi\n' \
                    "$destination" "$destination" "$backup" "$destination" >&2
            fi
        done
        return 1
    fi
    if [[ "$MODE" == upgrade && -n "$BUILD_CANDIDATE" ]]; then
        git -C "$SCRIPT_DIR" worktree remove --force "$BUILD_CANDIDATE" >/dev/null 2>&1 || true
    fi
    rm -rf "$BUILD_TRANSACTION_ROOT" || return 1
    BUILD_TRANSACTION_ROOT=""
    BUILD_CANDIDATE=""
    BUILD_BACKUP_ROOT=""
}

# A checkout can track extra files inside its generated directories. Carry
# forward only those the local build did not produce, using the working copy.
preserve_tracked_runtime_files() {
    local roots=(dist) file source target
    [[ "$1" != install ]] || roots+=(node_modules)
    command_exists git && git -C "$SCRIPT_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1 || return 0
    local list="$BUILD_TRANSACTION_ROOT/tracked-runtime"
    git -C "$SCRIPT_DIR" ls-files -z -- "${roots[@]}" > "$list" || return 1
    while IFS= read -r -d '' file; do
        source="$SCRIPT_DIR/$file"
        target="$BUILD_CANDIDATE/$file"
        [[ -e "$target" || -L "$target" ]] && continue
        [[ -f "$source" || -L "$source" ]] || continue
        mkdir -p "$(dirname "$target")" && cp -pP "$source" "$target" || return 1
    done < "$list"
    return 0
}

stage_build_artifacts() {
    local target_commit="$1" dependencies="${2:-install}"
    if [[ ! -d "$BUILD_CANDIDATE/node_modules" || ! -f "$BUILD_CANDIDATE/dist/index.js" || ! -f "$BUILD_CANDIDATE/dist/namespace.js" ]]; then
        return 1
    fi
    if [[ -z "$target_commit" ]]; then preserve_tracked_runtime_files "$dependencies" || return 1; fi
    # Compare the staged outputs to the actual checkout, including after a
    # fast-forward that rewrote timestamps without changing the source bytes.
    if [[ -f "$BUILD_CANDIDATE/tsconfig.json" || -f "$BUILD_CANDIDATE/dist/.codex-hud-build.json" ]]; then
        node "$BUILD_CANDIDATE/scripts/build.mjs" check "$SCRIPT_DIR" "$BUILD_CANDIDATE" ||
            { warn "Build inputs or compiled files changed during staging. Retry the build."; return 1; }
    fi
    BUILD_DIST_ID=$(directory_identity "$BUILD_CANDIDATE/dist") || return 1

    mkdir -p "$BUILD_BACKUP_ROOT" || return 1
    if [[ "$dependencies" == install ]]; then
        BUILD_NODE_MODULES_ID=$(directory_identity "$BUILD_CANDIDATE/node_modules") || return 1
        if [[ -e "$SCRIPT_DIR/node_modules" || -L "$SCRIPT_DIR/node_modules" ]]; then
            mv "$SCRIPT_DIR/node_modules" "$BUILD_BACKUP_ROOT/node_modules" || return 1
        fi
        mv "$BUILD_CANDIDATE/node_modules" "$SCRIPT_DIR/node_modules" || return 1
    fi

    if [[ -e "$SCRIPT_DIR/dist" || -L "$SCRIPT_DIR/dist" ]]; then
        mv "$SCRIPT_DIR/dist" "$BUILD_BACKUP_ROOT/dist" || return 1
    fi
    mv "$BUILD_CANDIDATE/dist" "$SCRIPT_DIR/dist" || return 1
    if [[ -n "$target_commit" && "$(git -C "$SCRIPT_DIR" rev-parse HEAD)" != "$target_commit" ]]; then return 1; fi
    if [[ "$dependencies" == install && "$(directory_identity "$SCRIPT_DIR/node_modules")" != "$BUILD_NODE_MODULES_ID" ]]; then return 1; fi
    [[ "$(directory_identity "$SCRIPT_DIR/dist")" == "$BUILD_DIST_ID" ]]
}

upgrade_checkout_transactionally() {
    command_exists git || error "git is required for codex-hud upgrade."

    (cd "$SCRIPT_DIR" && git rev-parse --is-inside-work-tree >/dev/null 2>&1) || error "Upgrade requires a git checkout: $SCRIPT_DIR"

    local worktree_status
    worktree_status=$(cd "$SCRIPT_DIR" && git status --short --untracked-files=no)
    if [[ -n "$worktree_status" ]]; then
        error "Upgrade requires a clean tracked worktree in $SCRIPT_DIR. Commit or stash tracked changes first."
    fi

    # Untracked files under build input paths (src/, .npmrc) are not present in
    # the detached upgrade worktree, which would mismatch the manifest check
    # right after fast-forward and leave HEAD advanced with old artifacts.
    local untracked_inputs
    untracked_inputs=$(git -C "$SCRIPT_DIR" ls-files --others --exclude-standard -- src .npmrc)
    if [[ -n "$untracked_inputs" ]]; then
        error "Upgrade requires no untracked files under src/ or .npmrc. Remove or commit them first."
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
    git -C "$SCRIPT_DIR" fetch --tags "$tracking_remote" \
        "+refs/heads/${tracking_branch}:refs/remotes/${tracking_remote}/${tracking_branch}" \
        || error "Failed to fetch $upstream"
    local target_commit
    target_commit=$(git -C "$SCRIPT_DIR" rev-parse "refs/remotes/${tracking_remote}/${tracking_branch}") \
        || error "Unable to resolve the fetched $upstream target"
    git -C "$SCRIPT_DIR" merge-base --is-ancestor "$UPGRADE_ORIGINAL_HEAD" "$target_commit" \
        || error "The fetched target is not a fast-forward of the active checkout."

    begin_build_transaction "$SCRIPT_DIR/.cache"

    step "Creating an isolated upgrade worktree..."
    git -C "$SCRIPT_DIR" worktree add --detach "$BUILD_CANDIDATE" "$target_commit" >/dev/null \
        || error "Failed to create the isolated upgrade worktree."

    local build_status=0
    build_project_at "$BUILD_CANDIDATE" || build_status=$?
    case "$build_status" in
        0) ;;
        1) error "Failed to install dependencies in the isolated upgrade worktree; active checkout was not changed." ;;
        2) error "Failed to build the isolated upgrade worktree; active checkout was not changed." ;;
        *) error "Unexpected isolated build failure; active checkout was not changed." ;;
    esac
    if [[ -n "$(git -C "$BUILD_CANDIDATE" status --short --untracked-files=no)" ]]; then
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
    if ! stage_build_artifacts "$target_commit"; then
        if rollback_build_artifacts; then
            error "Repository was updated, but runtime activation failed. Previous runtime artifacts were restored. Run codex-hud-sync after resolving the filesystem error."
        fi
        error "Repository was updated, but runtime activation and recovery failed. Backups are retained at $BUILD_BACKUP_ROOT; see the recovery instructions below."
    fi
    BUILD_ARTIFACTS_ACTIVATED="1"
    info "Repository updated"
    cleanup_build_transaction
    trap - EXIT INT TERM HUP
}

# Make wrapper executable
setup_wrapper() {
    step "Setting up wrapper script..."
    chmod +x "$WRAPPER_PATH"
    chmod +x "$INSTALL_CMD_PATH" "$SYNC_CMD_PATH" "$UPGRADE_CMD_PATH" "$UNINSTALL_CMD_PATH"
    if [[ -f "$SCRIPT_DIR/bin/codex-hud-observer" ]]; then
        chmod +x "$SCRIPT_DIR/bin/codex-hud-observer"
    fi
    info "Wrapper is executable"
}

configure_shells() {
    local login zsh_rc fish_rc
    zsh_rc=$(get_zsh_rc_file)
    fish_rc="${XDG_CONFIG_HOME:-$HOME/.config}/fish/config.fish"
    migrate_bash_login
    login=$(bash_login_file)
    add_alias "$HOME/.bashrc" bash
    add_alias "$login" bash-login
    add_alias "$zsh_rc" zsh
    if [[ -f "$fish_rc" ]] || command_exists fish; then
        add_alias "$fish_rc" fish
    fi
}

# Main installation
main() {
    case "$MODE" in
        ensure-runtime)
            if { ! runtime_dependencies_present "$SCRIPT_DIR" && ! adopt_legacy_dependencies "$SCRIPT_DIR"; } ||
                ! verify_renderer_imports "$SCRIPT_DIR"; then
                build_local_checkout install
            elif runtime_needs_build "$SCRIPT_DIR"; then
                # A current production-only runtime never needs build tools.
                if node "$SCRIPT_DIR/scripts/runtime-dependencies.mjs" "$SCRIPT_DIR" build; then
                    build_local_checkout reuse
                else
                    build_local_checkout install
                fi
            fi
            return 0 ;;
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
        build_local_checkout install
    fi
    
    # Setup wrapper
    setup_wrapper
    
    with_shell_config_lock configure_shells

    local bash_rc="$HOME/.bashrc" zsh_rc
    zsh_rc=$(get_zsh_rc_file)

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
    echo "  ${CYAN}CODEX_HUD_LANG=zh${NC}         - Use Chinese labels"
    echo "  ${CYAN}CODEX_HUD_ICONS=ascii${NC}     - Use ASCII icons"
    echo ""
    echo "To uninstall from the repo root: ${YELLOW}./bin/codex-hud-uninstall${NC}"
}

# Wrappers prepend their mode. Validate the entire invocation before even
# creating a lock file, including help and unexpected trailing arguments.
help_requested=0
for arg in "$@"; do
    case "$arg" in
        --help|-h) help_requested=1 ;;
        --ensure-runtime|--sync|--upgrade|--install)
            [[ -z "$MODE" ]] || error "Only one install mode is allowed."
            MODE="${arg#--}" ;;
        *) error "Unknown option: $arg" ;;
    esac
done
if [[ "$help_requested" == 1 ]]; then show_help; exit 0; fi
MODE="${MODE:-install}"
with_checkout_lock "$SCRIPT_DIR" build main
