import { once } from 'node:events';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { managedRegistration, providerBuild } from './registration.js';
import { isDeepStrictEqual } from 'node:util';
import WebSocket from 'ws';
import { confirmChange, forgetChange, journalPath, provider, readChange, recoveryHint, reserve, selection, type Change } from './preference.js';
import { getCodexHome } from '../utils/codex-path.js';

const home = getCodexHome();
const serverKey = 'mcp_servers.codex-hud';
const serverName = 'codex-hud';
const providerKey = 'tui.status_line_provider';
const journal = journalPath(home);
class Refused extends Error {}
class StaleProvider extends Error {}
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
          reject(new Refused(method + ' failed or timed out'));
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

  private async write(keyPath: string, value: unknown, layer: Layer) {
    const result = await this.request<{ status: string; version?: string }>('config/value/write', {
      keyPath, value, expectedVersion: layer.version, mergeStrategy: 'replace',
    });
    if (result.status !== 'ok') throw new Error('Unable to apply ' + keyPath);
    return result.version;
  }

  async checkThread(threadId: string) {
    const { thread } = await this.request<{ thread: { id: string; status: { type: string; activeFlags?: string[] } } }>(
      'thread/read', { threadId, includeTurns: false });
    if (thread.id !== threadId || !['idle', 'active'].includes(thread.status.type) || thread.status.activeFlags?.length) {
      throw new Error('Thread unavailable or waiting for input');
    }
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
    if (changed) {
      if (existing === undefined) await this.write(serverKey, server, layer);
      else await this.write(serverKey + '.args', server.args, layer);
    }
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
        await this.write(serverKey + '.args', next.args, active);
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

  async checkPreference() {
    provider((await this.user()).config.tui?.status_line_provider);
    if (readChange(journal)) throw new Error('Pending HUD preference change. ' + recoveryHint);
  }

  // Re-read on each retry. A lost response can mean either side of the
  // write committed. The version comes from this read, never from a retry.
  private async restore(change: Change, orphan = false, preview = false) {
    const current = await this.user();
    const actual = current.config.tui?.status_line_provider ?? null;
    if (isDeepStrictEqual(actual, change.target)) {
      // Outside the live operation never revert a subsequently edited file.
      if (orphan && !change.applied) {
        throw new Error('No confirmed write version. Check tui.status_line_provider manually.');
      }
      if (orphan && current.version !== change.applied) {
        throw new Error('Codex preferences changed since the interruption. Check tui.status_line_provider manually.');
      }
      if (preview) return 'Would restore the original status line preference';
      if (readChange(journal)?.id !== change.id) throw new Error('HUD preference owner changed');
      await this.write(providerKey, change.previous, current);
      if (!isDeepStrictEqual(provider((await this.user()).config.tui?.status_line_provider), change.previous)) {
        throw new Error('Check the saved status line preference');
      }
    } else if (!isDeepStrictEqual(actual, change.previous)) {
      if (!preview) forgetChange(journal, change);
      throw new Error('Status line preference changed independently, left unchanged');
    }
    if (!preview) forgetChange(journal, change);
    return preview ? 'Original preference already active. Would retire the pending record' : 'Original status line preference verified';
  }

  async recoverPreference(preview: boolean) {
    const change = readChange(journal);
    if (!change) return 'No pending HUD preference change';
    try { process.kill(change.owner, 0); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ESRCH') return this.restore(change, true, preview);
      throw e;
    }
    throw new Error('A HUD preference change is still in progress');
  }

  private async restoreAfterWrite(change: Change) {
    try { await this.restore(change); }
    catch (error) {
      // Never replay a rejected CAS or touch an independently changed key.
      if (error instanceof Refused || readChange(journal)?.id !== change.id) throw error;
      let retry: Daemon | undefined;
      try {
        retry = new Daemon();
        await retry.open();
        await retry.restore(change);
      } catch (again) {
        if (readChange(journal)?.id !== change.id) throw again;
        throw new Error('Could not verify the original Codex preference. ' + recoveryHint);
      } finally { retry?.close(); }
    }
  }

  // Dismissing the picker reads the user layer. Record the original value
  // before sending the RPC, including the case where its ACK never arrives.
  async withProvider(native: boolean, refresh: () => Promise<void>) {
    const layer = await this.user();
    const previous = provider(layer.config.tui?.status_line_provider);
    const target = native ? selection : 'default';
    if (isDeepStrictEqual(previous ?? 'default', target)) return refresh();
    const change = reserve(journal, previous, target, layer.version);
    let rejected = false;
    try {
      let version = await this.write(providerKey, target, layer).catch(error => {
        rejected = error instanceof Refused;
        throw error;
      });
      if (!version) {
        const saved = await this.user();
        if (!isDeepStrictEqual(saved.config.tui?.status_line_provider, target)) {
          throw new Error('Cannot verify the temporary Codex preference');
        }
        version = saved.version;
      }
      confirmChange(journal, change, version);
      await refresh();
    } finally {
      if (rejected) forgetChange(journal, change);
      else await this.restoreAfterWrite(change);
    }
  }
}
