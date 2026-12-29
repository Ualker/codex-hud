import type { HudData } from '../types.js';
import { isLiveOverviewTarget, resolveOverviewSelection } from '../ui/state.js';
import { colors, HAS_SELECTION_BACKGROUND, padEnd, terminalStyle, theme, visualLength } from './colors.js';
import { text } from './locale.js';

export const panelTabs = ['overview', 'current', 'agents', 'attention', 'history'] as const;
export type PanelTab = typeof panelTabs[number];
type Action = PanelTab | 'close' | 'help';
type Shortcut = [key: string, label: string];

type Preview = Pick<import('./preview.js').FooterPreview, 'editable'>;
const labels = [text('Overview', '总览'), text('Current', '当前'), text('Agents', '子代理'),
  text('Attention', '待办'), text('History', '历史')];
const shortLabels = [text('Over', '总览'), text('Curr', '当前'), text('Agts', '代理'),
  text('Attn', '待办'), text('Hist', '历史')];

function shortcuts(data: HudData, tab: PanelTab, preview?: Preview): { keys: Shortcut[]; exit: Shortcut } {
  const ascii = terminalStyle.ascii || !terminalStyle.color;
  if (preview) {
    const keys: Shortcut[] = [['t', text('theme', '主题')], ['i', text('icons', '图标')], ['g', text('glyphs', '字形')],
      ['s', text('sample', '示例')], ['h', text('height', '高度')], ['c', text('width', '宽度')], ['b', text('contrast', '对比度')]];
    if (preview.editable) keys.unshift(['Enter', text('apply', '应用')]);
    return { keys, exit: ['Esc/q', preview.editable ? text('cancel', '取消') : text('back', '返回')] };
  }
  const cancel: Shortcut = ['Esc', text('cancel', '取消')];
  const clear: Shortcut = ['Ctrl+U', text('clear', '清空')];
  const page: Shortcut = ['j/k', text('page', '翻页')];
  if (data.labelDraft !== undefined) return { keys: [['Enter', text('save', '保存')], clear], exit: cancel };
  if (data.overviewSearching) return {
    keys: [['Enter', text('confirm', '确认')], [ascii ? 'Up/Down' : '↑↓', text('preview', '预览')], clear],
    exit: cancel,
  };
  if (data.helpVisible || data.inspectionVisible || data.planPage !== undefined) {
    if (data.windowHealth) return {
      keys: [['r', text('refresh', '刷新')], ['R', text('recovery', '恢复步骤')], page], exit: ['Esc/q', text('back', '返回')],
    };
    return { keys: [page], exit: ['Esc/q', text('back', '返回')] };
  }

  const keys: Shortcut[] = [];
  const list = tab === 'overview' || tab === 'attention';
  if (list || (tab === 'history' && data.sessionHistory?.entries.length)) {
    const row = list && data.overview ? resolveOverviewSelection(data.overview.sessions, data).selected : undefined;
    const current = row && row.id === data.overviewSelfSessionId;
    const scanning = list && !data.overview?.updatedAt?.getTime() && data.session && !data.overviewPeersOnly;
    keys.push(['j/k', text('select', '选择')]);
    if (!list || !data.overview || current || scanning || (row && isLiveOverviewTarget(row))) {
      keys.push(['Enter', current || scanning ? text('current', '当前') : text('open', '打开')]);
    }
  }
  if (tab === 'agents') keys.push(page);
  if (tab === 'attention') keys.push(['n/N', text('next/prev', '下个/上个')]);
  if (list) keys.push(['/', text('search', '搜索')]);
  if (list || tab === 'current') keys.push(['i', text('inspect', '详情')]);
  if (tab === 'current') keys.push(['a', text('agents', '子代理')], ['P', text('plan', '计划')], ['r', text('rename', '改名')]);
  if (list || tab === 'current') keys.push(['f', tab === 'attention' ? text('overview', '总览') : text('peers', '在线待办')]);
  if (tab === 'current') keys.push(['v', text('preview', '预览')]);
  keys.push(['Tab', text('switch tab', '切页')]);
  if (tab === 'overview') keys.push(['n/N', text('next/prev issue', '下个/上个待办')]);
  if (tab === 'overview') keys.push(['V', text('copy style', '复制外观')]);
  const exit: Shortcut = list && data.overviewSearch
    ? ['Esc', text('clear search', '清除搜索')] : ['Esc/q', text('close', '关闭')];
  return { keys, exit };
}

