import { footerSymbols } from '../utils/terminal-style.js';

// The native footer and its read-only diagnostics share the same labels.
export const contextLabel = 'CTX ';
// Reserved for a shared request without a verified pane. This can only
// suppress stale content. It can never grant access to a thread.
export const linkingBadge = 'Binding';
export const bindingLabels = {
  pending: [linkingBadge, '绑定中'], ambiguous: ['Multi-pane', '多窗口'],
  scanning: ['Syncing', '同步中'], failed: ['Log error', '读取失败'], unavailable: ['Unlinked', '未连接'],
} as const;
// Compact labels are for verified, space-constrained panes only. The
// provisional, unrouted frame always uses the full ASCII linkingBadge.
export const compactBindingLabels = {
  pending: ['Bind', '绑定', '~'], ambiguous: ['Multi', '多窗', 'M'], scanning: ['Sync', '同步', '~'],
  failed: ['Log!', '失败', '!'], unavailable: ['Link!', '断联', '!'],
} as const satisfies Record<keyof typeof bindingLabels, readonly [string, string, string]>;

export function provisionalUsage(row: string) {
  const value = row.trim();
  const at = value.indexOf(' ' + linkingBadge);
  const suffix = value.slice(at + 1 + linkingBadge.length);
  return at > 0 && (!suffix || suffix.startsWith('  ') || suffix === '…') && nativeUsageRow(value.slice(0, at));
}
export const usedLabel = contextLabel + '已用 ';
export const unknownPercent = (ascii: boolean) => ascii ? '-' : '—';
const plain = footerSymbols(true, false);
const rich = footerSymbols(false, true);
const track = new RegExp('^[' + rich.full + footerSymbols(false, false, true).empty + plain.full + plain.empty + ']+$');
const marks = [rich.model.trim(), rich.end, rich.divider];
const percentPattern = String.raw`(?:100|\d{1,2})%`;
const percentage = new RegExp('^' + percentPattern + '$');
// In a narrow split the renderer can fit just C38%, or put an exhausted
// allowance first. Only accept a complete row of one to three labeled values.
const metric = '(?:C(?:' + percentPattern + '|—|-)|(?:5h|7d) ' + percentPattern + ')';
const statuses = [...Object.values(bindingLabels), ...Object.values(compactBindingLabels)].flat().join('|');
const narrowUsage = new RegExp('^' + metric + '(?: ' + metric + '){0,2}(?: +(?:' + statuses + '))?$');

export function nativeUsageRow(row: string) {
  const value = row.trim();
  if (!value.startsWith(contextLabel)) return narrowUsage.test(value);
  const label = value.startsWith(usedLabel) ? usedLabel : contextLabel;
  const [first, next] = value.slice(label.length).split(/[\s│|]+/, 2);
  const percent = next && first.length > 1 && track.test(first) ? next : first;
  return percent === unknownPercent(true) || percent === unknownPercent(false) || percentage.test(percent);
}

export function hasRibbon(row: string) {
  return marks.some(mark => row.includes(mark));
}
