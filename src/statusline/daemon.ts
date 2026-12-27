import { once } from 'node:events';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { managedRegistration, providerBuild } from './registration.js';
import { isDeepStrictEqual } from 'node:util';
import WebSocket from 'ws';
import { getCodexHome } from '../utils/codex-path.js';

const home = getCodexHome();
const providerKey = 'tui.status_line_provider';
const serverKey = 'mcp_servers.codex-hud';
const selection = { server: 'codex-hud', tool: 'statusline' };
type Layer = {
  name: { type: string; file: string; profile?: string };
  version: string;
  config: { tui?: { status_line_provider?: unknown }; mcp_servers?: Record<string, unknown> };
};

// Only one outstanding RPC. Ignore unrelated notifications, never log raw
// settings, conversation data or messages from another daemon client.
export class Daemon {
  private id = 0;
  private readonly ws: WebSocket;
  private refreshed = false;

  constructor() {
    const socket = realpathSync(join(home, 'app-server-control/app-server-control.sock'));
    if (/[:?#% ]/.test(socket)) throw new Error('Unsupported daemon socket path');
    this.ws = new WebSocket('ws+unix:' + socket + ':/', { handshakeTimeout: 3500, perMessageDeflate: false });
    this.ws.on('error', () => this.ws.terminate());
  }

  async open() {
    await once(this.ws, 'open');
    await this.request('initialize', { clientInfo: { name: 'codex-hud', title: 'Codex HUD', version: '1' },
      capabilities: { experimentalApi: true } });
    this.ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'initialized' }));
  }

  close() { this.ws.terminate(); }

  private request<T>(method: string, params?: unknown): Promise<T> {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.ws.off('message', message);
        this.ws.off('close', fail);
      };
      const fail = () => { cleanup(); reject(new Error(method + ' failed or timed out')); };
      const message = (data: WebSocket.RawData) => {
        let response;
        try { response = JSON.parse(data.toString()); } catch { fail(); return; }
        if (response.id !== id || response.method) return;
        if (response.error) return fail();
        cleanup();
        resolve(response.result);
      };
      const timer = setTimeout(fail, 10000);
      this.ws.on('message', message);
      this.ws.once('close', fail);
      this.ws.send(JSON.stringify({ jsonrpc: '2.0', method, params, id }));
    });
  }

  private async user() {
    const result = await this.request<{ layers: Layer[] }>('config/read', { includeLayers: true });
    const layer = result.layers.find(l => l.name.type === 'user');
    if (!layer?.version || layer.name.profile || layer.name.file !== join(home, 'config.toml')) {
      throw new Error('Cannot verify the active user configuration');
    }
    return layer;
  }

  private async write(keyPath: string, value: unknown, layer: Layer) {
    const result = await this.request<{ status: string }>('config/value/write', {
      keyPath, value, expectedVersion: layer.version, mergeStrategy: 'replace',
    });
    if (result.status !== 'ok') throw new Error('Unable to apply ' + keyPath);
  }

  async checkThread(threadId: string) {
    const { thread } = await this.request<{ thread: { id: string; status: { type: string; activeFlags?: string[] } } }>(
      'thread/read', { threadId, includeTurns: false });
    if (thread.id !== threadId || !['idle', 'active'].includes(thread.status.type) || thread.status.activeFlags?.length) {
      throw new Error('Thread unavailable or waiting for input');
    }
  }

  async prepare(threads: string[], socket: string, popup: boolean, node: string,
    action: 'switch' | 'reload' | 'preview') {
    if (!threads.length) throw new Error('No verified HUD threads');
    const layer = await this.user();
    const existing = layer.config.mcp_servers?.[selection.server];
    if (existing === undefined && action !== 'switch') throw new Error('No managed codex-hud MCP registration to reload');
    const server = managedRegistration(node, popup, socket, existing);
    const changed = !isDeepStrictEqual(existing, server);
    const result = { changed, build: providerBuild };
    if (action === 'preview') return result;
    if (changed) {
      if (existing === undefined) await this.write(serverKey, server, layer);
      else await this.write(serverKey + '.args', server.args, layer);
    }
    const probe = async () => {
      for (const threadId of threads) {
        const reply = await this.request<{ contents: { text: string }[] }>('mcpServer/resource/read',
          { server: selection.server, threadId, uri: 'ui://codex-hud/ready' });
        if (reply.contents[0]?.text !== providerBuild) throw new Error('HUD provider still runs a different build');
      }
    };
    if (!changed) {
      try { await probe(); return result; }
      catch (error) { if (this.refreshed) throw error; }
    }
    await this.request('config/mcpServer/reload');
    this.refreshed = true;
    await probe();
    return result;
  }

  // The picker persists a global preference even for a single pane. Restore
  // only that field immediately, respecting concurrent edits and absent keys.
  async preference() {
    const value = (await this.user()).config.tui?.status_line_provider ?? null;
    if (value !== null && value !== 'default' && !isDeepStrictEqual(value, selection)) {
      throw new Error('Another status line provider is configured');
    }
    return value;
  }

  async restore(previous: unknown, native: boolean) {
    const current = await this.user();
    const actual = current.config.tui?.status_line_provider ?? null;
    if (isDeepStrictEqual(actual, previous)) return;
    if (!isDeepStrictEqual(actual, native ? selection : 'default')) {
      throw new Error('Status line preference changed independently, left unchanged');
    }
    await this.write(providerKey, previous, current);
    if (!isDeepStrictEqual(await this.preference(), previous)) throw new Error('Check the saved status line preference');
  }
}
