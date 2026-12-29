import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { until, withNativeWrapper } from '../helpers/native-wrapper-fixture.mjs';
import { currentPanel } from '../helpers/panel-lease.mjs';
import { describeFooter, footerIssue, footerLine } from '../../dist/statusline/health.js';
import { refreshRequest } from '../../dist/panel/health.js';

const now = Date.now();
const build = 'a'.repeat(64);
const current = describeFooter('shared', 'override', { visible: 'native' }, { at: now, build }, build);
assert.equal(current.requestBuild, 'current');
assert.equal(footerIssue(current), undefined);
assert.match(footerIssue({ ...current, visible: 'classic' }).message, /\/statusline and your launch options/);
assert.equal(footerIssue({ ...current, visible: 'failed' }).code, 'footer-failed');
assert.equal(describeFooter('shared', 'override', { visible: 'unknown' }, { at: 1, build }, build).requestBuild, 'unknown');
const stale = describeFooter('shared', 'override', { visible: 'native' }, { at: 1, build, phase: 'ready',
  quota: { pool: 'codex', windows: [{ name: '7d', left: 23 }] } }, build);
assert.equal(stale.lastSeenBuild, 'current');
assert.equal(stale.requestFresh, false);
assert.equal(stale.phase, undefined);
assert.equal(stale.quota, undefined);
assert.equal(footerIssue(stale), undefined);
const previous = { at: now, build, phase: 'ready', quota: { pool: 'codex', windows: [{ name: '7d', left: 23 }] } };
const switching = describeFooter('shared', 'override', { visible: 'native', transitioning: true }, previous, build);
const initializing = describeFooter('shared', 'override', { visible: 'unknown', transitioning: true }, previous, build);
refreshRequest({ result: { footer: initializing }, build }, previous);
assert.equal(initializing.visible, 'unknown');
assert.equal(initializing.quota, undefined);
assert.equal(initializing.requestFresh, false);
refreshRequest({ result: { footer: switching }, build }, previous);
assert.equal(switching.visible, 'native');
assert.equal(switching.phase, undefined);
assert.equal(switching.quota, undefined);
assert.equal(switching.requestFresh, false);
assert.match(footerLine('%1', switching), /binding pending/);
assert.equal(footerIssue(describeFooter('shared', 'override', { visible: 'native' },
  { at: now, build: 'b'.repeat(64) }, build)).code, 'footer-outdated');

