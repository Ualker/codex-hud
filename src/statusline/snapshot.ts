import { calculateContextUsage, type ContextUsageBreakdown } from '../context-usage.js';
import { quotaRemaining, sanitizeTerminalText } from '../render/colors.js';
import { sanitizeDisplayText } from '../utils/display-text.js';
import { formatCompoundDuration } from '../utils/format-age.js';
import type { bindingLabels } from './format.js';
import type { Activity } from './activity.js';

// Subset of Codex's create-statusline/references/statusline.d.ts (0.180).
// Rate limits belong to an account pool, while cumulative usage belongs to the thread.
interface Window {
  used_percent: number;
  window_minutes: number | null;
  resets_at?: number | null;
}

export interface Snapshot {
  account?: {
    workspace?: { headline?: string };
    rate_limits?: { limit_id: string; primary_limit?: Window | null; secondary_limit?: Window | null }[];
  };
  app?: { cli_version?: string; display_mode?: string };
  config?: { profile?: string };
  thread: {
    id: string;
    name?: string | null;
    workspace: { cwd: string };
    agent: { state: 'starting' | 'thinking' | 'working' | 'waiting' | 'ready' };
    model: {
      display_name: string; id?: string; provider?: string; reasoning_level?: string;
      service_tier?: string; service_tier_display_name?: string; access_program?: string;
    };
    permissions?: { display_name?: string; type?: string; profile_id?: string; file_system?: {type: string}; network?: string };
    approval?: { policy?: string; reviewer?: string };
    usage: {
      context: { used_percentage?: number; used_tokens?: number; context_window_size?: number };
      total?: { total_input_tokens: number; output_tokens: number; cache_read_input_tokens?: number;
        cache_write_input_tokens?: number; other_input_tokens?: number };
      cost?: { total_cost_usd?: number; total_credits?: number };
    };
  };
}

export interface Reading extends Activity {
  tps?: number;
  branch?: string;
  details?: boolean;
  keys?: string;
  bindingStatus?: keyof typeof bindingLabels;
  statusSince?: number;
  now: number;
}

export function label(value: unknown): string {
  return typeof value === 'string' ? sanitizeTerminalText(sanitizeDisplayText(value, 256) ?? '') : '';
}

// Codex's native snapshot is authoritative when present. On shared remote
// daemons Codex 0.180 can omit thread.permissions for danger-full-access, in
// which case the verified runtime permission observed for the same thread fills in.
export function effectivePermission(snapshot: Snapshot, data: Pick<Reading, 'permission'>): string {
  return label(snapshot.thread.permissions?.display_name) || label(data.permission);
}

const states = { starting: '启动中', thinking: '思考中', working: '工作中', waiting: '等待中', ready: '就绪' };
export function statusName(state: Snapshot['thread']['agent']['state'], chinese: boolean): string {
  return chinese ? states[state] : state[0].toUpperCase() + state.slice(1);
}

export function validCount(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0;
}

export function validThreadId(id: string): boolean {
  return /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id);
}

export function measurements({ account, thread }: Snapshot, now: number) {
  const { context, total } = thread.usage;
  const used = context.used_tokens;
  const capacity = context.context_window_size;
  let percent = validCount(context.used_percentage) ? Math.min(100, Math.round(context.used_percentage)) : undefined;
  // The snapshot supplies raw counts even when its percentage excludes the
  // reserved context. Pair only matching figures and keep raw data for Details.
  let contextBreakdown: ContextUsageBreakdown | undefined;
  if (validCount(used) && validCount(capacity) && capacity > 0) {
    const effective = calculateContextUsage(used, capacity);
    percent ??= effective.percent;
    if (percent === effective.percent) contextBreakdown = effective;
    else if (used <= capacity && Math.round(used / capacity * 100) === percent) {
      contextBreakdown = { used, total: capacity, percent };
    }
  }
  const cache = total && validCount(total.total_input_tokens) && total.total_input_tokens > 0 &&
    validCount(total.cache_read_input_tokens) && total.cache_read_input_tokens <= total.total_input_tokens
    ? Math.round(100 * total.cache_read_input_tokens / total.total_input_tokens) : undefined;

  const quotas = quotaSnapshot(account, now).windows.map(({ name, left, resetAt }) => ({
    name, left, reset: resetAt ? formatCompoundDuration(resetAt - now) : undefined,
  }));
  return { used, capacity, percent, contextBreakdown, cache, quotas };
}

// A single, minimal projection feeds both the display and the observer.
// Never send account identifiers or the complete MCP snapshot over IPC.
export interface NativeQuota {
  pool: 'codex' | 'single' | 'unknown';
  windows: { name: '5h' | '7d'; left: number; resetAt?: number }[];
}

export function quotaSnapshot(account: Snapshot['account'], now: number): NativeQuota {
  const pools = account?.rate_limits ?? [];
  // Do not combine a weekly value from one pool with a 5h value from another.
  const pool = pools.find(p => p.limit_id === 'codex') ?? (pools.length === 1 ? pools[0] : undefined);
  const windows = [pool?.primary_limit, pool?.secondary_limit];
  const quotas = [300, 10080].flatMap<NativeQuota['windows'][number]>(minutes => {
    const window = windows.find(w => w?.window_minutes === minutes);
    if (!window || !validCount(window.used_percent)) return [];
    const reset = window.resets_at;
    if (validCount(reset) && reset * 1000 <= now) return [];
    return [{
      name: minutes === 300 ? '5h' : '7d',
      left: quotaRemaining(window.used_percent),
      resetAt: validCount(reset) ? reset * 1000 : undefined,
    }];
  });
  return { pool: !pool ? 'unknown' : pool.limit_id === 'codex' ? 'codex' : 'single', windows: quotas };
}

// Some providers publish output tokens only at completion. Include that last
// sample, but never divide a delayed batch by the time since the last redraw.
export class OutputRate {
  private sample?: { time: number; seen: number; count: number; rate?: number };
  private completed?: { count: number; rate?: number };

  update({ agent, usage }: Snapshot['thread'], now: number): number | undefined {
    const count = usage.total?.output_tokens;
    const prev = this.sample;
    const done = agent.state === 'ready';
    if (!validCount(count) || agent.state === 'waiting' || agent.state === 'starting') {
      this.sample = undefined;
      this.completed = undefined;
      return;
    }
    if (done && !prev) return this.completed?.count === count ? this.completed.rate : undefined;
    this.completed = undefined;
    if (!prev || now < prev.seen || now - prev.seen > 10_000 || count < prev.count) {
      this.sample = done ? undefined : { time: now, seen: now, count };
      return;
    }
    prev.seen = now;
    const elapsed = now - prev.time;
    const changed = count > prev.count && elapsed >= 250;
    const rate = changed ? (count - prev.count) * 1000 / elapsed : elapsed <= 3000 ? prev.rate : undefined;
    if (done) {
      this.completed = { count, rate };
      this.sample = undefined;
    } else if (changed) {
      this.sample = { time: now, seen: now, count, rate };
    }
    return rate;
  }
}
