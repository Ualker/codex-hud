import type { HudData } from '../types.js';
import { settingWord, text } from './locale.js';
import { colors, icons, padEnd, sanitizeTerminalText, visualLength } from './colors.js';
import { hudDetailsExpanded } from './detail-level.js';
import { toolDetailsMode } from './lines/tool-display.js';
import { renderPagedRows, wrapOverlayText } from './viewport.js';

type KeyGroup = [string, string, string, string];

function keyText(text: string): string {
  return text.replace(/(^| · )([^ :]+(?=:)|[0-5gmu/](?= ))/g, (_, prefix, key) => prefix + colors.bold(key))
    .replaceAll(' · ', icons.separator);
}

/** Keep related keys together on wide screens. Drop headings before splitting commands. */
function helpRows(groups: KeyGroup[], width: number): string[] {
  const sizes = groups[0].map((_, index) => Math.max(...groups.map(group => visualLength(group[index]))));
  const columns = sizes.slice(1);
  const needed = columns.reduce((total, size) => total + size, 0);
  if (width >= needed + 4) {
    const labels = width >= needed + sizes[0] + 6;
    const gap = Math.min(4, Math.floor((width - needed - (labels ? sizes[0] : 0)) / (labels ? 3 : 2)));
    return groups.map(([label, ...keys]) => {
      const row = keys.map((key, i) => i === keys.length - 1 ? keyText(key) : padEnd(keyText(key), columns[i]));
      if (labels) row.unshift(colors.dim(padEnd(label, sizes[0])));
      return row.join(' '.repeat(gap));
    });
  }

  const entries = groups.flatMap(([, ...keys]) => keys);
  // A 60-column pane still has two usable columns if combined shortcuts
  // can separate at the dot. Never split a key from its action to do so.
  const cellWidth = Math.floor((width - 2) / 2);
  const pairs = entries.flatMap(entry => visualLength(entry) > cellWidth ? entry.split(' · ') : [entry]);
  if (pairs.every(entry => visualLength(entry) <= cellWidth)) {
    const rows: string[] = [];
    for (let i = 0; i < pairs.length; i += 2) {
      const left = keyText(pairs[i]);
      rows.push(pairs[i + 1] ? padEnd(left, cellWidth + 2) + keyText(pairs[i + 1]) : left);
    }
    return rows;
  }
  const tagged = groups.flatMap(([label, ...keys]) =>
    keys.flatMap(entry => {
      const parts = visualLength(entry) <= width ? [entry] : entry.split(' · ');
      return parts.map(part => {
        const prefixed = `[${label}] ${part}`;
        return visualLength(prefixed) <= width ? prefixed : part;
      });
    })
  );
  return tagged.flatMap(entry => wrapOverlayText(entry, width)).map(keyText);
}

export function renderHelp(data: HudData, width: number, maxLines = 5, panel = false): string[] {
  const toggle = sanitizeTerminalText(process.env.CODEX_HUD_TOGGLE_KEY ?? '') || 'Ctrl+T';
  const details = settingWord(hudDetailsExpanded() ? 'full' : 'compact');
  const toolMode = settingWord(toolDetailsMode());
  const layout = settingWord(data.layoutPreset ?? 'standard');
  const overview = data.displayMode === 'overview';
  const issues = panel ? (data.overviewPeersOnly ? text('f: back to overview', 'f: 返回总览') : text('f: issues in live peers', 'f: 其他在线会话待办'))
    : data.overviewPeersOnly ? text('f: return to single view', 'f: 返回单会话')
    : overview ? text('f: all issues / show all', 'f: 待处理 / 全部') : text('f: issues in live peers', 'f: 其他会话待处理');
  const jump = text('n/N: next/previous issue', 'n/N: 下个/上个待处理');
  const hud: KeyGroup = [
    'HUD',
    panel ? text('Tab / Shift+Tab: switch tabs', 'Tab / Shift+Tab: 切页签') : text(`${toggle}: switch view`, `${toggle}: 切换视图`),
    overview ? jump : issues,
    overview ? text('i: inspect', 'i: 信息') : text('i: inspect · a: agents · P: plan', 'i: 信息 · a: 子代理 · P: 计划'),
  ];
  const display: KeyGroup = [
    text('Display', '显示'),
    text(`t: tool text (${toolMode})`, `t: 工具 (${toolMode})`),
    text(`d: history/info (${details})`, `d: 历史和详情 (${details})`),
    text(`c: layout (${layout})`, `c: 布局 (${layout})`),
  ];
  const browse: KeyGroup = [
    text('Overview', '总览'),
    text('j/k: select · / search · b: back', 'j/k: 选择 · / 搜索 · b: 返回'),
    text('Enter: open live HUD', 'Enter: 打开在线会话'),
    overview ? issues : jump,
  ];
  const sessions: KeyGroup = [
    text('Sessions', '会话'),
    text('B: history · wheel / 2x click', 'B: 最近会话 · 方向键、双击、滚轮'),
    panel ? text('p: pin (*) · [me] current', 'p: 置顶 (*) · [当前] 本窗口') : text('p: pin (*) · [me] single', 'p: 置顶 (*) · [当前] 单会话'),
    text('u unread (+) · m toggle read', 'u 未读 (+) · m 标记已读/未读'),
  ];
  const filters: KeyGroup = [
    text('Filters', '筛选'),
    text('1 running · 2 waiting', '1 运行中 · 2 等待'),
    text('3 completed · 4 live · 5 active', '3 完成 · 4 在线 · 5 活跃'),
    text('0 all · g project/status', '0 全部 · g 项目/状态'),
  ];
  const edit: KeyGroup = [
    text('Keys', '其他'),
    panel ? text('r: rename · v: footer preview', 'r: 改名 · v: 底栏预览') : text('r: rename this HUD', 'r: 修改 HUD 标签'),
    text('Enter: save · Ctrl+U: clear', 'Enter: 保存 · Ctrl+U: 清空'),
    panel ? text('Esc/q: close · z: focus', 'Esc/q: 关闭 · z: 专注') : text('Esc: close · z: focus', 'Esc: 关闭 · z: 专注'),
  ];
  const groups = overview ? [browse, sessions, filters, hud, display, edit] : [hud, display, browse, sessions, filters, edit];
  if (panel) groups.push([text('Tabs', '页签'),
    text('o Overview · s Current', 'o 总览 · s 当前'), text('a Agents · f Attention', 'a 子代理 · f 待办'), text('B History', 'B 历史')],
    [text('Window', '窗口'),
    text('Inspect: r refresh · R recovery', '检查页按 r 刷新 · R 查看恢复步骤'),
    text('V copy style from selection', '总览按 V 预览选中窗口的外观'),
    text('Enter applies here only', 'Enter 只应用到当前窗口')],
    [text('Preview', '预览'),
      text('g glyphs · u standard in glyphs', 'g 检查字形 · 字形页 u 标准图标'),
      text('t theme · i icons · c width', 't 主题 · i 图标 · c 宽度'),
      text('s sample · h height · b contrast', 's 示例 · h 高度 · b 高对比度')]);
  return renderPagedRows(text('HUD help', 'HUD 帮助'), '?', helpRows(groups, width), data.helpPage ?? 0, width, maxLines, {
    panel, inlineNavigation: true, shortTitle: text('Help', '帮助'),
    context: data.overviewPeersOnly ? text('Live peers', '其他在线会话') : overview ? text('Overview', '总览')
      : data.focusMode ? text('Focus', '专注') : text('Single view', '单会话'),
  });
}
