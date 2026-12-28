import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { once } from 'node:events';
import { createConnection } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { PanelHost } from '../../dist/panel/host.js';
import { endpoint, control } from '../../dist/panel/endpoint.js';
import { nativeDetails } from '../../dist/panel/details.js';
import { settings, decodeSettings } from '../../dist/observer/settings.js';
import { stripAnsi, visualLength } from '../../dist/render/colors.js';

const pane = '%72';
const guard = setTimeout(() => { throw new Error('Panel protocol test timed out'); }, 15000);
let terminal, stopped;
const events = [];
const host = new PanelHost(pane, {
  prepare: () => delay(15),
  open: (view, output) => { events.push(view); terminal = output; output.write('ready'); },
  input: input => { events.push(input); terminal.write('input'); },
  resize: () => { events.push([terminal.columns, terminal.rows]); terminal.write('resize'); },
  close: () => events.push('dismiss'),
  stop: reload => { stopped = reload; },
});
await host.listen();
const socket = endpoint(host.channel);
const stat = fs.lstatSync(socket);
assert.equal(stat.mode & 0o777, 0o600);
assert.equal(stat.uid, process.getuid());
assert.ok(stat.isSocket());
assert.throws(() => endpoint('../' + host.channel), /Invalid HUD channel/);

const sockets = new Set();
const connect = async () => {
  const client = createConnection(socket);
  sockets.add(client);
  await once(client, 'connect');
  client.setEncoding('utf8');
  return client;
};
const frame = (...args) => JSON.stringify(args) + '\n';
const reject = async body => {
  const client = await connect();
  const closed = once(client, 'close');
  let read = '';
  client.on('data', data => { read += data; });
  client.write(body);
  await closed;
  assert.equal(read, '');
};
try {
  for (const invalid of [
    frame('current', '%73', 80, 20), frame('current', pane, 80, 20, 'extra'),
    frame('overview', pane, -1, 20), frame('overview', pane, 4096, 4096),
    frame('input', 'something'), frame('resize', 100, 50), frame('reload', pane, process.pid + 1),
    frame('stop', '%73', process.pid), frame('check', pane, String(process.pid)),
    frame('current', pane, 80.5, 20), 'null\n', '[]\n', '{bad\n', 'x'.repeat(65537),
  ]) await reject(invalid);
  assert.deepEqual(events, []);
  assert.equal(stopped, undefined);
  const client = await connect();
  const first = once(client, 'data');
  client.write('["over');
  client.write('view","%72",120,32]\n');
  assert.deepEqual(await first, ['ready']);
  const ack = once(client, 'data');
  client.write(frame('input', '你好\n\t') + frame('resize', 82, 40));
  await ack;
  assert.deepEqual(events, ['overview', '你好\n\t', [82, 40]]);
  assert.equal(terminal.columns, 82);
  assert.equal(terminal.rows, 40);
  await control(host.channel, 'check', pane, process.pid);
  await assert.rejects(control(host.channel, 'stop', pane, process.pid + 1), /did not confirm/);
  assert.equal(stopped, undefined);
  const busy = await connect();
  const notice = once(busy, 'data');
  busy.write(frame('current', pane, 120, 32) + frame('input', 'stolen'));
  assert.match((await notice)[0], /another terminal/);
  busy.destroy();
  await delay(15);
  assert.equal(events.length, 3);
  // A control message is legal only on a fresh socket. Dismiss a malformed
  // view without changing lifecycle or sending a key to the foreground TUI.
  const gone = once(client, 'close');
  client.write(frame('reload', pane, process.pid));
  await gone;
  assert.equal(stopped, undefined);
  assert.equal(events.at(-1), 'dismiss');

  const other = await connect();
  const ready = once(other, 'data');
  other.write(frame('current', pane, 40, 10) + frame('input', 'i') + frame('resize', 52, 30));
  await ready;
  const end = once(other, 'close');
  host.dismiss();
  host.dismiss();
  await end;
  assert.deepEqual(events.slice(-4), ['current', 'i', [52, 30], 'dismiss']);
  await control(host.channel, 'reload', pane, process.pid);
  assert.equal(stopped, true);
  await reject(frame('current', pane, 30, 10));
} finally {
  for (const client of sockets) client.destroy();
  host.close();
  clearTimeout(guard);
}
assert.equal(fs.existsSync(socket), false);

const original = settings({ CMUX_SOCKET_PASSWORD: 'private', PATH: 'bad', CODEX_HOME: '/tmp/a quoted home',
  CODEX_HUD_LABEL: '说明 $HOME', CHOKIDAR_USEPOLLING: 'on', CODEX_HUD_HIDE_TITLES: '1' });
const canonical = decodeSettings(original);
assert.deepEqual(canonical, { CODEX_HOME: '/tmp/a quoted home', CODEX_HUD_LABEL: '说明 $HOME',
  CHOKIDAR_USEPOLLING: '1', CODEX_HUD_HIDE_TITLES: '1' });
