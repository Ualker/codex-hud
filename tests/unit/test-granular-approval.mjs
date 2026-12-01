import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readCodexConfigStrictAsync, getApprovalPolicyDisplay } from '../../dist/collectors/codex-config.js';
import { extractCodexCliPolicy } from '../../dist/collectors/runtime-hooks.js';
import { RolloutParser } from '../../dist/collectors/rollout.js';
import { renderEnvironmentLine } from '../../dist/render/lines/environment-line.js';
import { stripAnsi } from '../../dist/render/colors.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-granular-'));
process.env.CODEX_HOME = home;
const policy = { granular: {
  sandbox_approval: true, rules: true, mcp_elicitations: false, skill_approval: false, request_permissions: false,
} };
const toml = '{ granular = { sandbox_approval = true, rules = true, mcp_elicitations = false } }';
const file = path.join(home, 'rollout.jsonl');
const record = (type, payload) => JSON.stringify({ type, payload, timestamp: new Date().toISOString() }) + '\n';
try {
  fs.writeFileSync(path.join(home, 'config.toml'), 'model = "configured"\napproval_policy = ' + toml +
    '\n[mcp_servers.demo]\ncommand = "fixture"\n');
  const config = await readCodexConfigStrictAsync();
  assert.deepEqual(config.approval_policy, policy);
  assert.equal(config.model, 'configured');
  assert.equal(config.mcp_servers.demo.enabled, true);
  assert.equal(getApprovalPolicyDisplay(config), 'granular');
  assert.deepEqual(extractCodexCliPolicy('codex -c approval_policy = ' + toml + ' --sandbox read-only'), {
    approvalPolicy: policy, sandboxMode: 'read-only', exhaustive: true,
  });
  assert.deepEqual(extractCodexCliPolicy('codex --config=approval_policy.granular={sandbox_approval=true,rules=true,mcp_elicitations=false}'), {
    approvalPolicy: policy, exhaustive: true,
  });
  assert.deepEqual(extractCodexCliPolicy('codex --yolo -c approval_policy={future=true}'), {
    sandboxMode: 'danger-full-access',
  });

  const scope = { type: 'managed', network: 'restricted', file_system: { type: 'restricted', entries: [
    { path: { type: 'special', value: { kind: 'root' } }, access: 'read' },
  ] } };
  fs.writeFileSync(file, record('session_meta', { id: 'thread', cwd: home }) +
    record('turn_context', { approval_policy: policy, model: 'first', sandbox_policy: { type: 'read-only' }, permission_profile: scope }));
  const parser = new RolloutParser();
  parser.setRolloutPath(file);
  let data = await parser.parse();
  assert.deepEqual(data.session.approvalPolicy, policy);
  assert.equal(data.session.sandboxMode, 'read-only');
  assert.equal(data.protocolHealth.malformedLines, 0);
  const line = stripAnsi(renderEnvironmentLine({ session: data.session, config, project: {} }, 90, { compact: true }));
  assert.match(line, /Approval: granular/);
  assert.match(line, /read-only/);
  fs.appendFileSync(file, record('event_msg', {
    type: 'thread_settings_applied', thread_settings: { approval_policy: policy, permission_profile: scope },
  }));
  assert.equal((await parser.parse()).session.sandboxMode, 'read-only', 'the matching detailed profile keeps its confirmed sandbox name');
  fs.appendFileSync(file, record('event_msg', {
    type: 'thread_settings_applied', thread_settings: { permission_profile: { ...scope, network: 'enabled' } },
  }));
  assert.equal((await parser.parse()).session.sandboxMode, 'managed', 'a different profile needs its own evidence');

  for (const [value, expected] of [['never', 'never'], [{ future: {} }, 'unknown'], [policy, policy]]) {
    fs.appendFileSync(file, record('event_msg', {
      type: 'thread_settings_applied',
      thread_settings: { approval_policy: value, model: 'second', sandbox_mode: 'workspace-write' },
    }));
    data = await parser.parse();
    assert.deepEqual(data.session.approvalPolicy, expected);
    assert.equal(data.session.model, 'second');
    assert.equal(data.session.sandboxMode, 'workspace-write');
    assert.equal(data.protocolHealth.malformedLines, 0);
  }
  fs.appendFileSync(file, record('turn_context', { approval_policy: { granular: { rules: 'bad' } }, model: 'third' }));
  data = await parser.parse();
  assert.equal(data.session.approvalPolicy, 'unknown');
  assert.equal(data.session.model, 'third');
  console.log('test-granular-approval: PASS');
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
