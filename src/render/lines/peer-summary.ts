import type { HudData } from '../../types.js';
import { theme, visualLength } from '../colors.js';

function attentionCount(data: HudData): number {
  const peers = data.peerSummary;
  return peers ? peers.approvals + peers.questions + peers.issues : 0;
}

/** A short shortcut for panes with no spare row. */
export function renderPeerBadge(data: HudData): string | null {
  const count = attentionCount(data);
  return count ? theme.warning(`[f] ${count}`) : null;
}

/** One clickable line. Leave quiet panes alone and keep the total visible at narrow widths. */
export function renderPeerSummary(data: HudData, width: number): string | null {
  if (!data.peerSummary) return null;
  const { approvals, questions, issues } = data.peerSummary;
  const total = attentionCount(data);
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
