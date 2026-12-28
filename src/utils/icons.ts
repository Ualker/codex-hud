export type IconMode = 'standard' | 'nerd' | 'ascii';

// Private-use glyphs have no portable meaning. Only an explicit opt-in
// tells us that the terminal (often on a different machine) can draw them.
export function parseIconMode(value?: string): IconMode {
  if (!value) return 'standard';
  if (value === 'standard' || value === 'nerd' || value === 'ascii') return value;
  throw new Error('CODEX_HUD_ICONS must be standard, nerd or ascii');
}
