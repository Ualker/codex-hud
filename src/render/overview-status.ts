import type { SessionOverviewItem } from '../types.js';
import { matchesFilter, needsAttention } from '../ui/state.js';
import { colors, theme, visualLength } from './colors.js';
import { text } from './locale.js';

/** Cached turns can outlive the prompt or be mid-refresh. Counts and labels
 * must agree about which observations still describe the visible task. */
export function canUseTurn(row: SessionOverviewItem): boolean {
  return !row.neverStarted && !row.freshPrompt && !row.unavailable;
}

function phaseOf(row: SessionOverviewItem) {
  if (!canUseTurn(row)) return row.unavailable ? 'unavailable' : 'ready';
  if (row.refreshing && !needsAttention(row)) return 'updating';
  const phase = row.turnActivity?.phase;
  if (row.pendingQuestionCount && (!phase || phase === 'idle')) return 'waiting';
  return phase;
}

export function phaseLabel(row: SessionOverviewItem, width: number): string {
  switch (phaseOf(row)) {
    case 'ready': return colors.dim(text('Ready', '就绪'));
    case 'updating': return colors.dim(text('Updating', '刷新中'));
    case 'waiting': return theme.warning(text(width < 36 ? 'Wait' : 'Waiting', '等待'));
    case 'awaiting-approval': return theme.warning(text('Approval', '审批'));
    case 'running-tool': return theme.toolRunning(text('Tool', '执行中'));
    case 'thinking': return theme.toolRunning(text(width < 36 ? 'Think' : 'Thinking', '思考中'));
    case 'responding': return theme.info(text(width < 36 ? 'Reply' : 'Responding', '回复中'));
    case 'aborted': return theme.error(text('Aborted', '已取消'));
    case 'failed': return theme.error(text('Failed', '失败'));
    case 'interrupted': return theme.error(text('Interrupted', '已中断'));
    case 'exited': return colors.dim(text('Exited', '已退出'));
    case 'idle': return colors.dim(text('Idle', '空闲'));
    case 'unavailable': return theme.warning(text('Unknown', '未知'));
    default: return colors.dim(text('Unknown', '未知'));
  }
}

type Label = [value: string, style: (text: string) => string];

/** Count sessions, not questions or panes. Waiting includes ongoing work
 * with unanswered questions, exactly as the Waiting filter does. */
export function fleetLabels(sessions: readonly SessionOverviewItem[], room: number): Label[] {
  let waiting = 0, issues = 0, running = 0, idle = 0, updating = 0, exited = 0, unknown = 0;
  let failed = 0, stopped = 0, completed = 0;
  for (const row of sessions) {
    const phase = phaseOf(row);
    if (phase === 'ready') idle++;
    else if (phase === 'updating') updating++;
    else if (matchesFilter(row, 'waiting')) waiting++;
    else if (needsAttention(row)) {
      issues++;
      if (phase === 'failed') failed++;
      if (phase === 'interrupted' || phase === 'aborted') stopped++;
    } else if (matchesFilter(row, 'running')) running++;
    else if (phase === 'idle') { idle++; completed++; }
    else if (phase === 'exited') exited++;
    else unknown++;
  }
  const labels: Label[] = [];
  const issueLabel: Label = [text(`${issues} ${issues === 1 ? 'issue' : 'issues'}`, `${issues} 项异常`), theme.error];
  const idleLabel: Label = [text(`${idle} idle`, `${idle} 项空闲`), colors.dim];
  if (waiting) labels.push([text(`${waiting} waiting`, `${waiting} 项等待`), theme.warning]);
  if (issues) labels.push(issueLabel);
  const width = () => labels.reduce((n, [label]) => n + 3 + visualLength(label), 0);
  if (width() > room) {
    // Never make a mixed queue look like it contains only one type of alert.
    const total = waiting + issues;
    const pending = text(`${total} pending`, `${total} 项待办`);
    return [[visualLength(pending) + 3 <= room ? pending : '!' + total, issues ? theme.error : theme.warning]];
  }
  if (running) labels.push([text(`${running} running`, `${running} 项运行中`), theme.toolRunning]);
  if (idle) labels.push(idleLabel);
  if (updating) labels.push([text(`${updating} updating`, `${updating} 项刷新中`), colors.dim]);
  if (exited) labels.push([text(`${exited} exited`, `${exited} 项退出`), colors.dim]);
  if (unknown) labels.push([text(`${unknown} unknown`, `${unknown} 项未知`), colors.dim]);
  // Spend spare cells on the existing breakdown only after all categories fit.
  let spare = room - width();
  const detail = (label: Label, parts: string[]) => {
    const note = ' (' + parts.join(' · ') + ')';
    if (visualLength(note) <= spare) {
      label[0] += note;
      spare -= visualLength(note);
    }
  };
  if (failed || stopped) detail(issueLabel, [
    failed ? text(`${failed} failed`, `${failed} 项失败`) : '',
    stopped ? text(`${stopped} stopped`, `${stopped} 项中止`) : '',
  ].filter(Boolean));
  if (completed && completed < idle) detail(idleLabel,
    [text(`${completed} completed`, `${completed} 项完成`)]);
  return labels;
}
