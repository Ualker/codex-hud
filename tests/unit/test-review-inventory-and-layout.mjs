import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collectCodexAssetBreakdown } from '../../dist/collectors/codex-assets.js';
import { readCodexConfigStrict } from '../../dist/collectors/codex-config.js';
import { renderEnvironmentLine } from '../../dist/render/lines/environment-line.js';
import { renderHud } from '../../dist/render/header.js';
import { stripAnsi, visualLength, getSpinnerFrame, advanceSpinnerFrame } from '../../dist/render/colors.js';
import { renderHelp } from '../../dist/render/help.js';
import { moveSelection } from '../../dist/ui/state.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-inventory-layout-'));
const oldHome = process.env.CODEX_HOME;
try {
  const cwd = path.join(root, 'repo');
  const home = path.join(root, 'user');
  const codexHome = path.join(home, '.codex');
  fs.mkdirSync(path.join(cwd, '.git'), { recursive: true });
  const writeSkill = (file, name) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `---\nname: ${name}\ndescription: Fixture ${name}\n---\n`);
  };
  const disabled = path.join(codexHome, 'skills', 'disabled', 'SKILL.md');
  const userSkill = path.join(home, '.agents', 'skills', 'user', 'SKILL.md');
  writeSkill(disabled, 'disabled');
  writeSkill(userSkill, 'user');
  writeSkill(path.join(cwd, '.agents', 'skills', 'repo', 'SKILL.md'), 'repo');
  fs.symlinkSync(path.dirname(userSkill), path.join(codexHome, 'skills', 'alias'));
  fs.writeFileSync(path.join(codexHome, 'config.toml'), `approval_policy="on-request"\nsandbox_mode="workspace-write"\n[[skills.config]]\npath=${JSON.stringify(disabled)}\nenabled=false\n`);
  process.env.CODEX_HOME = codexHome;
  const config = readCodexConfigStrict();
  const counts = await collectCodexAssetBreakdown(cwd, { HOME: home, CODEX_HOME: codexHome, CODEX_ADMIN_SKILLS_DIR: path.join(root, 'admin') }, config);
  assert.equal(counts.codexSkillsCount, 2, 'user and repository .agents skills are enabled, disabled legacy skill excluded');
  assert.equal(counts.installedSkillsCount, 3, 'symlink aliases never double count');
  assert.equal(counts.otherAgentSkillsCount, 0);

  const data = { config, git: { isGitRepo: false }, project: { cwd, projectName: 'Fixture', skillsCount: 2, installedSkillsCount: 3 },
    sessionStart: new Date(), session: { id: 'fixture', title: 'Current task', cwd, startTime: new Date() },
    boundWithoutRollout: true, paneCliPolicy: { exhaustive: true },
    contextUsage: { used: 95000, total: 100000, percent: 95 },
    turnActivity: { phase: 'awaiting-approval', since: new Date(), lastActivityAt: new Date() },
    agentActivity: { visibleAgentCount: 6, activeAgentCount: 6, rows: Array.from({ length: 6 }, (_, i) => ({ threadId: `${i}`, agentPath: `/root/a${i}`, label: `Agent ${i}`, status: 'running', activeDescendantCount: 0, elapsedStartedAt: new Date() })) },
  };
  assert.match(stripAnsi(renderEnvironmentLine(data, 160)), /Approval: \?.*Sandbox: \?/);
  const oldDetails = process.env.CODEX_HUD_DETAILS;
  process.env.CODEX_HUD_DETAILS = 'full';
  assert.match(stripAnsi(renderEnvironmentLine({ ...data, project: { ...data.project, skillsCount: 0 } }, 200)),
    /Skills enabled: 0\/3/, 'an entirely disabled inventory remains visible');
  if (oldDetails === undefined) delete process.env.CODEX_HUD_DETAILS; else process.env.CODEX_HUD_DETAILS = oldDetails;
  const narrow = renderHud({ ...data, layoutPreset: 'coexist', session: { ...data.session, sandboxMode: 'danger-full-access' } },
    { width: 20, maxLines: 5, reservedRow1Width: 7 });
  assert.match(stripAnsi(narrow[0]), /\[FULL ACCESS\]/, 'even a tiny title budget keeps the full-access badge intact');
  for (const preset of ['standard', 'coexist']) for (const height of [5, 8, 12]) {
    const lines = renderHud({ ...data, layoutPreset: preset }, { width: 120, maxLines: height, showDetails: true });
    const visible = lines.slice(0, height).map(stripAnsi).join('\n');
    assert.match(visible, /Ctx:.*95% used/, `${preset}/${height}: high context pressure must survive agents`);
    assert.match(visible, /[Aa]pproval/, `${preset}/${height}: approval must remain actionable`);
  }
  const critical = { ...data, collectorHealth: { config: { status: 'error' } },
    rateLimits: { primary: { used_percent: 100, window_minutes: 300, resets_at: Math.floor(Date.now() / 1000) + 3600 } } };
  for (const preset of ['standard', 'coexist']) for (const height of [5, 8, 12]) for (const width of [40, 60, 120]) {
    const lines = renderHud({ ...critical, layoutPreset: preset }, { width, maxLines: height, showDetails: true });
    const visible = lines.slice(0, height).map(stripAnsi).join('\n');
    assert.match(visible, /Current task/, `${preset}/${height}/${width}: task identity survives`);
    assert.match(visible, /[Aa]pproval/, `${preset}/${height}/${width}: approval survives other warnings`);
    assert.match(visible, /0% left/, `${preset}/${height}/${width}: exhausted quota survives other warnings`);
    assert.ok(lines.every(line => visualLength(line) <= width));
  }
  const overview = renderHud({ ...data, displayMode: 'overview', overview: { namespace: 'private-scope', updatedAt: new Date(), sessions: [
    { id: 'a', title: 'Needs input', projectName: 'Fixture', turnActivity: { phase: 'awaiting-approval' } },
    { id: 'b', title: 'Finished', projectName: 'Fixture', turnActivity: { phase: 'idle' } },
  ] } }, { width: 80, maxLines: 5 }).map(stripAnsi).join('\n');
  assert.match(overview, /All 2.*1 needs attention/);
  assert.doesNotMatch(overview, /private|scope/);
  const titles = ['同步训练服务配置到开发容器', '同步训练服务配置到验证容器'];
  const chineseOverview = { ...data, displayMode: 'overview', overview: { namespace: 'test', sessions:
    titles.map((title, index) => ({ id: String(index), title, projectName: 'review', cwd: '/work/review',
      tmuxPane: '%' + index, turnActivity: { phase: 'idle' } })) } };
  const headings = renderHud(chineseOverview, { width: 50, maxLines: 5, reservedRow1Width: 7 }).map(stripAnsi);
  assert.ok(visualLength(headings[0]) <= 43, 'the view button has room on row one');
  for (const title of titles) assert.ok(headings.some(row => row.includes(title)), 'data rows keep the full title: ' + title);
  const help = Array.from({ length: 30 }, (_, helpPage) => renderHelp({ ...data, helpPage }, 32, 5).map(stripAnsi).join(' ')).join(' ');
  assert.match(help, /r: rename this HUD/);
  assert.match(help, /Enter: save/);
  assert.match(help, /Ctrl\+U: clear/);
  process.env.CODEX_HUD_ANIMATION = '0';
  const still = getSpinnerFrame();
  advanceSpinnerFrame(); advanceSpinnerFrame();
  assert.equal(getSpinnerFrame(), still);
  delete process.env.CODEX_HUD_ANIMATION;
  const rows = [{ id: 'a', tmuxSession: 'hud-a' }, { id: 'read-only' }, { id: 'b', tmuxSession: 'hud-b' }];
  assert.equal(moveSelection(rows, 'a', 1), 'read-only');
  assert.equal(moveSelection(rows, 'read-only', 1), 'b');
  assert.equal(moveSelection(rows, 'b', -1), 'read-only');
  assert.equal(moveSelection([{ id: 'read-only' }], undefined, 1), 'read-only');
  console.log('test-review-inventory-and-layout: PASS');
} finally {
  if (oldHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = oldHome;
  fs.rmSync(root, { recursive: true, force: true });
}
