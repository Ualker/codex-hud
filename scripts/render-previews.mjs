// Render deterministic README previews from the actual terminal renderer.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const option = (name, fallback) => {
  const index = process.argv.indexOf(name);
  return index < 0 ? fallback : process.argv[index + 1];
};
const outputDirectory = path.resolve(option('--output-dir', fileURLToPath(new URL('../doc/fig', import.meta.url))));
// Weekly quota reset labels contain a clock time. Keep checked-in examples
// byte-identical on developer machines and UTC CI hosts.
process.env.TZ = 'UTC';
process.env.CODEX_HUD_THEME = option('--theme', 'default');
process.env.CODEX_HUD_HIGH_CONTRAST = option('--high-contrast', '0');
process.env.CODEX_HUD_ASCII = '0';
process.env.CODEX_HUD_ICONS = 'standard';
delete process.env.CODEX_HUD_FOOTER_HEIGHT;
delete process.env.CODEX_HUD_METRICS;
delete process.env.CODEX_HUD_COLORS;
delete process.env.COLORFGBG;
// Locale strings are resolved when the renderer loads. Render the Chinese
// README examples in their own process with the same dimensions and palette.
const chinese = process.argv.includes('--zh');
process.env.CODEX_HUD_LANG = chinese ? 'zh' : 'en';
delete process.env.CODEX_HUD_HIDE_TITLES;

delete process.env.NO_COLOR;
process.env.TERM = 'xterm-256color';
process.env.CODEX_HUD_TOOL_DETAILS = 'targets';
process.env.CODEX_HUD_DETAILS = 'compact';
delete process.env.CODEX_HUD_TOGGLE_KEY;
const now = Date.parse('2026-09-09T09:00:00Z');
Date.now = () => now;
const { renderToStdout, invalidateRenderedFrame } = await import('../dist/render/index.js');
const { visualLength } = await import('../dist/render/colors.js');
const { paintCell: paint } = await import('../dist/render/preview.js');
const { renderStatusline } = await import('../dist/statusline/render.js');
const { detailLines } = await import('../dist/statusline/details.js');
const { statuslineFixture } = await import('../tests/fixtures/statusline.mjs');
const { state, data: stats } = statuslineFixture(now);
state.thread.model.display_name = 'GPT-6.3 Astra';
state.thread.model.reasoning_level = 'max';
stats.keys = 'HS';

const { formatDetails } = await import('../dist/panel/details.js');
const { used_percentage: percent, used_tokens: used, context_window_size: total } = state.thread.usage.context;
const { primary_limit: primary, secondary_limit: secondary } = state.account.rate_limits[0];
const ago = (seconds) => new Date(now - seconds * 1000);
const calls = ['npm test', 'rg compact src', 'git diff'].map((target, i) => ({
  id: `tool-${i}`, name: 'exec', target, status: 'running', timestamp: ago(12 - i),
}));
const data = {
  config: { model: 'gpt-6.3-astra', sandbox_mode: 'workspace-write', approval_policy: 'on-request' },
  git: { isGitRepo: true, branch: 'main', isDirty: true, modified: 3, added: 1, deleted: 0, untracked: 0, ahead: 0, behind: 0 },
  project: { cwd: '/work/codex-hud', projectName: 'codex-hud', mcpCount: 6, skillsCount: 17, hooksCount: 2 },
  session: { sandboxMode: 'workspace-write', approvalPolicy: 'on-request', id: 'session-demo-001', model: 'gpt-6.3-astra', reasoningEffort: 'max', startTime: ago(3600), title: chinese ? '优化紧凑视图和会话操作' : 'Fix compact visibility and session controls', cwd: '/work/codex-hud', cliVersion: '0.180.0' },
  tokenUsage: { last_token_usage: { total_tokens: used }, total_token_usage: { total_tokens: 325_845 } },
  contextUsage: { used, total, percent, compactCount: 3 },
  rateLimits: { primary, secondary },
  turnActivity: { phase: 'running-tool', since: ago(42), lastActivityAt: ago(1) },
  toolActivity: { turn: { calls: 13, partial: false }, recentCalls: calls, runningCalls: calls, totalCalls: 28, callsByType: {}, lastUpdateTime: ago(1) },
  planProgress: { totalSteps: 7, completedSteps: 4, steps: [{ step: chinese ? '验证布局和交互回归' : 'Verify layout and control regressions', status: 'in_progress' }] },
};
const titles = chinese ? ['检查紧凑布局', '验证异步采集', '准备发布'] :
  ['Review compact layout', 'Check async collectors', 'Release checklist'];