await withNativeWrapper(async ({ root, launch, tmux, control, env }) => {
  tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'unrelated', 'exec sleep 180');
  // Draw a real cursor and empty prompt in the fixture's exact CLI process.
  // Change only the screen. The observer and binding remain verified.
  const cli = path.join(root, 'bin/codex');
  const file = path.join(env.HOME, 'screen');
  fs.appendFileSync(cli, `
const fs = require('node:fs');
let before;
setInterval(() => {
  if (!fs.existsSync(process.env.HOME + '/screen')) return;
  const body = fs.readFileSync(process.env.HOME + '/screen', 'utf8');
  if (body !== before) process.stdout.write(body);
  before = body;
}, 40);
`);
  const a = await launch();
  const personal = 'my own tmux clock %H:%M';
  tmux('set-option', '-t', a.main, 'status-right', personal);
  const check = async (lines, expected, failure, draft = '') => {
    const h = Number(tmux('display-message', '-pt', a.main, '#{pane_height}'));
    const y = h - 2 - lines.length;
    const prompt = draft || 'Ask Codex to do anything';
    const frame = ['────', '› ' + prompt, '────', ...lines, '  ← for agents · ? for shortcuts'];
    fs.writeFileSync(file, '\x1b[2J\x1b[' + (y - 1) + ';1H' + frame.join('\r\n') +
      '\x1b[' + y + ';' + (draft ? 6 : 3) + 'H\x1b[?25h');
    await until(() => {
      const rendered = tmux('capture-pane', '-pt', a.main);
      return rendered.includes(prompt) && rendered.includes(lines[0]);
    }, 'screen not painted');
    const text = control(['--doctor', '--strict', '--json'], env, failure ? 1 : 0);
    const report = JSON.parse(text);
    assert.equal(report.summary.fresh, 1);
    assert.equal(report.summary.observers, 1);
    assert.equal(report.summary.footers[expected], 1);
    assert.deepEqual(Object.keys(report.summary.footers).sort(), ['builds', 'classic', 'failed', 'native', 'unknown']);
    assert.equal(report.panes[0].footer.launch, 'override');
    assert.equal(report.panes[0].footer.provider, 'embedded');
    assert.equal(report.panes[0].footer.visible, expected);
    assert.equal(report.strict.ok, !failure);
    if (failure) assert.ok(report.strict.issues.some(i => i.code === failure));
    assert.doesNotMatch(text, /SECRET/);
    assert.match(control(['--list']), new RegExp('footer ' + expected));
    assert.equal(tmux('display-message', '-pt', a.main, '#{status-right}'), personal);
    a.assertIntact();
    return report.panes[0].footer;
  };
  // A new transcript can appear before the first provider request. Open
  // Current while Codex itself is still painting its initialization line.
  const pending = await check(['  Initializing status line…'], 'unknown');
  assert.equal(pending.transitioning, true);
  const channel = tmux('display-message', '-pt', a.main, '#{@codex_hud_channel}');
  const panel = await currentPanel(channel, a.main, until);
  try {
    await panel.see(/Syncing session/);
    panel.key('ir');
    await panel.see(/Syncing session\s+[1-9]\d*s/);
    assert.doesNotMatch(panel.transcript(), /\[Current\]|Title:|CTX /);
  } finally { panel.close(); }
  for (const lines of [['  Initializing status', '  line…'], ['  Initializing', '  status line…']]) {
    const folded = await check(lines, 'unknown');
    assert.equal(folded.transitioning, true);
    const narrow = await currentPanel(channel, a.main, until);
    try {
      await narrow.see(/Syncing session/);
      assert.doesNotMatch(narrow.transcript(), /\[Current\]|Title:|CTX /);
    } finally { narrow.close(); }
  }
  await check(['  GPT · Ready SECRET'], 'classic', 'footer-default');
  await check(['  ✦ GPT Ready', '  CTX 已用 ▮▮▮ 23%'], 'native');
  tmux('copy-mode', '-t', a.main);
  const tiny = await currentPanel(channel, a.main, until, 19, 9);
  try {
    await tiny.see(/r retry  Esc close/);
    assert.match(tiny.transcript(), /Copy mode/i);
    assert.match(tiny.transcript(), /reopen/);
    assert.doesNotMatch(tiny.transcript(), /\[Current\]|Title:|CTX /);
  } finally { tiny.close(); }
  const copying = await currentPanel(channel, a.main, until);
  try {
    await copying.see(/copy mode/i);
    copying.key('irr');
    const report = JSON.parse(control(['--doctor', '--json']));
    assert.equal(report.panes[0].footer.reason, 'copy-mode');
    assert.equal(tmux('display-message', '-pt', a.main, '#{pane_in_mode}'), '1');
    assert.doesNotMatch(copying.transcript(), /\[Current\]|Title:|CTX /);
    tmux('send-keys', '-t', a.main, '-X', 'cancel');
    copying.key('r');
    await copying.see(/\[Current\]/);
    a.assertIntact();
  } finally { copying.close(); }
  await check(['  Status line unavailable · /statusline'], 'failed', 'footer-failed');
  assert.equal((await check(['  GPT · Ready'], 'unknown', null, 'SECRET draft')).reason, 'composer');
  const share = control(['--doctor', '--share']);
  assert.doesNotMatch(share, /SECRET|footer-default/);
  assert.equal(JSON.parse(share).sessions.footers.unknown, 1);
});
console.log('test-footer-health: PASS (healthy observer, fallback, unavailable, visible, private draft)');
