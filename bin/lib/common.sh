# Shared shell helpers for bin/codex-hud and wrapper tools.

# Resolve the canonical directory of a script even when invoked via symlinks
# (for example, npm link or /usr/local/bin/codex-hud).
resolve_script_dir() {
    local source="${1:-${BASH_SOURCE[1]:-${BASH_SOURCE[0]}}}" dir target
    if [[ -L "$source" ]]; then
        while [[ -L "$source" ]]; do
            dir="$(cd -P "$(dirname "$source")" && pwd)"
            target="$(readlink "$source")"
            case "$target" in
                /*) source="$target" ;;
                *) source="$dir/$target" ;;
            esac
        done
        cd -P "$(dirname "$source")" && pwd
    else
        cd "$(dirname "$source")" && pwd
    fi
}

# Colors for terminal output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m'

# Safe printf logging: never interpret backslashes or leading dashes in messages.
error() {
    printf '%bError:%b %s\n' "$RED" "$NC" "$1" >&2
    exit 1
}

warn() {
    printf '%bWarning:%b %s\n' "$YELLOW" "$NC" "$1" >&2
}

info() {
    printf '%bInfo:%b %s\n' "$GREEN" "$NC" "$1"
}

step() {
    printf '%b==>%b %s\n' "$BLUE" "$NC" "$1"
}

command_exists() {
    command -v "$1" >/dev/null 2>&1
}

# Reserve four rows for Codex plus the border during automatic layout.
# A fixed height or manual drag can use everything except one row and the border.
hud_height_limit() {
    local rows="$1" explicit="$2" reserve=5
    [[ "$explicit" != 1 ]] || reserve=2
    printf '%d\n' "$((rows > reserve ? rows - reserve : 1))"
}

# Pick an installed UTF-8 locale without relying on C.UTF-8 existing on older macOS.
detect_utf8_locale() {
    if [[ -n "${HUD_UTF8_LOCALE:-}" ]]; then
        printf '%s\n' "$HUD_UTF8_LOCALE"
        return 0
    fi
    local available candidate
    available=$(locale -a 2>/dev/null || true)
    for candidate in C.UTF-8 C.utf8 en_US.UTF-8 en_US.utf8 UTF-8; do
        if printf '%s\n' "$available" | grep -Fxq "$candidate"; then
            HUD_UTF8_LOCALE="$candidate"
            printf '%s\n' "$candidate"
            return 0
        fi
    done
    HUD_UTF8_LOCALE="C.UTF-8"
    printf '%s\n' "$HUD_UTF8_LOCALE"
}

parse_boolean_setting() {
    local name="$1"
    local raw="$2"
    local default_value="$3"

    if [[ -z "$raw" ]]; then
        printf '%s\n' "$default_value"
        return 0
    fi

    local lowered
    lowered=$(printf '%s' "$raw" | tr '[:upper:]' '[:lower:]')

    case "$lowered" in
        1|true|on|yes)
            printf '1\n'
            ;;
        0|false|off|no)
            printf '0\n'
            ;;
        *)
            printf 'Error: %s must be one of: 1, 0, true, false, on, off, yes, no (got: %s)\n' "$name" "$raw" >&2
            return 1
            ;;
    esac
}

node_version_supported() {
    node -e '
const [major, minor] = process.versions.node.split(".").map(Number);
process.exit(major > 20 || (major === 20 && minor >= 19) ? 0 : 1);
' >/dev/null 2>&1
}

# Get zsh rc file location (respects ZDOTDIR when set)
get_zsh_rc_file() {
    if [[ -n "${ZDOTDIR:-}" ]]; then
        printf '%s\n' "$ZDOTDIR/.zshrc"
        return 0
    fi
    printf '%s\n' "$HOME/.zshrc"
}

get_fish_rc_file() {
    printf '%s\n' "${XDG_CONFIG_HOME:-$HOME/.config}/fish/config.fish"
}

# Get the RC file for the current shell without tripping set -e on empty $SHELL.
get_shell_rc_file() {
    local shell_name
    shell_name=$(basename "${SHELL:-}" 2>/dev/null || true)
    case "$shell_name" in
        bash)
            if [[ -f "$HOME/.bashrc" ]]; then
                printf '%s\n' "$HOME/.bashrc"
            elif [[ -f "$HOME/.bash_profile" ]]; then
                printf '%s\n' "$HOME/.bash_profile"
            else
                printf '%s\n' "$HOME/.bashrc"
            fi
            ;;
        zsh)
            get_zsh_rc_file
            ;;
        fish)
            get_fish_rc_file
            ;;
        *)
            printf '\n'
            ;;
    esac
}

# Detect OS and package manager
detect_os() {
    if [[ "$OSTYPE" == "darwin"* ]]; then
        printf 'macos\n'
    elif [[ -f /etc/debian_version ]]; then
        printf 'debian\n'
    elif [[ -f /etc/redhat-release ]]; then
        printf 'redhat\n'
    elif [[ -f /etc/arch-release ]]; then
        printf 'arch\n'
    elif [[ -f /etc/alpine-release ]]; then
        printf 'alpine\n'
    else
        printf 'unknown\n'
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

    if command_exists tmux; then
        info "tmux installed successfully!"
    else
        error "tmux installation failed. Please install manually."
    fi
}
