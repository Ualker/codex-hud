import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { visualLength } from '../../dist/render/colors.js';
import { renderStatusline, toUiTree } from '../../dist/statusline/render.js';
import { measurements, OutputRate } from '../../dist/statusline/snapshot.js';
import { detailLines, Popup } from '../../dist/statusline/details.js';
import { statuslineFixture } from '../fixtures/statusline.mjs';

const { state, data } = statuslineFixture();
const plain = lines => lines.map(line => line.map(c => c.value).join(''));
const wide = renderStatusline(state, data, 108);
const [top, usage, activity] = plain(wide);
assert.match(top, /GPT-6\.2 high ϟ.*codex-hud.*main.*● Working.*48\.6 tok\/s.*TTFT 1\.2s.*Cache 94%/);
assert.match(usage, /CTX .*38% .*190k\/500k.*5h .*64% ↻2h15m.*7d .*42% ↻3d6h/);
assert.match(activity, /Agents 2.*review.*tests.*MCP 3.*Skills 1.*⌃B ⇧S/);
assert.equal(new Set(wide[0].map(c => c.background).filter(Boolean)).size, 4);
const narrow = plain(renderStatusline(state, data, 44));
assert.match(narrow[0], /high .*main.*Working/);
assert.doesNotMatch(narrow[0], /codex-hud|tok\/s/);
assert.match(narrow[1], /38% .*5h 64% .*7d 42%/);
assert.match(narrow[2], /Agents 2.*MCP 3.*Skills 1.*48.6 tok\/s/);
const idle = structuredClone(state);
idle.thread.agent.state = 'ready';
assert.equal(renderStatusline(idle, data, 90).length, 3, 'keep active agents visible');
const quiet = plain(renderStatusline(idle, { now: data.now }, 90));
assert.equal(quiet.length, 2);
assert.match(quiet[0], /✓ Ready/);
assert.doesNotMatch(quiet.join(''), /tok\/s|TTFT|Agents|⌃B/);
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
  background.publish(other, data);
  assert.deepEqual(readdirSync(dir).sort(), [name(other), separate].sort());
  foreground.publish(state, data);
  background.close();
  assert.deepEqual(readdirSync(dir).sort(), [name(state), separate].sort(), 'rapid return to a live provider');
  foreground.close();
  assert.deepEqual(readdirSync(dir), [separate], 'only this Codex PID can be retired');
  assert.equal(foreground.publish({ thread: { id: '../bad' } }, data), false);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
for (const [s, d] of [[state, data], [unsafe, long], [idle, { now: data.now }]]) {
  for (const style of [{ ascii: false, color: true }, { ascii: true, color: false }]) {
    for (let columns = 1; columns <= 160; columns++) {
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