const reload = decodeSettings(settings({ CODEX_HOME: '/tmp/b', CHOKIDAR_USEPOLLING: 'false' }, original));
assert.deepEqual(reload, { ...canonical, CHOKIDAR_USEPOLLING: '0' });
assert.deepEqual(decodeSettings(settings({ CODEX_HUD_HIDE_TITLES: '', CHOKIDAR_USEPOLLING: '' }, original)), canonical);
const defaults = { CODEX_HUD_DEFAULT_ICONS: 'nerd' };
assert.deepEqual(decodeSettings(settings(defaults)), { CODEX_HUD_ICONS: 'nerd' });
assert.deepEqual(decodeSettings(settings(defaults, settings({}))), {});
assert.deepEqual(decodeSettings(settings({ ...defaults, CODEX_HUD_ICONS: 'standard' })), { CODEX_HUD_ICONS: 'standard' });
assert.deepEqual(decodeSettings(settings(defaults, settings({ CODEX_HUD_ICONS: 'ascii' }))), { CODEX_HUD_ICONS: 'ascii' });
const display = { CODEX_HUD_LAYOUT: 'coexist', CODEX_HUD_LABEL: 'window', CODEX_HUD_ICONS: 'nerd', CODEX_HUD_FOOTER_HEIGHT: 'stable',
  CODEX_HUD_ASCII: '1', CODEX_HUD_LANG: 'zh', CODEX_HUD_THEME: 'blue-purple-light', CODEX_HUD_TMUX_STYLE: 'blue-purple',
  CODEX_HUD_HIGH_CONTRAST: '1', CODEX_HUD_HYPERLINKS: '0', CODEX_HUD_ANIMATION: '0', NO_COLOR: '1',
  COLORFGBG: '0;15', CODEX_HUD_TOOL_DETAILS: 'off', CODEX_HUD_DETAILS: 'full', CHOKIDAR_INTERVAL: '500',
  CODEX_HUD_SHOW_OTHER_AGENT_SKILLS: '1', CODEX_HUD_AGENT_INACTIVITY_TIMEOUT_MS: '120000' };
const prior = settings({ ...display, CODEX_HUD_NOTIFY_CMD: 'private', CODEX_HUD_LOG_FILE: '/tmp/old',
  CODEX_ADMIN_HOOKS_FILE: '/tmp/old-hook' });
assert.deepEqual(decodeSettings(settings({}, prior)), display);
const clear = Object.fromEntries(Object.keys(display).map(k => [k, '']));
assert.deepEqual(decodeSettings(settings(clear, prior)), {});
for (const icons of ['standard', 'nerd', 'ascii', '']) {
  const update = decodeSettings(settings({ CODEX_HUD_ICONS: icons }, prior));
  assert.equal(update.CODEX_HUD_ICONS, icons || undefined);
  assert.equal(update.CODEX_HUD_ASCII, undefined);
}
assert.equal(decodeSettings(settings({ CODEX_HUD_ICONS: 'nerd', CODEX_HUD_ASCII: '1' }, prior)).CODEX_HUD_ASCII, '1');
assert.throws(() => settings({ CODEX_HUD_LABEL: 'x'.repeat(50000) }), /too large/);
for (const bad of [{ PATH: 'bad' }, { CODEX_HOME: 'bad\0path' }, { CODEX_HUD_LABEL: 35 }, [], null, 'invalid']) {
  assert.throws(() => decodeSettings(Buffer.from(JSON.stringify(bad)).toString('base64')), /Invalid HUD/);
}
assert.throws(() => decodeSettings(original + '|'), /Invalid HUD/);
assert.throws(() => decodeSettings(Buffer.from('{"CODEX_HUD_LABEL":"sensitive').toString('base64')), /^Error: Invalid HUD environment$/);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-details-'));
const thread = '019f3333-3333-7333-8333-333333333333';
const tui = process.pid;
const file = path.join(dir, thread + '.' + tui + '.json');
const birth = Date.now() - 10000;
const read = (id = thread, pid = tui, start = birth) => nativeDetails(id, pid, start, 40, dir);
try {
  const content = JSON.stringify(['Model  GPT-6.3 Astra', 'Thread  title', '会话名  标题', 'Branch  \x1b[2Jmain', 'Directory  ' + '目录'.repeat(40)]);
  fs.writeFileSync(file, content, { mode: 0o600 });
  const rows = read().map(stripAnsi);
  assert.match(rows.join('\n'), /GPT-6.3 Astra/);
  assert.doesNotMatch(rows.join('\n'), /\x1b/);
  assert.ok(rows.every(row => visualLength(row) <= 40));
  assert.equal(read('../' + thread), undefined);
  assert.equal(read(thread, tui + 1), undefined);
  assert.equal(read(thread, tui, Date.now() + 10000), undefined);
  process.env.CODEX_HUD_HIDE_TITLES = '1';
  assert.doesNotMatch(read().map(stripAnsi).join('\n'), /title|标题/);
  fs.chmodSync(file, 0o644);
  assert.equal(read(), undefined);
  fs.chmodSync(file, 0o600);
  fs.chmodSync(dir, 0o755);
  assert.equal(read(), undefined);
  fs.chmodSync(dir, 0o700);
  for (const when of [new Date(Date.now() - 121000), new Date(Date.now() + 30000)]) {
    fs.utimesSync(file, when, when);
    assert.equal(read(thread, tui, birth - 300000), undefined);
  }
  for (const value of ['bad', '[1]', JSON.stringify(Array(81).fill('a')), JSON.stringify(['x'.repeat(66000)])]) {
    fs.writeFileSync(file, value);
    assert.equal(read(), undefined);
  }
  fs.writeFileSync(file, content);
  fs.renameSync(file, file + '.source');
  fs.symlinkSync(file + '.source', file);
  assert.equal(read(), undefined);
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
console.log('test-panel-protocol: PASS (private endpoints, malformed frames, leases, controls, settings and publications)');
