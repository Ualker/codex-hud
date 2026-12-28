/**
 * Approval-wait detection for the interactive Codex TUI.
 *
 * Codex does not persist approval requests in the rollout stream. The only
 * durable signal there is an open tool call with no matching output, which is
 * indistinguishable from a quiet long-running command. We therefore probe the
 * already-known main tmux pane only after that structural state has stalled,
 * and require paired approval UI text before changing the HUD phase.
 */

import { execFile } from 'child_process';
import { createHash } from 'node:crypto';
import { stripAnsi } from '../render/colors.js';

import { startProbe } from '../utils/probe-latency.js';
import type { ApprovalPolicy } from '../protocol/approval-policy.js';

import type { ToolActivity, TurnActivity } from '../types.js';

export const APPROVAL_STALL_MS = 5_000;
export const APPROVAL_PROBE_INTERVAL_MS = 10_000;

const TMUX_CAPTURE_TIMEOUT_MS = 3_000;
const TMUX_CAPTURE_MAX_BUFFER = 256 * 1024;

export interface ApprovalProbeInput {
  turnActivity?: TurnActivity | null;
  toolActivity?: ToolActivity | null;
  lastEventAt?: Date | null;
  approvalPolicy?: ApprovalPolicy;
}

type CapturePane = (pane: string) => Promise<string | null>;

const APPROVAL_TITLES = [
  /^Would you like to run the following command\?$/i,
  /^Do you want to approve network access to\s+["“][^"”]+["”]\?$/i,
  /^Would you like to grant these permissions\?$/i,
  /^Would you like to make the following edits\?$/i,
  /^.{1,100}\s+needs your approval\.$/i,
];

const CHOICE = /^([>›]\s*)?(\d+\.\s*)?(Yes|No)\b/i;
const CONFIRM = /(?:\benter|\breturn|↵|⏎)\]?\s+to confirm\b/i;
const CANCEL = /\besc(?:ape)?\]?\s+to cancel\b/i;
const SWITCH_THREADS = /\/agent\s+to switch threads\b/i;

/** Match the latest complete interaction, never controls from another part
 * of the transcript. Keep the selected body for the notification identity. */
function currentApproval(screen: string): string[] | undefined {
  const lines = stripAnsi(screen).split('\n')
    .map(line => line.trim().replace(/^[│┃]\s*|\s*[│┃]$/g, '').trim())
    .filter(line => line && !/^[─━╭╮╯╰└┘┌┐]+$/.test(line));
  // A composer shortcut or the two- or three-row native HUD can follow the
  // controls. Do not search through later transcript text for old buttons.
  if (/\? for shortcuts$/i.test(lines.at(-1) ?? '')) lines.pop();
  const context = lines.findIndex((line, i) => i > 0 && i >= lines.length - 2 && /^CTX\s/.test(line));
  if (context > 0 && /(?:^✦|\bWaiting\b|等待中)/.test(lines[context - 1])) lines.length = context - 1;
  for (let start = lines.length - 1; start >= 0; start--) {
    const title = lines[start].replace(/^(?:[•●]|⚠️?)\s*/, '');
    if (/^Approval needed in\s+.+/i.test(title)) {
      return start >= lines.length - 2 && SWITCH_THREADS.test(lines.at(-1)!) ? [title] : undefined;
    }
    if (!APPROVAL_TITLES.some(pattern => pattern.test(title))) continue;
    const surface = lines.slice(start + 1);
    if (surface.some(line => /^(?:[›■]|•\s+Working\b)/i.test(line) && !CHOICE.test(line))) return;

    let end = lines.length;
    const last = lines[end - 1];
    const footer = CANCEL.test(last) && (CONFIRM.test(last) || CONFIRM.test(lines[end - 2] ?? ''));
    if (footer) {
      end -= CONFIRM.test(last) ? 1 : 2;
      // A long choice can wrap onto several lines before the confirmation bar.
      for (let i = start + 1; i < end; i++) {
        if (CHOICE.test(lines[i])) { end = i; break; }
      }
    } else {
      let yes = false, no = false, marked = false;
      while (end > start + 1) {
        const line = lines[end - 1];
        const option = line.match(CHOICE);
        if (!option) break;
        if (option[3].toLowerCase() === 'yes') yes = true;
        else no = true;
        marked ||= Boolean(option[1] || option[2]) || option[0] === line || /\((?:[yn]|esc)\)$/i.test(line);
        end--;
      }
      if (!(yes && no && marked)) return;
    }
    return [title, ...lines.slice(start + 1, end)];
  }
}

