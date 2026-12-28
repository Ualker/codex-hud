/** TMUX ends in a server PID and session number. The socket may contain commas. */
export function tmuxServer(value: string | undefined): string | null {
  return value?.match(/^(.+,\d+),\d+$/)?.[1] ?? null;
}

/** A disappearing session must not redirect a write to a unique name prefix. */
export function exactSession(name: string): string {
  return /^\$\d+$/.test(name) ? name : `=${name}:`;
}

// A single-pane session publishes from its main pane. Old, still-running
// split sessions advertise the address of their companion until they exit.
export const publisherPane = '#{?#{==:#{@codex_hud_layout},native},#{@codex_hud_main_pane},#{@codex_hud_pane}}';
