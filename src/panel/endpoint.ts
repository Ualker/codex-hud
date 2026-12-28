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

// One request per control connection. Terminal input never reaches this path.
export function control(channel: string, command: 'reload' | 'stop' | 'check', pane: string, pid: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const client = createConnection(endpoint(channel));
    const fail = () => { client.destroy(); reject(new Error('HUD observer did not confirm ' + command)); };
    client.on('error', fail);
    client.setTimeout(3500, fail);
    client.on('connect', () => client.write(JSON.stringify([command, pane, pid]) + '\n'));
    let reply = '';
    client.on('data', buf => { reply += buf; if (reply.length > 16) fail(); });
    client.on('end', () => { if (reply === 'ok\n') resolve(); else fail(); });
  });
}
