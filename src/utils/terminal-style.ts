export type IconMode = 'standard' | 'nerd' | 'ascii';
export const metrics = ['speed', 'ttft', 'cache'] as const;
export type Metric = typeof metrics[number];

const colorKeys = ['accent', 'ctx', '5h', '7d'] as const;
export type FooterColors = Partial<Record<typeof colorKeys[number], string>>;

export function isFooterColors(value: unknown): value is FooterColors {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return entries.length > 0 && entries.every(([key, color]) =>
    colorKeys.some(name => name === key) && typeof color === 'string' && /^#[0-9a-fA-F]{6}$/.test(color));
}

export function footerColors(value?: string): FooterColors | undefined {
  if (!value) return;
  const pairs = value.split(',').map(item => {
    const split = item.indexOf('=');
    return [item.slice(0, split).trim(), item.slice(split + 1).trim()];
  });
  const colors = Object.fromEntries(pairs);
  if (isFooterColors(colors) && Object.keys(colors).length === pairs.length) return colors;
  throw new Error('CODEX_HUD_COLORS expects unique accent,ctx,5h,7d entries with #RRGGBB values');
}

export function colorSettings(colors?: FooterColors) {
  return colors ? Object.entries(colors).map(([key, color]) => key + '=' + color).join(',') : '';
}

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
  highContrast: boolean;
  colors?: FooterColors;
}

// The font test and native renderer must exercise exactly the same glyphs.
export function footerSymbols(ascii: boolean, nerd: boolean, outlinedTrack = false) {
  return {
    folder: nerd ? ' ' : '', branch: nerd ? ' ' : 'git ', divider: nerd ? '' : '', end: nerd ? '' : '',
    model: ascii ? '' : '✦ ', fast: ascii ? ' Fast' : ' ϟ', busy: ascii ? '' : '● ', ready: ascii ? '' : '✓ ',
    wait: ascii ? '' : '! ', full: ascii ? '#' : '▮', empty: ascii ? '-' : outlinedTrack ? '▯' : '▮', reset: resetIcon(ascii),
    agents: ascii ? '' : '◌ ', agent: ascii ? '* ' : '● ', pipe: ascii ? '|' : '│',
    prefix: ascii ? 'C-b ' : '⌃B ', overview: ascii ? 'H' : '⇧H', details: ascii ? 'S' : '⇧S',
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
