import assert from 'node:assert/strict';
import { visualLength } from '../../dist/render/colors.js';
import { nativeUsageRow } from '../../dist/statusline/format.js';
import { renderStatusline } from '../../dist/statusline/render.js';
import { statuslineFixture } from '../fixtures/statusline.mjs';

const { state, data } = statuslineFixture();
const weekly = structuredClone(state);
delete weekly.account.rate_limits[0].primary_limit;
weekly.thread.agent.state = 'ready';
weekly.thread.permissions.display_name = 'Full access';
const working = structuredClone(weekly);
working.thread.agent.state = 'working';
const styles = [
  { color: true, ascii: false, nerd: true }, { color: true, ascii: false, chinese: true },
  { color: true, ascii: false, light: true }, { color: false, ascii: true },
];
const plain = line => line.map(cell => cell.value).join('');
// Real panes lose two columns on each side of the Codex compositor.
const rows = (snapshot, reading, width, height, style = styles[0]) =>
  renderStatusline(snapshot, { now: data.now, ...reading }, width - 4, style, height);

for (const style of styles) {
  const zh = style.chinese;
  const warning = elapsed => rows(weekly, { bindingStatus: 'unavailable', keys: 'HS',
    statusSince: data.now - elapsed }, 132, 21, style).map(plain).join(' ');
  assert.match(warning(12_000), zh ? /采集器未连接 12s 面板按 i/ : /Unlinked 12s panel i/);
  assert.doesNotMatch(warning(100), /panel i|面板按 i/);
  assert.match(warning(90_000), /1m/);
  for (const [bindingStatus, badge] of [
    ['failed', zh ? '读取失败' : 'Log error'], ['unavailable', zh ? '未连接' : 'Unlinked'],
    ['scanning', zh ? '同步中' : 'Syncing'], ['ambiguous', zh ? '多窗口' : 'Multi-pane'],
    ['pending', zh ? '绑定中' : 'Binding'],
  ]) {
    for (const height of [14, 15, 18, 40]) {
      const lines = rows(weekly, { bindingStatus }, 32, height, style).map(plain);
      assert.ok(lines.join(' ').includes(badge), lines.join(' / '));
      assert.match(lines.at(-1), /CTX 38%.*7d .*42%/);
      assert.ok(nativeUsageRow(lines.at(-1)));
    }
  }
  const busy = rows(working, { ...data, keys: 'HS' }, 139, 45, style);
  const idle = rows(weekly, { details: true, keys: 'HS' }, 139, 45, style);
  for (const view of [busy, idle]) {
    const usage = plain(view[1]);
    assert.match(usage, /CTX .*38%.*7d .*42%.*Full access/);
    assert.doesNotMatch(usage, /5h/);
    assert.equal(usage.indexOf('Full access'), plain(busy[1]).indexOf('Full access'));
    const bar = usage.match(/[▮▯#-]{2,}/g);
    assert.equal(bar.length, 2);
    if (style.light) assert.ok(bar.every(value => /▮+▯+/.test(value)));
    assert.ok(bar.every(value => value.length > 11));
    assert.match(plain(view.at(-1)), zh ? /⌃B ⇧H 总览 · ⇧S 详情/ : style.ascii ? /C-b H Overview \/ S Details/ : /⌃B ⇧H Overview · ⇧S Details/);
    assert.equal(plain(view.at(-1)).match(/⌃B|C-b/g).length, 1);
  }
  if (style.color) {
    const full = busy[1].find(c => c.value === 'Full access');
    assert.ok(full.bold && full.color);
    assert.notEqual(full.color, busy[1][0].color);
  }
  const solo = rows(working, { startedAt: data.now - 2000, mcps: 3, skills: 1 }, 114, 40, style);
  assert.match(plain(solo[1]), /7d .*Full access/);
  assert.match(plain(solo[2]), /MCP 3.*1.*2s/);
  assert.match(plain(rows(working, {}, 139, 14, style)[0]), /7d .*Full access/);
}

// A meter upgrade must not truncate a name that already fit. In particular,
// a shared 90-column Chinese pane used to cut model-alpha despite spare room.
for (const style of [...styles, { color: false, ascii: true, chinese: true }]) {
  for (const name of ['model-alpha', 'GPT-6.3 Astra']) {
    const pane = structuredClone(state);
    pane.thread.model.display_name = name;
    let seen = false;
    for (let width = 32; width <= 128; width++) {
      const line = plain(rows(pane, { bindingStatus: 'ambiguous' }, width, 13, style)[0]);
      assert.ok(visualLength(line) <= width - 4, line);
      if (seen || (name === 'model-alpha' && width === 90)) assert.ok(line.includes(name), width + ' ' + line);
      seen ||= line.includes(name);
    }
    assert.ok(seen);
  }
}

// Rendering a tick must not move the allowance, permission or shortcut
// when token counts and reset clocks cross digit boundaries.
for (const style of styles) {
  for (const paneWidth of [94, 114, 139]) {
    let slots;
    for (const percent of [0, 1, 38, 100]) {
      const updated = structuredClone(weekly);
      updated.thread.usage.context = { used_tokens: percent * 5000, context_window_size: 500000, used_percentage: percent };
      const quota = updated.account.rate_limits[0].secondary_limit;
      quota.used_percent = 100 - percent;
      quota.resets_at = data.now / 1000 + percent * 3600 + 130;
      const line = plain(rows(updated, { details: true, keys: 'HS' }, paneWidth, 40, style)[1]);
      const next = ['7d', 'Full access', style.ascii ? 'C-b' : '⌃B'].map(text => line.indexOf(text));
      assert.ok(next[0] > 0 && next[1] > next[0], line);
      slots ??= next;
      assert.deepEqual(next, slots, line);
    }
  }
}

const full = structuredClone(state);
full.thread.usage.context.used_percentage = 100;
full.account.rate_limits[0].primary_limit.used_percent = 0;
full.account.rate_limits[0].secondary_limit.used_percent = 0;
const depleted = structuredClone(state);
depleted.account.rate_limits[0].secondary_limit.used_percent = 100;
for (const snapshot of [state, full, depleted, weekly]) {
  for (const style of styles) {
    for (const bindingStatus of ['failed', 'unavailable']) {
      for (let width = 12; width <= 84; width++) {
        for (const height of [14, 15, 21]) {
          const lines = rows(snapshot, { bindingStatus }, width, height, style).map(plain);
          const all = lines.join(' / ');
          assert.ok(lines.every(line => line.length && visualLength(line) <= width - 4), width + ' ' + all);
          const usage = lines[height < 15 ? 0 : 1];
          assert.ok(nativeUsageRow(usage), all);
          assert.match(all, /Log error|Unlinked|读取失败|未连接|!|失败|断联/);
          if (snapshot === depleted) assert.match(usage, /7d .*0%/);
          if (width >= 32) {
            assert.match(usage, /C(?:TX )?(?:已用 )?(?:[#▮▯-]+ )?(?:38|100)%/);
            assert.match(usage, /7d .*%/);
            if (snapshot !== weekly) assert.match(usage, /5h .*%/);
          }
        }
      }
    }
  }
}

// On an extremely narrow one-row display, ordinary synchronization
// must still look different from a failure, including in ASCII mode.
for (const style of styles) {
  for (const [bindingStatus, symbol] of [['scanning', '~'], ['pending', '~'], ['ambiguous', 'M'], ['failed', '!'], ['unavailable', '!']]) {
    const line = plain(rows(depleted, { bindingStatus }, 12, 14, style)[0]);
    assert.equal(line, '7d 0% ' + symbol);
    assert.ok(nativeUsageRow(line));
  }
}

// A custom one-letter profile can fit the tail of a narrow C— row while
// a whole quota is still missing. Keep that row machine-recognizable.
const starting = structuredClone(full);
starting.thread.usage.context = {};
starting.thread.permissions.display_name = 'A';
for (let width = 12; width <= 28; width++) {
  const line = plain(rows(starting, {}, width, 15)[1]);
  assert.ok(nativeUsageRow(line), line);
}

console.log('test-footer-priorities: PASS');