const sessions = titles.map((title, i) => ({
  id: `session-demo-00${i + 1}`, projectName: 'codex-hud', cwd: '/work/codex-hud', title,
  initialBranch: ['main', 'perf/scan', 'release'][i],
  model: 'gpt-6.3-astra', tmuxSession: `codex-hud-demo-20260909${100000 + i * 1000}-${11223 + i}`,
  tmuxPane: `%${11 + i * 2}`, pinned: i === 0, unread: i === 2,
  turnActivity: { phase: ['running-tool', 'awaiting-approval', 'idle'][i] },
  contextUsage: { used: 1, total: 2, percent: [percent, 65, 12][i] }, lastActivityAt: ago([1, 45, 600][i]),
}));
const escape = (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const palette = { 30: '#161b22', 31: '#ff7b72', 32: '#7ee787', 33: '#e3b341', 34: '#79c0ff', 35: '#d2a8ff', 36: '#56d4dd', 37: '#c9d1d9', 90: '#8b949e', 91: '#ffa198', 92: '#aff5b4', 93: '#f8e3a1', 94: '#a5d6ff', 95: '#e2c5ff', 96: '#a5f3fc', 97: '#f0f6fc' };
const lightPalette = { ...palette, 30: '#24292f', 31: '#cf222e', 32: '#1a7f37', 33: '#9a6700', 34: '#0969da', 35: '#8250df', 36: '#0e7490', 37: '#57606a', 90: '#6e7781' };
function preview(name, title, value, columns = 116, visibleRows = 7, light = false) {
  if (chinese && !['single', 'overview', 'attention', 'agents', 'focus', 'history'].includes(name)) return;
  const tab = value.sessionHistory ? 'history' : value.agentPage != null ? 'agents'
    : value.overviewPeersOnly ? 'attention' : value.displayMode === 'overview' ? 'overview' : 'current';
  const rows = visibleRows + 3;
  let raw = '';
  const terminal = { columns, rows, write(chunk) { raw += chunk; } };
  invalidateRenderedFrame();
  const details = tab === 'current' ? formatDetails(detailLines(state, stats, { chinese, color: true, ascii: false }), columns) : undefined;
  renderToStdout(value, { tab, page: 0, terminal, details });
  // The popup addresses rows absolutely. Capture the first full draw and
  // preserve its cell positions, including the bottom navigation bar.
  const lines = raw.split(/\x1b\[\d+;1H/).slice(1);
  if (lines.length !== rows) throw new Error('Incomplete popup preview: ' + name);
  writePreview(chinese ? name + '-zh' : name, title, lines.join('\n'), columns, rows, light);
}

function writePreview(name, title, raw, columns, rows, light = false) {
  raw = raw.replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, ''); // terminal hyperlinks
  raw = raw.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, (sequence) => sequence.endsWith('m') ? sequence : '');
  const cell = 8.4;
  const width = columns * cell + 40;
  const height = 88 + (rows - 1) * 23 + 23;
  const foreground = light ? '#24292f' : '#c9d1d9';
  const background = light ? '#ffffff' : '#0d1117';
  const border = light ? '#d0d7de' : '#30363d';
  const activePalette = light ? lightPalette : palette;
  let body = '';
  const xterm256 = (n) => {
    if (n >= 232 && n <= 255) {
      const v = 8 + (n - 232) * 10;
      return `rgb(${v},${v},${v})`;
    }
    return undefined;
  };
  for (const [row, line] of raw.split('\n').entries()) {
    let x = 20, color = foreground, bgColor = '', opacity = 1, weight = 400, underline = false, inverse = false;
    const parts = name.startsWith('native') ? /(\x1b\[[\d;]*m|[]|▮+|▯+)/ : /(\x1b\[[\d;]*m)/;
    for (const segment of line.split(parts)) {
      if (segment.startsWith('\x1b[')) {
        const codes = segment.slice(2, -1).split(';').map(Number);
        for (let i = 0; i < codes.length; i++) {
          const code = codes[i];
          if (code === 38 && codes[i + 1] === 2 && i + 4 < codes.length) {
            color = `rgb(${codes[i + 2]},${codes[i + 3]},${codes[i + 4]})`;
            i += 4;
            continue;
          }
          if (code === 48 && codes[i + 1] === 2 && i + 4 < codes.length) {
            bgColor = `rgb(${codes[i + 2]},${codes[i + 3]},${codes[i + 4]})`;
            i += 4;
            continue;
          }
          if (code === 48 && codes[i + 1] === 5 && i + 2 < codes.length) {
            bgColor = xterm256(codes[i + 2]) ?? '';
            i += 2;
            continue;
          }
          if (code === 0) { color = foreground; bgColor = ''; opacity = 1; weight = 400; underline = false; inverse = false; }
          else if (code === 1) weight = 700;
          else if (code === 2) opacity = 0.64;
          else if (code === 4) underline = true;
          else if (code === 7) inverse = true;
          else if (code === 27) inverse = false;
          else if (activePalette[code]) color = activePalette[code];
        }
      } else if (segment) {
        const length = visualLength(segment) * cell;
        // NBSP keeps terminal cells intact in SVG readers that collapse
        // spaces despite xml:space. Honor bold so the fixture matches the HUD.
        if (inverse) body += `<rect x="${x}" y="${61 + row * 23}" width="${length}" height="23" fill="${color}"/>`;
        else if (bgColor) body += `<rect x="${x}" y="${61 + row * 23}" width="${length}" height="23" fill="${bgColor}"/>`;
        // Browsers often lack a Powerline font. Draw its four private-use
        // glyphs on the same terminal cell grid as the text.
        const y = 61 + row * 23;
        const shape = nativeGlyph(segment, cell);
        if (shape) body += `<path transform="translate(${x} ${y})" d="${shape}" fill="${color}"/>`;
        else body += `<text x="${x}" y="${78 + row * 23}" fill="${inverse ? background : color}" opacity="${opacity}" font-weight="${weight}" text-decoration="${underline ? 'underline' : 'none'}" textLength="${length}" lengthAdjust="spacingAndGlyphs">${escape(segment).replaceAll(' ', '&#160;')}</text>`;
        x += length;
      }
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escape(title)}"><rect width="${width}" height="${height}" rx="12" fill="${background}"/><path d="M0 48H${width}" stroke="${border}"/><circle cx="22" cy="24" r="5" fill="#ff5f57"/><circle cx="40" cy="24" r="5" fill="#febc2e"/><circle cx="58" cy="24" r="5" fill="#28c840"/><text x="80" y="29" fill="${light ? '#57606a' : '#8b949e'}" font-family="monospace" font-size="12">${escape(title)}</text><g font-family="Menlo,DejaVu Sans Mono,monospace" font-size="14" xml:space="preserve">${body}</g></svg>\n`;
  const output = path.join(outputDirectory, `${name}.svg`);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, svg);
  console.log(output);
}
preview('single', chinese ? 'Codex HUD / 当前会话 / 示例数据' : 'Codex HUD / Current / sample data', {
  ...data, peerSummary: { approvals: 1, questions: 1, issues: 0 },
}, 112, 11);
preview('overview', chinese ? 'Codex HUD / 会话总览 / 示例数据' : 'Codex HUD / Overview / sample data', { ...data, displayMode: 'overview', overviewSelfSessionId: sessions[0].id, overviewSelectionId: sessions[0].id, overview: { sessions, updatedAt: ago(0), namespace: 'fixture1234567890' } });
preview('single-light', 'Codex HUD / light terminal / rendered fixture', data, 140, 6, true);
const overviewData = { ...data, displayMode: 'overview', overviewSelfSessionId: sessions[0].id, overviewSelectionId: sessions[0].id,
  overview: { sessions, updatedAt: ago(0), namespace: 'fixture1234567890' } };
preview('overview-light', 'Codex HUD / selected current session / light terminal', overviewData, 120, 6, true);
preview('overview-narrow', 'Codex HUD / selected current session / 60 columns', overviewData, 60, 6);
preview('label-edit', 'Codex HUD / inline rename / 60 columns', { ...data, labelDraft: 'Review session controls' }, 60, 5);
preview('single-narrow', 'Codex HUD / 60 columns', { ...data, partialHistory: true,
  turnActivity: { ...data.turnActivity, phase: 'awaiting-approval' } }, 60, 6);

preview('coexist', 'Codex HUD / compact details', { ...data, layoutPreset: 'coexist', sessionLabel: 'HUD review' });
preview('help', 'Codex HUD / keyboard help', { ...data, helpVisible: true }, 110, 7);

preview('coexist-pressure', 'Codex HUD / coexist / critical context', {
  ...data, layoutPreset: 'coexist', contextUsage: { ...data.contextUsage, percent: 95, used: Math.round(total * 0.95) },
  turnActivity: { ...data.turnActivity, phase: 'awaiting-approval' },
  agentActivity: { visibleAgentCount: 6, activeAgentCount: 6, rows: Array.from({ length: 6 }, (_, i) => ({
    threadId: String(i), agentPath: `/root/agent-${i}`, label: `Agent ${i}`, status: 'running',
    elapsedStartedAt: ago(30), activeDescendantCount: 0,
  })) },
}, 100, 5);

preview('help-narrow', 'Codex HUD / paginated help / 40 columns', { ...data, helpVisible: true }, 40, 5);

preview('inspection', 'Codex HUD / target and diagnostics / 60 columns', { ...overviewData, inspectionVisible: true, hudSession: 'codex-hud-review-20261106120000-12345' }, 60, 5);
preview('overview-compact', 'Codex HUD / quota and collection warnings', {
  ...overviewData,
  rateLimits: {
    primary: { used_percent: 100, window_minutes: 300, resets_at: now / 1000 + 3000 },
    secondary: { used_percent: 100, window_minutes: 10080, resets_at: now / 1000 + 45000 },
  },
  collectorHealth: { overview: { status: 'error' } },
}, 139, 4);

preview('history', 'Codex HUD / recent live sessions', { ...data, sessionHistory: { selected: 1,
  entries: sessions.slice(1).map(({ tmuxSession, tmuxPane }, i) => ({
    tmuxSession, tmuxPane, at: ago(42 + 240 * i).getTime(),
  })),
} }, 80, 4);
preview('focus', 'Codex HUD / temporary focus', { ...data, focusMode: true }, 100, 5);
preview('attention', 'Codex HUD / attention queue', {
  ...overviewData, overviewFilter: 'attention', overviewPeersOnly: true, overviewSelectionId: sessions[1].id,
  overview: { ...overviewData.overview, sessions: [
    { ...sessions[1], attentionSince: ago(45) },
    { ...sessions[2], pendingQuestionCount: 2, attentionSince: ago(600) },
  ] },
}, 100, 4);
const agent = { status: 'running', elapsedStartedAt: ago(120), lastActivityAt: ago(18) };
preview('agents', 'Codex HUD / agent tree', { ...data, agentPage: 0, agentActivity: {
  visibleAgentCount: 2, activeAgentCount: 2, rootTrackingError: false, rows: [], updatedAt: ago(0),
  tree: [
    { threadId: 'a', parentThreadId: 'root', depth: 0, status: 'idle', label: 'Coordinator' },
    { ...agent, threadId: 'b', parentThreadId: 'a', depth: 1, label: 'Layout', lastAction: 'thinking' },
    { ...agent, threadId: 'c', parentThreadId: 'a', depth: 1, label: 'Tests',
      elapsedStartedAt: ago(30), lastActivityAt: ago(4), lastAction: 'tool-call', toolName: 'exec_command' },
  ],
} }, 92, 5);

function nativeGlyph(segment, cell) {
  if (segment === '') return `M0 0h${cell}L0 23Z`;
  if (segment === '') return `M0 0L${cell} 11.5 0 23Z`;
  if (segment === '') return 'M-1 7h4l2 2h5v8H-1Z';
  if (segment === '') return 'M1 6h2v7l4-3V7h2v4l-6 4v3H1ZM0 5h4v4H0ZM6 5h4v4H6ZM0 15h4v4H0Z';
  if (/^▯+$/.test(segment)) return Array.from(segment, (_, i) =>
    `M${i * cell + 0.6} 7h${cell - 1.2}v10h-${cell - 1.2}Zm1 1v8h${cell - 3.2}v-8Z`).join('');
  if (/^▮+$/.test(segment)) return Array.from(segment, (_, i) => `M${i * cell + 0.6} 7h${cell - 1.2}v10h-${cell - 1.2}Z`).join('');
}

// Use the actual footer's layout decisions and colors, including the idle
// collapse. These are offline examples, with no dependency on a local login.
const idle = structuredClone(state);
idle.thread.agent.state = 'ready';
idle.thread.usage.context = { used_percentage: 22, used_tokens: 110000, context_window_size: 500000 };
const active = { ...stats, startedAt: stats.now - 42000, plan: { done: 4, total: 7 } };
const wide = renderStatusline(state, active, 96);
const left = renderStatusline(state, stats, 44);
const right = renderStatusline(idle, { now: stats.now, branch: 'dev', keys: 'HS', details: true }, 44);
const split = left.map((line, i) => {
  const size = line.reduce((n, c) => n + visualLength(c.value), 0);
  return [...line, { value: ' '.repeat(47 - size) + '│   ', color: '#495163' }, ...(right[i] ?? [])];
});
const short = renderStatusline(state, active, 96, { color: true, ascii: false, highContrast: true, chinese }, 14);
const rule = [{ value: '─'.repeat(96), color: '#30363D' }];
const frame = [...wide, rule, ...split, rule, ...short];
writePreview(chinese ? 'native-zh' : 'native', chinese ? 'Codex HUD / 原生状态栏 / 宽屏、分屏与高对比度单行示例' :
  'Codex HUD / native status line / wide, split and high-contrast single row', frame.map(row => row.map(paint).join('')).join('\n'), 96, frame.length);

const weekly = structuredClone(idle);
delete weekly.account.rate_limits[0].primary_limit;
weekly.thread.permissions = { display_name: 'Full access' };
const sample = { now, branch: 'main', keys: 'HS', details: true };
const weeklyRows = [
  ...renderStatusline(weekly, sample, 122),
  [{ value: '─'.repeat(122), color: '#30363D' }],
  ...renderStatusline(weekly, { ...sample, bindingStatus: 'failed', statusSince: now - 12_000 }, 122),
];
writePreview(chinese ? 'weekly-zh' : 'weekly', chinese ? 'Codex HUD / 周额度与日志错误提示' :
  'Codex HUD / weekly quota and log error', weeklyRows.map(row => row.map(paint).join('')).join('\n'), 122, weeklyRows.length);

if (!chinese) {
  const pale = renderStatusline(state, active, 110, { color: true, ascii: false, light: true });
  writePreview('native-light', 'Codex HUD / native status line / light terminal',
    pale.map(row => row.map(paint).join('')).join('\n'), 110, pale.length, true);
  execFileSync(process.execPath, [...process.argv.slice(1), '--zh'], { stdio: 'inherit' });
}
