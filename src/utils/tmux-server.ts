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

// Only controlled identifiers and numbers enter tmux's format parser.
export function guard(fields: Record<string, string | number>) {
  return Object.entries(fields).map(([key, value]) => {
    if (!/^@?[\w-]+$/.test(key) || !/^[\w%$/+=@-]*$/.test(String(value))) throw new Error('Invalid HUD registration');
    return '#{==:#{' + key + '},' + value + '}';
  }).reduce((left, right) => '#{&&:' + left + ',' + right + '}');
}
