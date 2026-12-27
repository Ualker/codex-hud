import { createRequire } from 'node:module';
import { isAbsolute } from 'node:path';
import { isRecord } from '../protocol/tool-call.js';
import { providerBuild } from './registration.js';
import type { Snapshot } from './snapshot.js';
import type { toUiTree } from './render.js';

const protocol = '2026-07-28';
const versionKey = 'io.modelcontextprotocol/protocolVersion';
const capabilities = { resources: {}, tools: {} };
const { version } = createRequire(import.meta.url)('../../package.json') as { version: string };
const serverInfo = { name: 'codex-hud', version };
type Render = (snapshot: Snapshot) => Promise<ReturnType<typeof toUiTree>>;

const uri = 'ui://codex-hud/footer';
const resource = { name: 'Codex HUD', mimeType: 'application/json', uri };
const tool = {
  name: 'statusline', title: resource.name,
  description: 'Display the active Codex thread in the terminal footer.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  _meta: { 'openai/ui': { entrypoints: [{ type: 'statusline', resourceUri: uri }] } },
};

function isSnapshot(value: unknown): value is Snapshot {
  if (!isRecord(value) || !isRecord(value.thread)) return false;
  const { id, agent, model, workspace, usage } = value.thread;
  return typeof id === 'string' && !!id && isRecord(agent) && typeof agent.state === 'string' &&
    ['starting', 'thinking', 'working', 'waiting', 'ready'].includes(agent.state) &&
    isRecord(model) && typeof model.display_name === 'string' && isRecord(workspace) &&
    typeof workspace.cwd === 'string' && isAbsolute(workspace.cwd) && !workspace.cwd.includes('\0') &&
    isRecord(usage) && isRecord(usage.context) &&
    (value.account == null || (isRecord(value.account) && (value.account.rate_limits == null ||
      (Array.isArray(value.account.rate_limits) && value.account.rate_limits.every(isRecord)))));
}

const invalid = { error: { code: -32602, message: 'Invalid statusline parameters' } };
async function dispatch(method: string, params: Record<string, unknown>, managed: boolean, render: Render) {
  switch (method) {
    case 'server/discover': return { result: { supportedVersions: [protocol], capabilities } };
    case 'initialize': return { result: { protocolVersion: params.protocolVersion, capabilities, serverInfo } };
    case 'ping': return { result: {} };
    case 'tools/list': return { result: { tools: [tool] } };
    case 'tools/call':
      return params.name === tool.name
        ? { result: { content: [{ type: 'text', text: 'Select Codex HUD in /statusline.' }] } } : invalid;
    case 'resources/list': return { result: { resources: [resource] } };
    case 'resources/templates/list': return { result: { resourceTemplates: [] } };
    case 'resources/read': {
      // Probe the exact loaded thread without publishing a synthetic snapshot.
      if (params.uri === 'ui://codex-hud/ready' && managed && providerBuild) {
        return { result: { contents: [{ uri: params.uri, text: providerBuild }] } };
      }
      if (params.uri !== uri || !isRecord(params._meta)) return invalid;
      const state = params._meta['com.openai/codex-statusline-state'];
      if (!isSnapshot(state)) return invalid;
      const content = JSON.stringify(await render(state));
      return { result: { contents: [{ uri, mimeType: resource.mimeType, text: content }] } };
    }
    default: return { error: { code: -32601, message: 'Method not found' } };
  }
}

// A pooled stdio connection can serve unrelated chats. Negotiate on the
// request itself, never by retaining a previous caller's version or metadata.
export async function respond(line: string, managed: boolean, render: Render) {
  let request: unknown;
  try { request = JSON.parse(line); }
  catch { return { id: null, error: { code: -32700, message: 'Parse error' } }; }
  if (!isRecord(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
    return { id: null, error: { code: -32600, message: 'Invalid request' } };
  }
  const { id, method } = request;
  if (id == null) return; // Notification
  const params = isRecord(request.params) ? request.params : {};
  const requested = isRecord(params._meta) ? params._meta[versionKey] : undefined;
  if (requested !== undefined && requested !== protocol) {
    if (typeof requested !== 'string') return { id, ...invalid };
    return { id, error: { code: -32022, message: 'Unsupported protocol version',
      data: { supported: [protocol], requested } } };
  }
  try {
    const response = await dispatch(method, params, managed, render);
    // Older Codex releases still use initialize. Keep those replies in
    // their original wire format, including plain readiness probes.
    if ('error' in response || (requested === undefined && method !== 'server/discover')) return { id, ...response };
    const cacheable = method === 'server/discover' || method === 'tools/list' || method.startsWith('resources/');
    return { id, result: {
      resultType: 'complete', ...response.result,
      _meta: { 'io.modelcontextprotocol/serverInfo': serverInfo },
      ...(cacheable ? { cacheScope: 'private', ttlMs: method === 'resources/read' ? 0 : 60_000 } : {}),
    } };
  } catch {
    return { id, error: { code: -32603, message: 'Cannot render statusline' } };
  }
}
