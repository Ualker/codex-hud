import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { setTimeout as pause } from 'node:timers/promises';
import { join } from 'node:path';
import { visualLength } from '../../dist/render/colors.js';
import { renderStatusline, toUiTree } from '../../dist/statusline/render.js';
import { nativeUsageRow } from '../../dist/statusline/format.js';
import { measurements, OutputRate } from '../../dist/statusline/snapshot.js';
import { detailLines, Popup } from '../../dist/statusline/details.js';
import { statuslineFixture } from '../fixtures/statusline.mjs';
import { colorSettings, footerColors, metricOrder } from '../../dist/utils/terminal-style.js';

const { state, data } = statuslineFixture();
const plain = lines => lines.map(line => line.map(c => c.value).join(''));
const wide = renderStatusline(state, data, 108);
const [top, usage, activity] = plain(wide);
// Codex 0.180 clips statusline trees to 1, 2 or 3 rows in short terminals.
const readyShort = structuredClone(state);
readyShort.thread.agent.state = 'ready';
for (const [height, limit] of [[7, 1], [13, 1], [14, 1], [15, 2], [20, 2], [21, 3], [40, 3]]) {
  for (const style of [{ color: true, ascii: false }, { color: true, ascii: false, nerd: true, chinese: true },
    { color: true, ascii: true }, { color: false, ascii: false }]) {
    for (const [snapshot, info, stable] of [[state, data, false], [readyShort, { now: data.now }, true],
      [readyShort, { now: data.now }, false]]) {
      const active = stable || snapshot === state;
      for (const cols of [32, 44, 67, 76, 110, 136]) {
        const rows = renderStatusline(snapshot, info, cols, { ...style, stableHeight: stable }, height);
        assert.equal(rows.length, Math.min(limit, active ? 3 : 2), String(height));
        const text = plain(rows);
        assert.ok(text.every(line => visualLength(line) <= cols), JSON.stringify(text));
        assert.match(text[limit === 1 ? 0 : 1], /^CTX .*38%.*5h .*64%.*7d .*42%/);
        if (cols === 110) assert.match(text[0], /GPT-6\.2 high/);
        if (!style.color) assert(rows.flat().every(c => Object.keys(c).length === 1));
        if (!style.color || style.ascii) assert.doesNotMatch(text.join(''), /[^\x20-\x7e]/);
      }
    }
  }
}
const withMetrics = (columns, value) => plain(renderStatusline(state, data, columns, {
  color: true, ascii: false, metrics: metricOrder(value),
}));
assert.match(withMetrics(150, 'cache, speed,ttft')[0], /Cache 94%.*tok\/s.*TTFT/);
assert.throws(() => metricOrder('cache,cache'), /CODEX_HUD_METRICS/);
assert.throws(() => metricOrder('latency'), /CODEX_HUD_METRICS/);
const colors = footerColors('ctx=#71DDFF, 5h=#84EECC, 7d=#ABCDEF');
assert.equal(colorSettings(colors), 'ctx=#71DDFF,5h=#84EECC,7d=#ABCDEF');
for (const bad of ['ctx=red', 'ctx=#71DDFF,ctx=#000000', 'danger=#FF0000', 'ctx=#0000000', 'ctx=#000000\x1b[30m']) {
  assert.throws(() => footerColors(bad), /CODEX_HUD_COLORS/);
}
const tint = (snapshot, highContrast = false) =>
  renderStatusline(snapshot, data, 110, { ascii: false, color: true, colors, highContrast })[1];
