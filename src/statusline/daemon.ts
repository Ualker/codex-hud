import { once } from 'node:events';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { managedRegistration, providerBuild } from './registration.js';
import { isDeepStrictEqual } from 'node:util';
import WebSocket from 'ws';
import { getCodexHome } from '../utils/codex-path.js';

const home = getCodexHome();
const serverKey = 'mcp_servers.codex-hud';
const serverName = 'codex-hud';
class StaleProvider extends Error {}
type Layer = {
  name: { type: string; file: string; profile?: string };
  version: string;
  config: { mcp_servers?: Record<string, unknown> };
};

// Only one outstanding RPC. Ignore unrelated notifications, never log raw
// settings, conversation data or messages from another daemon client.
export class Daemon {
  private id = 0;
  private readonly ws: WebSocket;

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
    if (this.ws.readyState !== WebSocket.OPEN) throw new Error(method + ' connection closed');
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
        if (response.error) {
          cleanup();
          reject(new Error(method + ' failed or timed out'));
          return;
        }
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

  private async writeRegistration(value: ReturnType<typeof managedRegistration> | string[], layer: Layer) {
    const keyPath = Array.isArray(value) ? serverKey + '.args' : serverKey;
    const result = await this.request<{ status: string }>('config/value/write', {
      keyPath, value, expectedVersion: layer.version, mergeStrategy: 'replace',
    });
    if (result.status !== 'ok') throw new Error('Unable to apply ' + keyPath);
  }

  async prepare(threads: string[], socket: string, popup: boolean, node: string,
    action: 'launch' | 'reload' | 'preview') {
    if (!threads.length && action !== 'launch') throw new Error('No verified HUD threads');
    const layer = await this.user();
    const existing = layer.config.mcp_servers?.[serverName];
    if (existing === undefined && action !== 'launch') throw new Error('No managed codex-hud MCP registration to reload');
    const server = managedRegistration(node, popup, socket, existing);
    const changed = !isDeepStrictEqual(existing, server);
    const result = { changed, build: providerBuild };
    if (action === 'preview') return result;
    if (changed) await this.writeRegistration(existing === undefined ? server : server.args, layer);
    const probe = async () => {
      for (const threadId of threads) {
        const reply = await this.request<{ contents: { text: string }[] }>('mcpServer/resource/read',
          { server: serverName, threadId, uri: 'ui://codex-hud/ready' });
        const loaded = reply.contents[0]?.text;
        if (!loaded || !/^[a-f0-9]{64}$/.test(loaded)) throw new Error('Cannot verify HUD provider build');
        if (loaded !== providerBuild) throw new StaleProvider('HUD provider still runs a different build');
      }
    };
    if (!changed) {
      try { await probe(); return result; }
      catch { /* A stale stdio child may still be using this registration. */ }
    }
    await this.request('config/mcpServer/reload');
    try { await probe(); }
    catch (error) {
      if (!(error instanceof StaleProvider)) throw error;
      // Codex can reuse a stdio worker when a previous installation wrote
      // the right tag but loaded the old file. Refresh only this exact
      // registration, then restore its tag, even if the first refresh fails.
      const setArgs = async (expected: typeof server, next: typeof server) => {
        const active = await this.user();
        if (!isDeepStrictEqual(active.config.mcp_servers?.[serverName], expected)) {
          throw new Error('HUD registration changed independently, left unchanged');
        }
        await this.writeRegistration(next.args, active);
      };
      const untagged = { ...server, args: server.args.slice(0, -2) };
      await setArgs(server, untagged);
      try { await this.request('config/mcpServer/reload'); }
      finally {
        await setArgs(untagged, server);
        await this.request('config/mcpServer/reload');
      }
      await probe();
    }
    return result;
  }
}
