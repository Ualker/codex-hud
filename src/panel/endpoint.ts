import { lstatSync, mkdirSync } from 'node:fs';
import { createConnection } from 'node:net';

// Even when TMPDIR is very long, keep this below the Darwin socket limit.
// The random generation is scoped to one observer and never survives reload.
export function endpoint(channel: string, create = false): string {
  const uid = process.getuid?.();
  if (uid === undefined || !/^[0-9a-f]{32}$/.test(channel)) throw new Error('Invalid HUD channel');
  const dir = '/tmp/codex-hud-panels-' + uid;
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077)) throw new Error('Unsafe HUD channel directory');
  return dir + '/' + channel + '.sock';
}

// One request per connection. A missing or wedged observer must not block
// the next render. Never interpret a partial response as a confirmation.
function exchange(channel: string, message: unknown[], limit: number, timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const client = createConnection(endpoint(channel));
    const fail = () => { client.destroy(); reject(new Error('HUD observer did not confirm ' + message[0])); };
    const timer = setTimeout(fail, timeout);
    client.on('error', fail);
    client.on('close', () => {
      clearTimeout(timer);
      if (!client.readableEnded) fail();
    });
    client.setEncoding('utf8');
    client.on('connect', () => client.write(JSON.stringify(message) + '\n'));
    let reply = '';
    client.on('data', buf => { reply += buf; if (reply.length > limit) fail(); });
    client.on('end', () => { if (reply.endsWith('\n')) resolve(reply); else fail(); });
  });
}

export async function control(channel: string, command: 'reload' | 'stop' | 'check', pane: string, pid: number): Promise<void> {
  if (await exchange(channel, [command, pane, pid], 16, 3500) !== 'ok\n') {
    throw new Error('HUD observer did not confirm ' + command);
  }
}

export type ActivityEndpoint = { channel: string; main: string; pid: number; birth: number };

export class BindingRejected extends Error {}

/** Ask the live renderer. Saved preferences and diagnostics can predate a panel edit. */
export async function checkPrivacy(channel: string, pane: string, pid: number, titles: boolean, tools: boolean) {
  const result = await exchange(channel, ['privacy', pane, pid, titles, tools], 32, 3500);
  if (result === 'titles\n') throw new Error('HUD may show titles');
  if (result === 'tools\n') throw new Error('HUD may show tool details');
  if (result !== 'ok\n') throw new Error('HUD did not confirm privacy settings');
}

export async function readActivity(target: ActivityEndpoint, thread: string, tui: number, build: string | null,
  quota?: import('../statusline/snapshot.js').NativeQuota): Promise<unknown> {
  const { channel, main, pid, birth } = target;
  const reply = await exchange(channel, ['footer', main, pid, { thread, tui, birth, build, quota }], 64 * 1024, 450);
  if (reply === '"binding"\n') throw new BindingRejected('HUD cannot confirm this thread');
  return JSON.parse(reply);
}
