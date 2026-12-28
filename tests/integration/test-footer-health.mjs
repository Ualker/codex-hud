import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { until, withNativeWrapper } from '../helpers/native-wrapper-fixture.mjs';
import { describeFooter, footerIssue } from '../../dist/statusline/health.js';

const now = Date.now();
const build = 'a'.repeat(64);
const current = describeFooter('shared', 'migrated', { visible: 'native', compact: false }, { at: now, build }, build);
assert.equal(current.requestBuild, 'current');
assert.equal(footerIssue(current, '%1'), undefined);
assert.match(footerIssue({ ...current, visible: 'classic' }, '%1').message, /--migrate --target %1/);
assert.equal(footerIssue({ ...current, visible: 'failed' }, '%1').code, 'footer-failed');
assert.equal(describeFooter('shared', 'override', { visible: 'unknown', compact: false }, { at: 1, build }, build).requestBuild, 'unknown');
assert.equal(footerIssue(describeFooter('shared', 'override', { visible: 'native', compact: false },
  { at: now, build: 'b'.repeat(64) }, build), '%1').code, 'footer-outdated');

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
    assert.equal(report.summary.footers.compact, 0);
    assert.equal(report.panes[0].footer.provider, 'embedded');
    assert.equal(report.panes[0].footer.visible, expected);
    assert.equal(report.strict.ok, !failure);
    if (failure) assert.ok(report.strict.issues.some(i => i.code === failure));
    assert.doesNotMatch(text, /SECRET/);
    assert.match(control(['--list']), new RegExp('footer ' + expected));
    a.assertIntact();
  };
  await check(['  GPT · Ready SECRET'], 'classic', 'footer-default');
  await check(['  ✦ GPT Ready', '  CTX 已用 ▮▮▮ 23%'], 'native');
  await check(['  Status line unavailable · /statusline'], 'failed', 'footer-failed');
  await check(['  GPT · Ready'], 'unknown', null, 'SECRET draft');
  const share = control(['--doctor', '--share']);
  assert.doesNotMatch(share, /SECRET|footer-default/);
  assert.equal(JSON.parse(share).sessions.footers.unknown, 1);
});
console.log('test-footer-health: PASS (healthy observer, fallback, unavailable, visible, private draft)');
