import { getCodexDataNamespace } from '../../dist/utils/codex-path.js';

// Offline snapshot used both by the rendering tests and the README previews.
export function statuslineFixture(now = Date.UTC(2026, 11, 27, 10)) {
  return {
    state: {
      app: { cli_version: '0.180.0', ui_extensions_version: 1, display_mode: 'standard' },
      account: { rate_limits: [{
        limit_id: 'codex',
        primary_limit: { window_minutes: 300, used_percent: 36, resets_at: now / 1000 + 8100 },
        secondary_limit: { window_minutes: 10080, used_percent: 58, resets_at: now / 1000 + 280800 },
      }] },
      thread: {
        id: '01234567-89ab-7cde-abcd-ef0000000001', agent: { state: 'working' },
        model: { display_name: 'GPT-6.2', reasoning_level: 'high', service_tier: 'priority', provider: 'openai' },
        workspace: { cwd: '/work/codex-hud' },
        permissions: { display_name: 'Workspace', type: 'managed' },
        usage: {
          context: { used_percentage: 38, used_tokens: 190000, context_window_size: 500000 },
          total: { total_input_tokens: 200000, cache_read_input_tokens: 188000, output_tokens: 8123 },
        },
      },
    },
    data: { now, branch: 'main', agents: ['review', 'tests'], mcps: 3, skills: 1, ttftMs: 1200, tps: 48.6, details: true },
  };
}

// One list-panes row in the format consumed by parsePanes.
export function statuslinePane(pane, overrides = {}, { owner = 100, width = 117, layout = 'native', split = layout ? '' : '%3', mainPid = 120,
  supervisor = '97', provider = 'shared', keys = 'HS', prefix = 'C-b', terminalStyle = { ascii: true, color: false },
  dead = false, channel = '', retired = '', height = 40, footerApi } = {}) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64');
  const namespace = getCodexDataNamespace();
  const sessionId = statuslineFixture().state.thread.id;
  const bound = { ownerPid: owner, sessionId, tmuxSession: 'lab', namespace };
  const d = { namespace, pid: 100, ...(layout && { role: 'observer', mainPid, parentPid: 97 }), updatedAt: new Date().toISOString(), mainPane: pane,
    terminalStyle, footerApi, binding: { sessionId, paneId: pane,
    tuiPid: 200, tuiStartedAt: 1000, daemonProcessUuid: 'pid:123:abc', reliability: 'verified', lastCheckAt: Date.now(), ...overrides } };
  return ['lab', '$1', pane, pane, split, process.cwd(), namespace, '120', width, height, dead ? '1' : '0', layout,
    encode(bound), encode(d), '1', supervisor, provider, keys, prefix, channel, retired].join('\t');
}
