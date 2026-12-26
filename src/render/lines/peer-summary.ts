import type { HudData, PeerSummary } from '../../types.js';
import { theme, visualLength } from '../colors.js';
import { text } from '../locale.js';

function attentionCount(data: HudData): number {
  const peers = data.peerSummary;
  return peers ? peers.approvals + peers.questions + peers.issues : 0;
}

/** A short shortcut for panes with no spare row. */
export function renderPeerBadge(data: HudData): string | null {
  const count = attentionCount(data);
  return count ? theme.warning(`[f] ${count}`) : null;
}

export function attentionLabels({ approvals, questions, issues }: PeerSummary): string[] {
  return [
    approvals ? text(`${approvals} approval${approvals === 1 ? '' : 's'}`, `${approvals} 项审批`) : '',
    questions ? text(`${questions} waiting`, `${questions} 项待答`) : '',
    issues ? text(`${issues} issue${issues === 1 ? '' : 's'}`, `${issues} 项异常`) : '',
  ].filter(Boolean);
}

/** One clickable line. Leave quiet panes alone and keep the total visible at narrow widths. */
export function renderPeerSummary(data: HudData, width: number): string | null {
  if (!data.peerSummary) return null;
  const total = attentionCount(data);
  if (!total) return null;
  const labels = attentionLabels(data.peerSummary);
  const parts = labels.map((label, i) => data.peerSummary?.issues && i === labels.length - 1
    ? theme.error(label) : theme.warning(label));
  const line = theme.info(text('[f] Other sessions', '[f] 其他会话')) + ' · ' + parts.join(' · ');
  if (visualLength(line) <= width) return line;
  const compact = text(`[f] ${total} ${total === 1 ? 'needs' : 'need'} attention`, `[f] ${total} 项待处理`);
  const short = `[f] +${total}`;
  return visualLength(compact) <= width ? theme.warning(compact) : short.length <= width ? theme.warning(short) : null;
}
