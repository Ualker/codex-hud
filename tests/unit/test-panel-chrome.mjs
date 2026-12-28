import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

// The language and terminal palette are selected once per observer.
if (!process.argv[2]) {
  for (const [lang, theme, extra] of [
    ['zh', 'blue-purple'], ['en', 'blue-purple-light'], ['en', 'blue-purple', { NO_COLOR: '1' }],
    ['zh', 'blue-purple-light', { NO_COLOR: '1' }], ['en', 'default', { CODEX_HUD_ASCII: '1' }],
    ['zh', 'blue-purple', { CODEX_HUD_HIGH_CONTRAST: '1' }], ['en', 'default', { CODEX_HUD_ICONS: 'ascii' }],
  ]) {
    execFileSync(process.execPath, [process.argv[1], 'test'], {
      stdio: 'inherit',
      env: { ...process.env, TERM: 'xterm-256color', CODEX_HUD_LANG: lang, CODEX_HUD_THEME: theme,
        NO_COLOR: '', CODEX_HUD_ASCII: '0', CODEX_HUD_HIGH_CONTRAST: '0', ...extra },
    });
  }
  console.log('Popup navigation, terminal widths, click targets and context keys passed');
} else {
  const { panelChrome, panelKeyBar, panelTabs } = await import('../../dist/render/panel-chrome.js');
  const { stripAnsi, visualLength } = await import('../../dist/render/colors.js');
  const { renderToStdout, renderFallbackFrame, invalidateRenderedFrame } = await import('../../dist/render/index.js');
  const zh = process.env.CODEX_HUD_LANG === 'zh';
  const names = zh ? ['总览', '当前', '子代理', '待办', '历史'] : ['Overview', 'Current', 'Agents', 'Attention', 'History'];
  const compact = zh ? ['总览', '当前', '代理', '待办', '历史'] : ['Over', 'Curr', 'Agts', 'Attn', 'Hist'];
  const mono = Boolean(process.env.NO_COLOR);
  const ascii = process.env.CODEX_HUD_ASCII === '1' || process.env.CODEX_HUD_ICONS === 'ascii' || mono;
  assert.deepEqual(panelTabs, ['overview', 'current', 'agents', 'attention', 'history']);
  for (let width = 0; width <= 160; width++) {
    for (const tab of panelTabs) {
      const { top, bottom, hit } = panelChrome({}, width, 18, tab);
      for (const line of [...top, ...bottom]) {
        assert.ok(visualLength(line) <= width, width + ' columns, ' + stripAnsi(line));
        if (mono) assert.equal(stripAnsi(line), line);
        if (ascii && !zh) assert.match(stripAnsi(line), /^[ -~]*$/);
      }
      if (width < 7) continue;
      const title = stripAnsi(top[0]);
      const start = word => {
        const i = title.lastIndexOf(word);
        assert.ok(i >= 0, word + ' missing from ' + title);
        return visualLength(title.slice(0, i)) + 1;
      };
      assert.equal(hit(start('?'), 1), 'help');
      assert.equal(hit(start(ascii ? 'x' : '×'), 1), 'close');
      assert.equal(hit(0, 1), undefined);
      assert.equal(hit(width + 1, 1), undefined);
      assert.equal(hit(width, 2), undefined);
      assert.equal(hit(1, 18), undefined);
      assert.match(stripAnsi(bottom[0]), /Esc\/q/);
      if (width < 30) continue;
      const displayed = width >= visualLength(names.join(' ')) + 6 ? names : compact;
      for (const [i, word] of displayed.entries()) {
        const column = start(word);
        for (let j = 0; j < visualLength(word); j++) {
          assert.equal(hit(column + j, 1), panelTabs[i], title + ' at ' + (column + j));
        }
        if (tab === panelTabs[i] && mono) assert.ok(title.includes('[' + word + ']'));
      }
      if (tab === 'overview') assert.match(stripAnsi(bottom[0]), /j\/k.*Enter/);
    }
  }
  for (const height of [1, 2, 3, 4, 5, 6, 10, 13, 14, 20, 40]) {
    const { top, bottom } = panelChrome({}, 80, height, 'overview');
    assert.ok(height - top.length - bottom.length >= Math.min(height, 2));
    assert.equal(bottom.length, Number(height >= 6));
  }

  // An invocation can override the user's default before a rollout even exists.
  const current = (details, overrides = {}, columns = 120, rows = 22, page = 0) => {
    let frame = '';
    const terminal = { columns, rows, write(chunk) { frame += chunk; } };
    invalidateRenderedFrame();
    renderToStdout({
      config: { model: 'config-only', model_reasoning_effort: 'max', service_tier: 'fast' },
      project: { cwd: '/work/demo', projectName: 'demo', mcpCount: 0, skillsCount: 0, hooksCount: 0 },
      git: { isGitRepo: false }, sessionStart: new Date(), ...overrides,
    }, { tab: 'current', terminal, details, page });
    return stripAnsi(frame);
  };
  const snapshot = [zh ? '模型  GPT-6.3 Astra' : 'Model  GPT-6.3 Astra', zh ? '推理  persistent' : 'Reasoning  persistent'];
  for (const layoutPreset of ['standard', 'coexist']) {
    for (const columns of [46, 120]) {
      const frame = current(snapshot, { layoutPreset }, columns);
      assert.match(frame, /GPT-6\.3 Astra/);
      assert.match(frame, /persistent/);
      assert.doesNotMatch(frame, /config-only|max|Approval: \?|Sandbox: \?|ACCESS \?|审批 \?|沙箱 \?|权限未知|Fast: on|快速模式已开启/);
      const prior = { model: 'old-model', reasoningEffort: 'disabled', sandboxMode: 'danger-full-access' };
      const active = current(snapshot, { layoutPreset, session: prior }, columns);
      assert.doesNotMatch(active, /old-model|disabled/);
      assert.match(active, /FULL ACCESS|完全访问/);
    }
  }
  assert.doesNotMatch(current(undefined), /config-only|max/);
  const observed = current(undefined, { session: { model: 'actual-model' } });
  assert.match(observed, /actual-model/);
  assert.doesNotMatch(observed, /max/);

  const trackingErrors = {
    turnActivity: { phase: 'idle', since: new Date(), lastActivityAt: new Date(), lastTurnDurationMs: 2000 },
    agentActivity: { visibleAgentCount: 8, activeAgentCount: 0,
      rows: Array.from({ length: 8 }, (_, i) => ({ label: 'Worker-' + i, status: 'tracking-error' })) },
  };
  const first = current(undefined, trackingErrors, 78, 6);
  const last = current(undefined, trackingErrors, 78, 6, -1);
  assert.match(first, /Worker-0.*j\/k 1\/3/);
  assert.doesNotMatch(first, /8 active|8 个活跃/);
  assert.match(last, /Worker-7.*j\/k 3\/3/, 'the current tab also pages without native details');
  assert.doesNotMatch(last, /Worker-0/);
  const mixed = { ...trackingErrors, agentActivity: { ...trackingErrors.agentActivity,
    activeAgentCount: 1, rows: [{ label: 'Working', status: 'running', elapsedStartedAt: new Date() },
      ...trackingErrors.agentActivity.rows.slice(1)] } };
  for (const layoutPreset of ['standard', 'coexist']) {
    const agents = current(undefined, { ...mixed, layoutPreset });
    assert.match(agents, zh ? /1 个活跃子代理/ : /1 active agent/);
    assert.match(agents, zh ? /跟踪异常/ : /tracking error/);
    assert.doesNotMatch(agents, /8 active|8 个活跃/);
  }
  if (process.env.CODEX_HUD_ICONS === 'ascii') {
    const { renderHealthLine, renderProtocolNoteLine } = await import('../../dist/render/lines/activity-line.js');
    let failure = '';
    renderFallbackFrame('fixture', { columns: 80, rows: 1, write(chunk) { failure += chunk; } });
    assert.match(stripAnsi(failure), /^! HUD display error/);
    assert.match(stripAnsi(renderHealthLine({ collectorHealth: { git: { status: 'error' } } })), /^! /);
    assert.match(stripAnsi(renderProtocolNoteLine({ protocolHealth: { unknownTopLevelTypes: { other: 1 } } })), /^i /);
  }

  const keys = (overrides, tab = 'overview') => stripAnsi(panelChrome(overrides, 128, 20, tab).bottom[0]);
  assert.match(keys({}), /j\/k.+Enter.+\/.+Tab.+Esc\/q/);
  for (let width = 7; width <= 160; width++) {
    const line = panelKeyBar({}, 'current', width, '2/3');
    assert.ok(visualLength(line) <= width);
    if (width >= 30) assert.match(stripAnsi(line), /j\/k 2\/3.+Esc\/q/);
  }
  assert.match(keys({}, 'current'), /i .+a .+P .+r .+Tab/);
  assert.match(keys({}, 'attention'), /n\/N/);
  assert.match(keys({}, 'attention'), zh ? /f 总览/ : /f overview/);
  assert.match(keys({}), zh ? /f 在线待办.*n\/N/ : /f peers.*n\/N/);
  const selected = row => keys({ overview: { sessions: [row], updatedAt: new Date() } });
  assert.doesNotMatch(selected({ id: 'log' }), /Enter/);
  assert.doesNotMatch(selected({ id: 'stopped', tmuxSession: 'old', turnActivity: { phase: 'exited' } }), /Enter/);
  assert.match(selected({ id: 'live', tmuxSession: 'live' }), /Enter/);
  assert.doesNotMatch(keys({}, 'agents'), /Enter/);
  assert.doesNotMatch(keys({ sessionHistory: { entries: [] } }, 'history'), /Enter/);
  assert.match(keys({ sessionHistory: { entries: [{}] } }, 'history'), /Enter/);
  assert.match(keys({ overviewSearch: 'example' }), zh ? /Esc 清除搜索/ : /Esc clear search/);
  for (const page of [{ inspectionVisible: true }, { helpVisible: true }, { planPage: 0 }]) {
    assert.match(keys(page), zh ? /j\/k 翻页.+Esc\/q 返回/ : /j\/k page.+Esc\/q back/);
  }
  for (const editor of [{ overviewSearching: true }, { labelDraft: '' }]) {
    const { hit, top } = panelChrome(editor, 112, 18, 'overview');
    assert.doesNotMatch(top[0], /\?/);
    for (let column = 1; column <= 112; column++) assert.equal(hit(column, 1), undefined);
    assert.match(keys(editor), /Enter.+Ctrl\+U.+Esc /);
    assert.doesNotMatch(keys(editor), /j\/k|Esc\/q|Tab/);
  }
  const header = panelChrome({}, 100, 20, 'current').top[0];
  if (process.env.CODEX_HUD_HIGH_CONTRAST === '1') assert.match(header, /\x1b\[7m/);
  else if (!mono && !ascii) assert.match(header, zh ? /48;2;36;44;66/ : /48;2;226;234;248/);
}