/** Only the prompt body and pending calls identify an approval. Cursor/choice
 * changes and unrelated transcript text must not create another notification. */
function approvalIdentity(prompt: string[], input: ApprovalProbeInput): string {
  const calls = (input.toolActivity?.runningCalls ?? input.toolActivity?.recentCalls ?? [])
    .filter(call => call.status === 'running').map(call => call.id).sort();
  return createHash('sha256').update(JSON.stringify([input.turnActivity?.turnId, calls, prompt])).digest('hex');
}

export interface ApprovalDetectorOptions {
  mainPane?: string;
  stallMs?: number;
  probeIntervalMs?: number;
  capturePane?: CapturePane;
}

function dateMs(value: Date | null | undefined): number {
  const timestamp = value?.getTime();
  return timestamp !== undefined && Number.isFinite(timestamp)
    ? timestamp
    : 0;
}

export function isApprovalProbeCandidate(
  input: ApprovalProbeInput,
  nowMs: number = Date.now(),
  stallMs: number = APPROVAL_STALL_MS
): boolean {
  if (
    !Number.isFinite(nowMs) ||
    !Number.isFinite(stallMs) ||
    stallMs < 0 ||
    input.turnActivity?.phase !== 'running-tool' ||
    input.approvalPolicy === 'never'
  ) {
    return false;
  }

  const running = (input.toolActivity?.runningCalls ?? input.toolActivity?.recentCalls)?.filter(
    (call) => call.status === 'running'
  ) ?? [];
  if (running.length === 0) {
    return false;
  }

  const oldestCallMs = Math.min(
    ...running.map((call) => dateMs(call.timestamp)).filter((value) => value > 0)
  );
  if (!Number.isFinite(oldestCallMs) || nowMs - oldestCallMs < stallMs) {
    return false;
  }

  const lastOutputMs = Math.max(
    dateMs(input.lastEventAt),
    dateMs(input.turnActivity.lastActivityAt),
    dateMs(input.toolActivity?.lastUpdateTime)
  );
  return lastOutputMs > 0 && nowMs - lastOutputMs >= stallMs;
}

export function containsApprovalPrompt(screen: string): boolean {
  return currentApproval(screen) !== undefined;
}

function captureTmuxPane(pane: string): Promise<string | null> {
  return new Promise((resolve) => {
    const finishProbe = startProbe('tmux');
    execFile(
      'tmux',
      ['capture-pane', '-p', '-J', '-t', pane],
      {
        encoding: 'utf8',
        timeout: TMUX_CAPTURE_TIMEOUT_MS,
        maxBuffer: TMUX_CAPTURE_MAX_BUFFER,
      },
      (error, stdout) => {
        finishProbe();
        resolve(error ? null : stdout);
      }
    );
  });
}

export class ApprovalDetector {
  private readonly mainPane?: string;
  private readonly stallMs: number;
  private readonly probeIntervalMs: number;
  private readonly capturePane: CapturePane;
  private approvalNeeded = false;
  private approvalId: string | undefined;
  private lastProbeAtMs = Number.NEGATIVE_INFINITY;
  private probeInFlight = false;
  private generation = 0;
  private turnStartedAtMs?: number;
  private turnId?: string;
  private waitingSince?: number;
  private waitedMs?: number;

