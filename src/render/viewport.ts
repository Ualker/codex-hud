import { colors, theme, truncateAnsi, visualLength } from './colors.js';

/** Keep room for the task or a permission badge on very narrow terminals. */
export function compactHeaderControls(width: number): string {
  if (width >= 25) return '[view] [?]';
  return width >= 14 ? '[view]' : '';
}

export function headingContentWidth(width: number, reserved = 0): number {
  const controls = compactHeaderControls(width);
  return Math.max(1, width - Math.min(reserved, controls ? controls.length + 1 : 0));
}

/** A rebuilt checkout only affects the running pane after a reload. */
export function renderBuildNotice(updated: boolean | undefined, width: number): string | null {
  if (!updated) return null;
  const message = 'HUD updated on disk · codex-hud --reload';
  const short = 'Updated · codex-hud --reload';
  return colors.dim(truncateAnsi(width >= message.length ? message : width >= short.length ? short : 'codex-hud --reload', width));
}

export function markHiddenRows(line: string, hidden: number, width: number): string {
  const indicator = colors.dim(`+${hidden} hidden`);
  const available = width - visualLength(indicator) - 1;
  return available > 0
    ? `${truncateAnsi(line, available)} ${indicator}`
    : truncateAnsi(indicator, width);
}

/** At one or two rows the body has priority over the heading and footer. */
export function renderPagedRows(
  title: string, closeKey: string, content: string[], pageNumber: number, width: number, maxLines: number
): string[] {
  const height = Math.max(1, Math.min(12, Number.isFinite(maxLines) ? maxLines : 5));
  const pageSize = Math.max(1, height - 2);
  const pages = Math.max(1, Math.ceil(content.length / pageSize));
  const page = ((pageNumber % pages) + pages) % pages;
  const body = content.slice(page * pageSize, (page + 1) * pageSize);
  if (height === 1) {
    const line = body[0] ?? '';
    const hint = ` · ${page + 1}/${pages} j/k`;
    return [visualLength(line) + hint.length <= width ? line + theme.dim(hint) : truncateAnsi(line, width)];
  }
  const rows = [
    theme.info(`${title} ${page + 1}/${pages} · ${closeKey} close${height === 2 ? ' · j/k pages' : ''}`),
    ...body,
    ...(height >= 3 ? [theme.dim('j/k or wheel: pages · Esc close')] : []),
  ];
  return rows.map(line => truncateAnsi(line, width));
}
