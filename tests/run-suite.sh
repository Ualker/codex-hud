#!/usr/bin/env bash

set -euo pipefail

# Tests set any behavior overrides they need. An agent/terminal's live HUD
# configuration must not change fixture output or leak into wrapper cases.
while IFS= read -r name; do
    case "$name" in CODEX_HUD_*|CMUX_*) unset "$name" ;; esac
done < <(compgen -e)
unset NO_COLOR FORCE_COLOR TMUX TMUX_PANE CODEX_HOME CODEX_SESSIONS_PATH XDG_CONFIG_HOME ZDOTDIR
export TERM=xterm-256color

suite="${1:-}"
case "$suite" in
    unit)
        roots=("tests/unit")
        ;;
    integration)
        roots=("tests/integration")
        ;;
    *)
        echo "Usage: tests/run-suite.sh unit|integration" >&2
        exit 2
        ;;
esac

files=()
for root in "${roots[@]}"; do
    while IFS= read -r file; do
        files+=("$file")
    done < <(find "$root" -maxdepth 1 -type f \( -name '*.mjs' -o -name '*.sh' \) | LC_ALL=C sort)
done

if [[ "${#files[@]}" -eq 0 ]]; then
    echo "No tests found for suite: $suite" >&2
    exit 1
fi

summary="${GITHUB_STEP_SUMMARY:-}"
if [[ -n "$summary" ]]; then
    printf '### %s tests\n\n| File | Group | Seconds | Exit |\n|---|---|---:|---:|\n' "$suite" >> "$summary"
fi
for file in "${files[@]}"; do
    echo "==> $file"
    started=$SECONDS
    rc=0
    case "$file" in
        *.mjs)
            # Snapshot fixtures expect complete pipe frames. Real terminal tests
            # allocate their own tmux panes or explicitly emulate a TTY.
            node "$file" | cat || rc=$?
            ;;
        *.sh)
            bash "$file" || rc=$?
            ;;
    esac
    elapsed=$((SECONDS - started))
    case "$file" in
        *reload*|*concurrent*|*race*|*navigation*|*generation*|*ownership*) group=timing ;;
        *) group=general ;;
    esac
    if [[ -n "$summary" ]]; then
        # Never echo fixture content, tmux names, process arguments or paths.
        name="${file##*/}"
        [[ "$name" =~ ^[a-zA-Z0-9_.-]+$ ]] || name=other
        printf '| %s | %s | %s | %s |\n' "$name" "$group" "$elapsed" "$rc" >> "$summary"
    fi
    if (( elapsed >= 2 || rc != 0 )); then
        printf '    [%s] %ss, exit %s\n' "$group" "$elapsed" "$rc"
    fi
    if (( rc != 0 )); then exit "$rc"; fi
done
