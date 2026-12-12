import type { HudData } from '../../types.js';
import { theme, visualLength } from '../colors.js';

/** One clickable line. Leave quiet panes alone and keep the total visible at narrow widths. */
export function renderPeerSummary(data: HudData, width: number): string | null {
  if (!data.peerSummary) return null;
  const { approvals, questions, issues } = data.peerSummary;
  const total = approvals + questions + issues;
  if (!total) return null;
  const parts = [
    approvals && theme.warning(`${approvals} approval${approvals === 1 ? '' : 's'}`),
    questions && theme.warning(`${questions} waiting`),
    issues && theme.error(`${issues} issue${issues === 1 ? '' : 's'}`),
  ].filter(Boolean);
  const line = theme.info('[f] Other sessions') + ' · ' + parts.join(' · ');
  if (visualLength(line) <= width) return line;
  const compact = `[f] ${total} ${total === 1 ? 'needs' : 'need'} attention`;
  const short = `[f] +${total}`;
  return compact.length <= width ? theme.warning(compact) : short.length <= width ? theme.warning(short) : null;
}