assert.equal(tint(state).find(c => c.value === '38%').color, colors.ctx);
assert.equal(tint(state).find(c => c.value === '64%').color, colors['5h']);
assert.equal(tint(state).find(c => c.value === '42%').color, colors['7d']);
assert.notEqual(tint(state, true).find(c => c.value === '38%').color, colors.ctx);
for (let width = 1; width <= 160; width++) {
  assert.doesNotMatch(withMetrics(width, 'none').join(''), /tok\/s|TTFT|Cache/);
  const chosen = withMetrics(width, 'ttft,cache');
  assert.doesNotMatch(chosen.join(''), /tok\/s/);
  assert.ok(chosen.every(line => visualLength(line) <= width));
}
assert.match(top, /GPT-6\.2 high ϟ.*codex-hud.*main.*● Working.*48\.6 tok\/s.*TTFT 1\.2s.*Cache 94%/);
assert.match(usage, /CTX .*38% .*190k\/500k.*5h .*64% ↻2h15m.*7d .*42% ↻3d6h/);
assert.match(activity, /Agents 2.*review.*tests.*MCP 3.*Skills 1.*⌃B ⇧S/);
assert.equal(new Set(wide[0].map(c => c.background).filter(Boolean)).size, 4);
// SSH terminals can support Powerline separators without providing the
// Font Awesome folder. No part of the default ribbon requires a patched font.
const privateGlyph = /\p{Private_Use}/u;
assert.doesNotMatch(plain(wide).join(''), privateGlyph);
assert.match(top, /codex-hud.*git main/);
assert.match(usage, /▮/);
const nerd = { ascii: false, color: true, nerd: true };
assert.match(plain(renderStatusline(state, data, 108, nerd))[0], /\ue0bc.*\uf07b codex-hud.*\ue0a0 main.*\ue0b0/);
for (const style of [{ ...nerd, ascii: true }, { ...nerd, color: false }]) {
  const lines = plain(renderStatusline(state, data, 108, style)).join(' ');
  assert.doesNotMatch(lines, /[^\x20-\x7e]/);
  assert.match(lines, /Fast.*codex-hud.*main.*Working/);
}
const narrow = plain(renderStatusline(state, data, 44));
assert.match(narrow[0], /high .*codex-hud.*Working/);
assert.doesNotMatch(narrow[0], /main|tok\/s/);
assert.match(plain(renderStatusline(state, { ...data, branch: 'fix-ui' }, 44))[0], /git fix-ui.*Working/);
assert.match(narrow[1], /CTX 38% used .*5h left 64% .*7d left 42%/);
assert.match(narrow[2], /Agents 2.*MCP 3.*Skills 1.*48.6 tok\/s/);
const persistent = structuredClone(state);
persistent.thread.model = { display_name: 'GPT-6.3 Astra', reasoning_level: 'persistent', service_tier: 'priority' };
for (const cols of [32, 35, 40, 44, 52, 68, 96]) {
  const [model] = plain(renderStatusline(persistent, data, cols));
  assert.match(model, /GPT-6\.3.* persistent.*Working/, cols + ' cols: ' + model);
  if (cols >= 44) assert.match(model, /GPT-6\.3 Astra persistent/);
}
assert.match(usage, /38% used.*5h left.*7d left/);
const progressing = { ...data, startedAt: data.now - 42000, plan: { done: 2, total: 3 } };
assert.match(plain(renderStatusline(state, progressing, 112))[2], /Agents 2.*Plan 2\/3.*Turn 42s/);
const crowded = { ...progressing, agents: ['first agent with a long name', 'second agent with a long name'] };
assert.match(plain(renderStatusline(state, crowded, 68))[2], /Agents 2.*Plan 2\/3.*MCP 3.*Skills 1.*Turn 42s/);
const slower = plain(renderStatusline(state, { ...data, tps: 1 }, 108))[0];
assert.equal(slower.indexOf('TTFT'), top.indexOf('TTFT'), 'speed changes should not move latency and cache');
const rollover = structuredClone(state);
rollover.thread.usage.context = { used_tokens: 500000, context_window_size: 500000, used_percentage: 100 };
rollover.account.rate_limits[0].primary_limit.used_percent = 0;
rollover.account.rate_limits[0].secondary_limit.resets_at = data.now / 1000 + 59 * 60;
for (const cols of [60, 80, 89, 96, 110]) {
  const meters = s => plain(renderStatusline(s, data, cols))[1].match(/[▮▯]+/g).map(value => value.length);
  assert.equal(meters(state).length, 3);
  assert.equal(plain(renderStatusline(state, data, cols))[1].match(/▮+▯+/g).length, 3);
  assert.deepEqual(meters(rollover), meters(state), 'digit and countdown changes must not resize meters');
}
const zh = { ascii: false, color: true, chinese: true };
const translated = plain(renderStatusline(persistent, progressing, 126, zh));
assert.match(translated[0], /GPT-6\.3 Astra persistent.*工作中.*缓存/);
assert.match(translated[1], /已用.*5h 剩余.*7d 剩余/);
assert.match(translated[2], /子代理 2.*计划 2\/3.*本轮 42s.*详情/);
for (const cols of [48, 60, 89, 90, 114, 120, 139]) {
  const english = plain(renderStatusline(persistent, progressing, cols));
  const chinese = plain(renderStatusline(persistent, progressing, cols, zh));
  assert.match(english[1], /CTX .*38% used .*5h left .*64% .*7d left .*42%/);
  assert.match(chinese[1], /CTX 已用 .*38% .*5h 剩余 .*64% .*7d 剩余 .*42%/);
  for (const text of [english, chinese]) assert.doesNotMatch(text.join(' '), privateGlyph);
}
for (const cols of [28, 31, 32]) {
  assert.equal(plain(renderStatusline(state, data, cols))[1], 'CTX 38% │ left 5h 64% 7d 42%');
  assert.equal(plain(renderStatusline(state, data, cols, zh))[1], 'CTX 38% │ 剩余 5h 64% 7d 42%');
}
for (const cols of [33, 35, 36, 39]) {
  assert.equal(plain(renderStatusline(state, data, cols))[1], 'CTX 38% used │ left 5h 64% 7d 42%');
  assert.equal(plain(renderStatusline(state, data, cols, zh))[1], 'CTX 已用 38% │ 剩余 5h 64% 7d 42%');
}
assert.match(plain(renderStatusline(state, data, 38, zh, 14))[0], /7d 42%.*工作中/);
assert.match(plain(renderStatusline(state, data, 48, undefined, 14))[0], /7d 42%.*GPT-6.2.*Working/);
for (let cols = 62; cols <= 130; cols++) {
  const [row] = plain(renderStatusline(state, data, cols, { color: true, ascii: false, highContrast: true }, 14));
  assert.equal(row.match(/▮+▯+/g)?.length, 3, row);
  assert.ok(nativeUsageRow(row));
  assert.ok(visualLength(row) <= cols);
}
for (const style of [zh, nerd, { color: true, ascii: false }, { color: false, ascii: true }]) {
  for (let cols = 23; cols <= 27; cols++) {
    assert.equal(plain(renderStatusline(state, data, cols, style))[1], 'CTX 38% ' + (style.ascii ? '|' : '│') + ' 5h 64% 7d 42%');
  }
  for (const height of [14, 15, 21]) for (let cols = 19; cols <= 140; cols++) {
    const row = plain(renderStatusline(state, data, cols, style, height))[height === 14 ? 0 : 1];
    assert.doesNotMatch(row, /38% (?:left|剩余)/);
    if (row.includes('left 5h') || row.includes('剩余 5h')) {
      const mini = /^CTX (?:已用 )?(?:▮▯▯|#--) 38%/.test(row);
      const meter = mini ? style.ascii ? '#- ' : '▮▯ ' : '';
      const label = style.chinese ? '剩余' : 'left';
      assert.ok(row.includes((style.ascii ? '|' : '│') + ' ' + label + ' 5h ' + meter + '64% 7d ' + meter + '42%'), row);
    }
    assert.ok(visualLength(row) <= cols);
  }
}
assert.match(detailLines(state, data, zh).join(' '), /状态  工作中.*模型  GPT-6\.2/);
for (const style of [{ ascii: true, color: true }, { ascii: false, color: false }]) {
  const lines = detailLines(state, data, style).join(' ');
  assert.match(lines, /~ 2h15m/);
  assert.doesNotMatch(lines, /[^\x20-\x7e]/);
}
assert.doesNotMatch(plain(renderStatusline(state, data, 106, { color: false, ascii: false })).join(' '), /[^\x20-\x7e]/);
const exhausted = structuredClone(state);
exhausted.account.rate_limits[0].secondary_limit.used_percent = 100;
assert.notEqual(tint(exhausted).find(c => c.value === '0%').color, colors['7d'], 'danger always wins');
for (const cols of [8, 16, 20, 24, 44, 80, 117]) {
  const text = plain(renderStatusline(exhausted, data, cols))[1];
  assert.match(text, /7d .*?0%/, cols + ' cols: ' + text);
  assert.doesNotMatch(text, /…/);
}
const nearlyEmpty = structuredClone(state);
nearlyEmpty.thread.usage.context.used_percentage = 1;
assert.equal(renderStatusline(nearlyEmpty, data, 128)[1].find(c => c.value.startsWith('▮')).value, '▮');
const warning = renderStatusline(exhausted, data, 128)[1].find(c => c.value === '0%');
assert.notEqual(warning.color, wide[1].find(c => c.value === '42%').color);
const measured = structuredClone(state);
function contextLine(used_tokens, context_window_size, used_percentage) {
  measured.thread.usage.context = { used_tokens, context_window_size, used_percentage };
  return plain(renderStatusline(measured, data, 140))[1];
}
assert.match(contextLine(35100, 258400, 9), /9% used  23\.1k\/246\.4k/);
assert.match(contextLine(35100, 258400), /9% used  23\.1k\/246\.4k/);
assert.match(contextLine(35100, 258400, 14), /14% used  35\.1k\/258\.4k/);
const otherBasis = contextLine(35100, 258400, 52);
assert.match(otherBasis, /52% used/);
assert.doesNotMatch(otherBasis, /\//, 'unknown provider basis must not show an unrelated fraction');
assert.match(contextLine(1180, 1200, 98), /98% used  1180\/1200/, 'rounding both counts to 1.2k is misleading');
const colorAt = used_percentage => {
  measured.thread.usage.context = { used_percentage };
  return renderStatusline(measured, data, 100)[1].find(c => c.value === used_percentage + '%').color;
};
assert.equal(colorAt(74), colorAt(0));
assert.notEqual(colorAt(74), colorAt(75));
assert.equal(colorAt(75), colorAt(89));
assert.notEqual(colorAt(89), colorAt(90));
function luminance(hex) {
  const [r, g, b] = hex.slice(1).match(/../g).map(part => parseInt(part, 16) / 255)
    .map(n => n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
for (const light of [true, false]) {
  const style = { color: true, ascii: false, light };
  for (const snapshot of [state, exhausted]) {
    const lines = renderStatusline(snapshot, progressing, 128, style);
    for (const { value, color, background } of lines.flat()) {
      if (!color || !/[a-z0-9%]/i.test(value)) continue;
      const a = luminance(color), b = luminance(background ?? (light ? '#ffffff' : '#0d1117'));
      const contrast = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      assert.ok(contrast >= 4.5, value + ' contrast ' + contrast);
    }
  }
  const high = renderStatusline(state, progressing, 128, { ...style, highContrast: true });
  const normal = renderStatusline(state, progressing, 128, style)[1].find(cell => cell.value.includes('▯'));
  const foreground = luminance(normal.color), background = luminance(light ? '#ffffff' : '#0d1117');
  assert.ok((Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05) >= 3);
  assert.equal(high[1][0].color, undefined, 'use terminal foreground for metadata');
  const track = high[1].find(cell => cell.value.includes('▯'));
  const ink = luminance(track.color);
  const surface = luminance(light ? '#ffffff' : '#0d1117');
  assert.ok((Math.max(ink, surface) + 0.05) / (Math.min(ink, surface) + 0.05) >= 4.5,
    'high contrast must also cover empty meter segments');
}
const idle = structuredClone(state);
idle.thread.agent.state = 'ready';
// When Codex omits thread.permissions (e.g. --remote unix:// + danger-full-access),
// fall back to verified runtime permission in both footer and Details while keeping
// native thread.permissions authoritative whenever present.
{
  const missingPerm = structuredClone(idle);
  delete missingPerm.thread.permissions;
  const fallbackRow = renderStatusline(missingPerm, { now: data.now, permission: 'Full Access' }, 110);
  assert.match(plain(fallbackRow)[1], /Full Access/);
  assert.equal(fallbackRow[1].find(c => c.value === 'Full Access')?.bold, true);
  assert.match(detailLines(missingPerm, { now: data.now, permission: 'Full Access' }).join('\n'), /Permissions  Full Access/);
  const nativeWins = structuredClone(idle);
  nativeWins.thread.permissions = { display_name: 'Read Only', type: 'managed', file_system: { type: 'restricted' }, network: 'restricted' };
  const nativeRow = plain(renderStatusline(nativeWins, { now: data.now, permission: 'Full Access' }, 110));
  assert.match(nativeRow[1], /Read Only/);
  assert.doesNotMatch(nativeRow[1], /Full Access/);
  assert.match(detailLines(nativeWins, { now: data.now, permission: 'Full Access' }).join('\n'), /Permissions  Read Only/);
}
assert.equal(renderStatusline(idle, data, 90).length, 3, 'keep active agents visible');
const quiet = plain(renderStatusline(idle, { now: data.now }, 90));
assert.equal(quiet.length, 2);
const steady = plain(renderStatusline(idle, { now: data.now, keys: 'HS', details: true }, 90, { ...zh, stableHeight: true }));
assert.equal(steady.length, 3);
assert.match(steady[2], /Workspace.*累计输出 8123.*总览.*详情/);
assert.match(plain(renderStatusline(idle, { now: data.now, bindingStatus: 'unavailable' }, 32)).join(' '), /Unlinked/);
assert.match(quiet[0], /✓ Ready/);
assert.doesNotMatch(quiet.join(''), /tok\/s|TTFT|Agents|⌃B/);
for (const [snapshot, status] of [[state, 'Working'], [idle, 'Ready']]) {
  for (const columns of [32, 48, 114]) {
    const pending = { now: data.now, bindingStatus: 'pending' };
    const lines = plain(renderStatusline(snapshot, pending, columns));
    assert.equal(lines.length, snapshot === idle ? 2 : 3);
    assert.match(lines[0], new RegExp('GPT-6.2 high.*' + status));
    assert.match(lines[1], /CTX .*38%.*5h .*64%.*7d .*42%/);
    assert.match(lines.join(' '), /Binding/);
    assert.match(plain(renderStatusline(snapshot, pending, columns, zh)).join(' '), /绑定中/);
  }
}
for (const agent of ['working', 'ready']) {
  const narrow = structuredClone(state);
  narrow.thread.agent.state = agent;
  narrow.thread.usage.context.used_percentage = 8;
  narrow.account.rate_limits[0].primary_limit.used_percent = 97;
  narrow.account.rate_limits[0].secondary_limit.used_percent = 91;
  const flags = ['Working', 'Ready', 'GPT-6.2', 'Multi-pane', '▮'];
  const seen = new Set();
  for (let width = 20; width <= 128; width++) {
    const [row] = plain(renderStatusline(narrow, { now: data.now, bindingStatus: 'ambiguous' }, width, undefined, 14));
    for (const flag of seen) assert.ok(row.includes(flag), width + ': ' + flag + ' disappeared');
    for (const flag of flags) if (row.includes(flag)) seen.add(flag);
    if (!seen.has('Multi-pane')) assert.doesNotMatch(row, /Working|Ready/);
  }
  assert.deepEqual([...seen].sort(), ['GPT-6.2', 'Multi-pane', agent === 'working' ? 'Working' : 'Ready', '▮'].sort());
}
const solo = { now: data.now, startedAt: data.now - 8000, plan: { done: 1, total: 3 } };
assert.match(plain(renderStatusline(state, solo, 80))[2], /Plan 1\/3/);
assert.match(plain(renderStatusline(state, { ...solo, plan: undefined }, 80))[2], /Turn 8s/);

const unsafe = structuredClone(state);
unsafe.thread.workspace.cwd = '/work/项目👩🏼‍💻'.repeat(30);
unsafe.thread.model.display_name = '\x1b[31m模型\u202e\n'.repeat(25);
unsafe.thread.name = '\x1b]8;;https://example.invalid\x07private title\x1b]8;;\x07';
unsafe.thread.permissions.display_name = 'token=secretvalue';
const long = { ...data, agents: ['测试'.repeat(100), 'e\u0301'.repeat(100)], branch: 'feat/用量'.repeat(20) };
const display = [...plain(renderStatusline(unsafe, long, 180)), ...detailLines(unsafe, long)].join(' ');
assert.doesNotMatch(display, /\x1b|\n|\u202e|secretvalue|example\.invalid/);
assert.match(display, /模型/);
process.env.CODEX_HUD_HIDE_TITLES = '1';
assert.doesNotMatch(detailLines(unsafe, long).join(' '), /private title/);
const dir = mkdtempSync(join(tmpdir(), 'hud-details-'));
try {
  const foreground = new Popup(dir);
  const background = new Popup(dir);
  const other = structuredClone(idle);
  other.thread.id = '01234567-89ab-7cde-abcd-ef0000000002';
  const name = s => s.thread.id + '.' + process.ppid + '.json';
  const separate = other.thread.id + '.' + process.pid + '.json';
  writeFileSync(join(dir, separate), 'other pane');
  assert.equal(foreground.publish(state, data), true);
  const file = join(dir, name(state));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(file)), detailLines(state, data));
  const firstVersion = statSync(file, { bigint: true }).ctimeNs;
  for (let tps = 0; tps <= 50; tps++) foreground.publish(state, { ...data, tps });
  assert.equal(statSync(file, { bigint: true }).ctimeNs, firstVersion, 'token bursts are coalesced');
  await pause(320);
  assert.deepEqual(JSON.parse(readFileSync(file)), detailLines(state, { ...data, tps: 50 }), 'publish the final frame');
  foreground.publish(state, { ...data, tps: 99 });
  foreground.publish(idle, data);
  assert.deepEqual(JSON.parse(readFileSync(file)), detailLines(idle, data), 'state changes are immediate');
  foreground.publish(state, data, undefined, false);
  const hidden = statSync(file, { bigint: true }).ctimeNs;
  foreground.publish(state, { ...data, tps: 77 }, undefined, false);
  await pause(340);
  assert.equal(statSync(file, { bigint: true }).ctimeNs, hidden, 'closed panels coalesce background writes');
  foreground.publish(state, { ...data, tps: 80 }, undefined, true);
  assert.deepEqual(JSON.parse(readFileSync(file)), detailLines(state, { ...data, tps: 80 }), 'opening a panel flushes the latest frame');
  foreground.publish(state, { ...data, tps: 81 }, undefined, false);
  await pause(1350);
  assert.deepEqual(JSON.parse(readFileSync(file)), detailLines(state, { ...data, tps: 81 }), 'a closed panel still delivers the trailing frame');
  background.publish(other, data);
  assert.deepEqual(readdirSync(dir).sort(), [name(other), separate].sort());
  foreground.publish(state, data);
  background.close();
  assert.deepEqual(readdirSync(dir).sort(), [name(state), separate].sort(), 'rapid return to a live provider');
  const replacement = new Popup(dir);
  foreground.publish(state, { ...data, tps: 1 });
  const newer = { ...data, branch: 'new-version' };
  replacement.publish(state, newer);
  await pause(320);
  assert.deepEqual(JSON.parse(readFileSync(file)), detailLines(state, newer), 'a queued write cannot reclaim the replacement');
  foreground.close();
  assert.deepEqual(JSON.parse(readFileSync(file)), detailLines(state, newer),
    'a retiring provider cannot remove its live replacement for the same thread and TUI');
  replacement.close();
  assert.deepEqual(readdirSync(dir), [separate], 'only this Codex PID can be retired');
  const late = new Popup(dir);
  assert.equal(late.publish(state, data, undefined, true, true), false);
  const confirm = late.confirmation();
  assert.deepEqual(readdirSync(dir), [separate], 'a managed draft waits for a live observer');
  background.publish(other, data);
  confirm(true);
  late.close();
  assert.deepEqual(readdirSync(dir).sort(), [name(other), separate].sort(),
    'a confirmation started before the handoff cannot revoke the new publication');
  background.close();
  // Two atomic replacements can reuse the first inode within a single
  // filesystem tick. Old timers, confirmations and cleanup still lose.
  for (let i = 0; i < 24; i++) {
    assert.equal(foreground.publish(state, data), true);
    assert.equal(late.publish(other, data, undefined, true, true), false);
    const pending = late.confirmation();
    assert.equal(replacement.publish(state, data), true);
    assert.equal(replacement.publish(state, newer), true);
    pending(true);
    foreground.close();
    late.close();
    assert.deepEqual(JSON.parse(readFileSync(file)), detailLines(state, newer));
    replacement.close();
  }
  assert.equal(foreground.publish({ thread: { id: '../bad' } }, data), false);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
for (const [s, d] of [[state, data], [unsafe, long], [idle, { now: data.now }], [idle, { now: data.now, bindingStatus: 'pending' }]]) {
  for (const style of [nerd, { ascii: false, color: true }, { ascii: true, color: false },
    { ascii: true, color: true }, { ...zh, light: true }, { ...zh, color: false }, { ...zh, stableHeight: true }]) {
    for (let columns = 1; columns <= 160; columns++) {
      const compact = plain(renderStatusline(s, d, columns, style, 13));
      assert.equal(compact.length, 1);
      assert.ok(compact[0] && visualLength(compact[0]) <= columns);
      if (columns >= 8) assert.ok(nativeUsageRow(compact[0]), compact[0]);
      const lines = renderStatusline(s, d, columns, style);
      for (const line of plain(lines)) {
        assert.ok(visualLength(line) <= columns, columns + ' cols: ' + line);
        assert.ok(line.length);
      }
      if (!style.color) assert.ok(lines.flat().every(cell => Object.keys(cell).join('') === 'value'));
      const ui = toUiTree(lines);
      assert.equal(ui.type, 'col');
      let nodes = 0, bytes = 0;
      function check(item, depth) {
        if (typeof item === 'string') { bytes += Buffer.byteLength(item); return; }
        nodes++;
        assert.ok(depth <= 16);
        assert.ok(['col', 'row', 'text'].includes(item.type));
        if (item.props.background) assert.equal(item.type, 'row');
        if (item.type === 'text') {
          assert.equal(item.props.preserveWhitespace, true);
          assert.equal(item.props.maxLines, undefined, 'Codex 0.180 trims the CTX separator when clamping text');
        }
        for (const child of item.children) check(child, depth + 1);
      }
      check(ui, 1);
      assert.ok(nodes <= 256 && bytes <= 16384);
    }
  }
}
const ascii = plain(renderStatusline(state, { ...data, details: false }, 108, { ascii: true, color: false })).join(' ');
assert.doesNotMatch(ascii, /[^\x20-\x7e]/);
assert.match(ascii, /CTX ####------- 38%/);
const { state: limits } = statuslineFixture();
const [pool] = limits.account.rate_limits;
[pool.primary_limit, pool.secondary_limit] = [pool.secondary_limit, pool.primary_limit];
const read = () => measurements(limits, data.now);
assert.deepEqual(read().quotas.map(q => q.name), ['5h', '7d']);
pool.secondary_limit.resets_at = data.now / 1000;
pool.primary_limit.used_percent = 100;
limits.account.rate_limits.unshift({ limit_id: 'other', primary_limit: state.account.rate_limits[0].primary_limit });
assert.deepEqual(read().quotas, [{ name: '7d', left: 0, reset: '3d6h' }]);
pool.limit_id = 'unrelated';
assert.deepEqual(read().quotas, []);
limits.thread.usage.total.cache_read_input_tokens = 0;
assert.equal(read().cache, 0);
limits.thread.usage.total.cache_read_input_tokens = 300000;
assert.equal(read().cache, undefined);
limits.thread.usage = { context: { used_tokens: 1000, context_window_size: 2000 } };
assert.equal(read().percent, 50);
limits.thread.usage.context = {};
assert.equal(read().percent, undefined);
assert.match(plain(renderStatusline(limits, { now: data.now }, 90))[1], /CTX —/);

const meter = new OutputRate();
function sample(ms, output_tokens, state = 'working') {
  return meter.update({ agent: { state }, usage: { total: { output_tokens } } }, ms);
}
assert.equal(sample(0, 20, 'ready'), undefined);
assert.equal(sample(100, 20), undefined);
assert.equal(sample(200, 25), undefined);
assert.equal(sample(600, 40), 40);
assert.equal(sample(4000, 40), undefined);
assert.equal(sample(10000, 40), undefined);
assert.equal(sample(12600, 160, 'ready'), 10, 'end-only updates include the full observed interval');
assert.equal(sample(20000, 160, 'ready'), 10);
assert.equal(sample(21000, 160), undefined);
assert.equal(sample(21500, 300, 'waiting'), undefined);
assert.equal(sample(26000, 400), undefined);
assert.equal(sample(27500, 10), undefined);
assert.equal(sample(38000, 400), undefined, 'missing redraws break the sample');
console.log('test-statusline: PASS');