/** Keep the escape key and primary actions together, dropping descriptions first. */
export function panelKeyBar(data: HudData, tab: PanelTab, width: number, page?: string, preview?: Preview): string {
  const { keys, exit } = shortcuts(data, tab, preview);
  if (page) keys.unshift(['j/k', page]);
  const key = (name: string) => theme.info(colors.bold(name));
  const show = ([name, label]: Shortcut) => key(name) + ' ' + label;
  const gap = width >= 72 ? '   ' : '  ';
  const items = keys.map(show);
  const primary = () => visualLength(items.slice(0, 2).join(gap)) + 2;
  const action = show(exit);
  const end = primary() + visualLength(action) <= width ? action : key(exit[0]);
  const room = width - visualLength(end);
  for (let i = 0; i < Math.min(2, keys.length) && primary() > room; i++) items[i] = key(keys[i][0]);
  while (items.length && visualLength(items.join(gap)) + 2 > room) items.pop();
  return padEnd(items.join(gap), room) + end;
}

/** Measure labels in cells. The selected tab borrows one cell of whitespace
 * on each side, so switching tabs never moves a label under the mouse. */
export function panelChrome(data: HudData, width: number, height: number, tab: PanelTab, preview?: Preview) {
  const ascii = terminalStyle.ascii || !terminalStyle.color;
  const top: string[] = [];
  const bottom: string[] = [];
  const ranges: { start: number; end: number; action: Action }[] = [];
  const editing = data.labelDraft !== undefined || data.overviewSearching;
  const hit = (column: number, row: number) => row === 1 && !editing
    ? ranges.find(range => column >= range.start && column <= range.end)?.action : undefined;
  if (height < 3 || width < 7) return { top, bottom, hit };

  let line = '';
  function button(action: Action, label: string, start: number) {
    line = padEnd(line, start - 1) + label;
    ranges.push({ start, end: visualLength(line), action });
  }
  // Two cells for the selection and four for the compact actions (" ? x").
  const names = [labels, shortLabels].find(set => visualLength(set.join(' ')) + 6 <= width);
  const size = visualLength(names ? names.join(' ') : labels[panelTabs.indexOf(tab)]) + 2;
  const icon = ascii ? 'x' : '×';
  const [help, close, space] = width >= size + 17 ? ['[?]', '[' + icon + ']', 2] as const : ['?', icon, 1] as const;
  const closeAt = width - visualLength(close) + 1;
  const helpAt = closeAt - space - visualLength(help);
  const room = helpAt - 2; // One empty cell between the last tab and help.
  const brand = 'Codex HUD   ';
  if (names && room >= size + brand.length + 12) line = theme.model(colors.bold(brand));
  let column = visualLength(line) + 2;
  const gap = names ? Math.min(5, 1 + Math.floor((room - size - visualLength(line)) / (names.length - 1))) : 0;
  for (const [i, action] of panelTabs.entries()) {
    if (!names && action !== tab) continue;
    const label = (names ?? labels)[i];
    if (action === tab) {
      const active = HAS_SELECTION_BACKGROUND ? ' ' + label + ' ' : '[' + label + ']';
      if (visualLength(active) <= room) button(action, theme.selection(theme.info(colors.bold(active))), column - 1);
    } else button(action, label, column);
    column += visualLength(label) + gap;
  }
  if (!editing) {
    if (!names && line && visualLength(line) + 5 <= room) line += colors.dim('  Tab');
    button('help', theme.info(help), helpAt);
    button('close', close, closeAt);
  }
  top.push(line);
  if (height >= 14) top.push(colors.dim((ascii ? '-' : '─').repeat(width)));
  if (height >= 6) bottom.push(panelKeyBar(data, tab, width, undefined, preview));
  return { top, bottom, hit };
}
