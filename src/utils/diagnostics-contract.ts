// Keep the tmux protocol readable by doctor even when renderer dependencies are missing.
export const DIAGNOSTICS_OPTION = '@codex_hud_diagnostics';
export const DIAGNOSTICS_TTL_MS = 30_000;

export function recentDiagnostic(at: unknown, now = Date.now()): boolean {
  return typeof at === 'number' && at > 0 && at <= now && now - at < DIAGNOSTICS_TTL_MS;
}
