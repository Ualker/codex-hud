import { lstatSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { isChinese } from '../render/locale.js';
import { terminalStyle, type TerminalStyle } from '../render/colors.js';
import { resetIcon } from '../utils/terminal-style.js';
import { sessionTitle } from '../utils/privacy.js';
import { writePrivateState } from '../utils/state-dir.js';
import { claimFile, holdPublication, type Publication } from '../utils/publication.js';
import { effectivePermission, label, measurements, statusName, validThreadId, type Reading, type Snapshot } from './snapshot.js';

export function detailLines(state: Snapshot, reading: Reading, style: TerminalStyle = terminalStyle): string[] {
  const chinese = style.chinese ?? isChinese;
  const reset = resetIcon(style.ascii || !style.color);
  const { thread, app } = state;
  const { model, permissions, approval, usage } = thread;
  const { percent, cache, quotas, capacity, used } = measurements(state, reading.now);
  const rows: string[] = [];
  function add(en: string, zh: string, value: unknown) {
    const safe = typeof value === 'number' && Number.isFinite(value) ? String(value) : label(value);
    if (safe) rows.push((chinese ? zh : en) + '  ' + safe);
  }
  add('Status', '状态', statusName(thread.agent.state, chinese));
  add('Model', '模型', model.display_name);
  add('Reasoning', '推理', model.reasoning_level);
  add('Tier', '服务档位', model.service_tier_display_name || model.service_tier);
  add('Provider', '提供方', model.provider);
  add('Directory', '工作目录', thread.workspace.cwd);
  add('Branch', '分支', reading.branch);
  if (reading.plan) add('Plan', '任务进度', reading.plan.done + '/' + reading.plan.total);
  add('Agents', '活跃子代理', reading.agents?.join(', '));
  add('MCP servers used', '本轮调用的 MCP 服务数', reading.mcps);
  add('Skills loaded', '本轮加载的技能数', reading.skills);
  if (percent != null) add('Context used', '上下文已用', percent + '%');
  add('Raw tokens in context', '上下文原始用量', used);
  add('Raw window', '原始上下文窗口', capacity);
  for (const q of quotas) add(q.name + ' left', q.name + ' 剩余', q.left + '%' + (q.reset ? '  ' + reset + ' ' + q.reset : ''));
  add('Est. tok/s', '估算输出速度 tok/s', reading.tps?.toFixed(1));
  add('Last TTFT (ms)', '最近首字延迟 ms', reading.ttftMs);
  if (cache != null) add('Cache hit', '累计缓存命中', cache + '%');
  add('Total input', '累计输入', usage.total?.total_input_tokens);
  add('Cache read', '缓存读', usage.total?.cache_read_input_tokens);
  add('Cache write', '缓存写', usage.total?.cache_write_input_tokens);
  add('Other input', '其他输入', usage.total?.other_input_tokens);
  add('Total output', '累计输出', usage.total?.output_tokens);
  add('Est. cost (USD)', '估算费用 USD', usage.cost?.total_cost_usd);
  add('Credits', '点数', usage.cost?.total_credits);
  add('Permissions', '权限', effectivePermission(state, reading));
  add('File system', '文件系统', permissions?.file_system?.type);
  add('Network', '网络', permissions?.network);
  add('Approval', '审批', approval?.policy);
  add('Reviewer', '审批方', approval?.reviewer);
  add('Codex', 'Codex', app?.cli_version);
  add('Profile', '配置档', state.config?.profile);
  add('Thread', '会话名', sessionTitle(thread.name ?? undefined));
  add('Thread ID', '线程 ID', thread.id);
  return rows;
}

export const detailsDirectory = '/tmp/codex-statusline-' + process.getuid?.();
const liveInterval = 250;
const backgroundInterval = 1250;

// Wire format consumed by the existing tmux codex-statusline --watch popup.
// Only publish on a launcher-confirmed binding. No prompts, tool args or raw JSON.
export class Popup {
  // Embedded Codex keeps the previous thread's MCP child alive after /new.
  // Only the foreground child receives reads. Key the popup by their shared
  // Codex process, whose tty identifies this pane to codex-statusline.
  private readonly suffix: string;
  private owned?: Publication;
  private last?: string;
  private writtenAt = 0;
  private identity?: string;
  private timer?: NodeJS.Timeout;
  private pending?: string;
  private draft?: { file: string; contents: string; identity: string; uid: number };
  private live = true;

  constructor(private readonly dir = detailsDirectory, owner = process.ppid,
    private readonly report: (source: string) => void = () => {}) {
    // A managed daemon parents many unrelated MCP children. Use the verified
    // foreground TUI for that pane, never the shared daemon PID.
    this.suffix = '.' + owner + '.json';
  }

  private cancel() {
    clearTimeout(this.timer);
    this.timer = this.pending = undefined;
  }

  close() {
    this.cancel();
    this.draft = undefined;
    const owned = this.owned;
    this.owned = this.last = this.identity = undefined;
    if (!owned) return;
    const unlock = claimFile(join(this.dir, this.suffix + '.publishing'));
    try {
      if (typeof unlock === 'function' && owned.current()) rmSync(owned.file, { force: true });
    } finally {
      owned.close();
      if (typeof unlock === 'function') unlock();
    }
  }

  get needsConfirmation() { return !!this.draft; }

  private files() {
    return readdirSync(this.dir)
      .filter(name => name.endsWith(this.suffix) && validThreadId(name.slice(0, -this.suffix.length)))
      .sort().map(name => join(this.dir, name));
  }

  // Capture the existing publication before asking the live observer.
  // Neither a delayed confirmation nor a cached route can displace a
  // different generation published while that request was in flight.
  confirmation(): ((approved: boolean) => void) | undefined {
    const draft = this.draft;
    if (!draft) return;
    this.checkDirectory(draft.uid, true);
    const expected: Publication[] = [];
    const release = () => { for (const p of expected) p.close(); };
    try {
      for (const file of this.files()) expected.push(holdPublication(file));
    } catch (error) {
      release();
      throw error;
    }
    return approved => {
      try {
        if (!approved || this.draft !== draft) return;
        this.draft = undefined;
        if (this.write(draft.file, draft.contents, draft.uid, false, expected)) this.identity = draft.identity;
      } finally { release(); }
    };
  }

  publish(state: Snapshot, reading: Reading, style: TerminalStyle = terminalStyle, live = true, managed = false): boolean {
    const opening = live && !this.live;
    this.live = live;
    const writeInterval = live ? liveInterval : backgroundInterval;
    const uid = process.getuid?.();
    const id = state.thread.id;
    if (uid === undefined || !validThreadId(id)) {
      this.close();
      return false;
    }
    const dir = this.dir;
    const file = join(dir, id.toLowerCase() + this.suffix);
    if (this.owned && file !== this.owned.file) this.close();
    const contents = JSON.stringify(detailLines(state, reading, style));
    const { agent, name, approval, permissions, workspace } = state.thread;
    // Coalesce counters and rates only. An identity, policy, tool or task
    // transition must reach a viewer on the very next frame.
    const identity = JSON.stringify([agent.state, name, approval, permissions, reading.permission, workspace.cwd, style, state.thread.model,
      state.app?.cli_version, state.config?.profile, reading.branch, reading.agents, reading.plan, reading.mcps, reading.skills]);
    // Switching back within the heartbeat interval must republish immediately.
    const current = this.owned?.current() ?? false;
    if (managed && !current) {
      this.cancel();
      if (this.draft?.file === file) {
        this.draft.contents = contents;
        this.draft.identity = identity;
      } else this.draft = { file, contents, identity, uid };
      return false;
    }
    this.draft = undefined;
    const age = Date.now() - this.writtenAt;
    if (current && this.identity === identity && age >= 0) {
      if (this.last === contents && age < 15000) {
        this.cancel();
        return true;
      }
      // A burst of token counts needs one trailing write, even if Codex
      // stops redrawing. Never let an old timer reclaim a replacement's file.
      if (!opening && age < writeInterval) {
        this.pending = contents;
        this.timer ??= setTimeout(() => {
          const latest = this.pending;
          this.cancel();
          try {
            if (latest) this.write(file, latest, uid, true);
          } catch { this.report('details popup'); }
        }, writeInterval - age).unref();
        return true;
      }
    }
    this.cancel();
    const written = this.write(file, contents, uid, current);
    this.identity = identity;
    return written;
  }

  private checkDirectory(uid: number, create: boolean) {
    const dir = this.dir;
    if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077)) {
      throw new Error('Unsafe Codex status directory');
    }
  }

  private write(file: string, contents: string, uid: number, current: boolean, expected?: Publication[]) {
    this.checkDirectory(uid, !current);
    const unlock = claimFile(join(this.dir, this.suffix + '.publishing'));
    if (typeof unlock !== 'function') return false;
    try {
      if (current && !this.owned?.current()) return false;
      const previous = current ? [] : this.files();
      if (expected && previous.length && (previous.length !== expected.length ||
          expected.some((p, i) => p.file !== previous[i] || !p.current()))) return false;
      writePrivateState(file, contents);
      this.owned?.close();
      this.owned = holdPublication(file);
      this.last = contents;
      this.writtenAt = Date.now();
      for (const old of previous) if (old !== file) rmSync(old, { force: true });
      return true;
    } finally { unlock(); }
  }
}
