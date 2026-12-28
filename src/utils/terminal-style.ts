export type IconMode = 'standard' | 'nerd' | 'ascii';
export const metrics = ['speed', 'ttft', 'cache'] as const;
export type Metric = typeof metrics[number];

export function isMetricOrder(order: unknown): order is Metric[] {
  return Array.isArray(order) && order.length <= metrics.length && order.every(item => metrics.includes(item)) &&
    new Set(order).size === order.length;
}

export function metricOrder(value?: string): readonly Metric[] {
  if (!value) return metrics;
  if (value === 'none') return [];
  const order = value.split(',').map(item => item.trim());
  if (isMetricOrder(order)) return order;
  throw new Error('CODEX_HUD_METRICS expects a unique list of speed,ttft,cache or none');
}

export interface Appearance {
  mode: IconMode;
  theme: 'blue-purple' | 'blue-purple-light';
  height: 'auto' | 'stable';
}

// The font test and native renderer must exercise exactly the same glyphs.
export function footerSymbols(ascii: boolean, nerd: boolean) {
  return {
    folder: nerd ? ' ' : '', branch: nerd ? ' ' : 'git ', divider: nerd ? '' : '', end: nerd ? '' : '',
    model: ascii ? '' : '✦ ', fast: ascii ? ' Fast' : ' ϟ', busy: ascii ? '' : '● ', ready: ascii ? '' : '✓ ',
    wait: ascii ? '' : '! ', full: ascii ? '#' : '▮', empty: ascii ? '-' : '▮', reset: resetIcon(ascii),
    agents: ascii ? '' : '◌ ', agent: ascii ? '* ' : '● ', pipe: ascii ? '|' : '│',
    overview: ascii ? 'C-b H ' : '⌃B ⇧H ', details: ascii ? 'C-b S ' : '⌃B ⇧S ',
  };
}

// Private-use glyphs have no portable meaning. Only an explicit opt-in
// tells us that the terminal (often on a different machine) can draw them.
export function parseIconMode(value?: string): IconMode {
  if (!value) return 'standard';
  if (value === 'standard' || value === 'nerd' || value === 'ascii') return value;
  throw new Error('CODEX_HUD_ICONS must be standard, nerd or ascii');
}

export function effectiveIcons(env: NodeJS.ProcessEnv): IconMode {
  const mode = parseIconMode(env.CODEX_HUD_ICONS);
  return env.CODEX_HUD_ASCII === '1' ? 'ascii' : mode;
}

export function resetIcon(ascii: boolean) {
  return ascii ? '~' : '↻';
}

export function stableHeight(value?: string) {
  if (!value || value === 'auto') return false;
  if (value === 'stable') return true;
  throw new Error('CODEX_HUD_FOOTER_HEIGHT must be auto or stable');
}