  constructor(options: ApprovalDetectorOptions = {}) {
    this.mainPane = options.mainPane;
    this.stallMs = options.stallMs ?? APPROVAL_STALL_MS;
    this.probeIntervalMs =
      options.probeIntervalMs ?? APPROVAL_PROBE_INTERVAL_MS;
    this.capturePane = options.capturePane ?? captureTmuxPane;
  }

  isApprovalNeeded(): boolean {
    return this.approvalNeeded;
  }

  /** Prompt time comes from observed pane state, never the duration of a quiet command. */
  observedWaitMs(turn: TurnActivity | null | undefined, nowMs = Date.now()): number | undefined {
    if (!turn || turn.turnStartedAtMs !== this.turnStartedAtMs || turn.turnId !== this.turnId) return;
    if (this.waitingSince === undefined) return this.waitedMs;
    const end = turn.phase === 'running-tool' ? nowMs : Math.min(nowMs, dateMs(turn.lastActivityAt));
    return (this.waitedMs ?? 0) + Math.max(0, end - this.waitingSince);
  }

  private updateWait(next: boolean, turn: TurnActivity | null | undefined, nowMs: number): void {
    if (next === this.approvalNeeded) return;
    if (next) this.waitingSince = nowMs;
    else {
      this.waitedMs = this.observedWaitMs(turn, nowMs);
      this.waitingSince = undefined;
    }
    this.approvalNeeded = next;
  }

  getApprovalId(): string | undefined {
    // Keep the last identity while the prompt is absent: clearing it would
    // reset the notifier's cooldown when the same prompt briefly flaps.
    return this.approvalId;
  }

  reset(): boolean {
    const changed = this.approvalNeeded;
    this.generation++;
    this.approvalNeeded = false;
    this.approvalId = undefined;
    this.turnStartedAtMs = this.turnId = this.waitingSince = this.waitedMs = undefined;
    this.lastProbeAtMs = Number.NEGATIVE_INFINITY;
    return changed;
  }

  /** Refresh the cached state; returns true only when the visible state changed. */
  async refresh(
    input: ApprovalProbeInput,
    nowMs: number = Date.now()
  ): Promise<boolean> {
    const turn = input.turnActivity;
    const changedTurn = this.turnStartedAtMs !== turn?.turnStartedAtMs || this.turnId !== turn?.turnId;
    const cleared = changedTurn && this.reset();
    this.turnStartedAtMs = turn?.turnStartedAtMs;
    this.turnId = turn?.turnId;
    if (!isApprovalProbeCandidate(input, nowMs, this.stallMs)) {
      if (this.probeInFlight) {
        this.generation++;
      }
      if (!this.approvalNeeded) return cleared;
      this.updateWait(false, turn, nowMs);
      return true;
    }

    if (
      !this.mainPane ||
      this.probeInFlight ||
      (nowMs >= this.lastProbeAtMs && nowMs - this.lastProbeAtMs < this.probeIntervalMs)
    ) {
      return cleared;
    }

    this.lastProbeAtMs = nowMs;
    this.probeInFlight = true;
    const generation = this.generation;
    try {
      const screen = await this.capturePane(this.mainPane);
      // Session changes invalidate an in-flight capture from the prior turn.
      if (generation !== this.generation) {
        return false;
      }
      // A transient tmux timeout does not prove a previously observed prompt
      // disappeared; the structural state or a later successful probe clears it.
      if (screen === null) return cleared;
      const prompt = currentApproval(screen);
      const next = prompt !== undefined;
      const nextId = prompt ? approvalIdentity(prompt, input) : this.approvalId;
      if (next === this.approvalNeeded && nextId === this.approvalId) {
        return cleared;
      }
      this.updateWait(next, turn, nowMs);
      this.approvalId = nextId;
      return true;
    } finally {
      this.probeInFlight = false;
    }
  }
}
