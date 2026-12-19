/** TMUX ends in a server PID and session number. The socket may contain commas. */
export function tmuxServer(value: string | undefined): string | null {
  return value?.match(/^(.+,\d+),\d+$/)?.[1] ?? null;
}

/** A disappearing session must not redirect a write to a unique name prefix. */
export function exactSession(name: string): string {
  return /^\$\d+$/.test(name) ? name : `=${name}:`;
}
