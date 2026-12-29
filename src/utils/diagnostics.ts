import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { attentionKind } from './detector-phases.js';
import { exactSession, publisherPane } from './tmux-server.js';
import { DIAGNOSTICS_OPTION, DIAGNOSTICS_TTL_MS } from './diagnostics-contract.js';
import type { HudData, PeerSummary } from '../types.js';

const exec = promisify(execFile);
const ATTENTION_OPTION = '@codex_hud_attention';
const PERIOD_MS = 10_000;
const DEEP_IDLE_PERIOD_MS = 25_000;
const TMUX_TIMEOUT_MS = 8_000;
const MAX_FAILURE_BACKOFF_MS = 30_000;
type Attention = keyof PeerSummary;
type DiagnosticData = {
  startedAt: Date;
  binding: { lastCheckAt: number | null; sessionId: string | null; lastChange?: { at: Date; reason: string };
    source?: string; awaitingSessionId?: boolean; awaitingFirstTurn?: boolean; publicationPending?: boolean;
    reliability?: string; waitingReason?: string };
  namespace: string;
  attention?: Attention;
  panelOpen?: boolean;
  settingsId?: string;
  sample: () => object;
};

export function attentionFor(data: HudData): Attention | undefined {
  if (data.paneFreshSession || data.codexExited || data.pendingBytes) return;
  return attentionKind(data.turnActivity?.phase, data.pendingQuestionCount, data.collectorHealth?.rollout?.status === 'error');
}

interface Peer {
  namespace: string;
  id: string;
  kind: Attention;
  pid: number;
  parent: number;
  at: number;
}

const peerFormat = `#{pane_id} ${publisherPane} #{pane_dead} #{?#{==:#{@codex_hud_layout},native},#{@codex_hud_supervisor},#{pane_pid}} #{@codex_hud_attention}`;

/** A live renderer can be the pane process itself or the child of the wrapper. */
export function readPeerSignals(output: string, namespace: string, now: number): Peer[] {
  const peers: Peer[] = [];
  for (const line of output.split('\n')) {
    const [pane, hudPane, dead, owner, encoded] = line.split(' ');
    if (pane !== hudPane || dead !== '0' || !encoded || encoded.length > 2048) continue;
    try {
      const peer: Peer = JSON.parse(Buffer.from(encoded, 'base64').toString());
      if (peer.namespace !== namespace || peer.pid === process.pid ||
          typeof peer.id !== 'string' || !peer.id || !Number.isSafeInteger(peer.pid) || peer.pid <= 0 ||
          !Number.isFinite(peer.at) || now < peer.at || now - peer.at >= DIAGNOSTICS_TTL_MS ||
          (peer.pid !== Number(owner) && peer.parent !== Number(owner)) ||
          !['approvals', 'questions', 'issues'].includes(peer.kind)) continue;
      process.kill(peer.pid, 0);
      peers.push(peer);
    } catch { /* Malformed advertisement or exited owner. */ }
  }
  return peers;
}

let peers: Peer[] = [];
export function peerAttention(self?: string, signals = peers, now = Date.now()): Map<string, Attention> {
  const kinds = new Map<string, Attention>();
  for (const { id, kind, at } of signals) {
    if (id === self || now < at || now - at >= DIAGNOSTICS_TTL_MS) continue;
    const previous = kinds.get(id);
    if (!previous || kind === 'approvals' || (kind === 'questions' && previous === 'issues')) kinds.set(id, kind);
  }
  return kinds;
}
export function peerSummary(self?: string, signals = peers, now = Date.now()): PeerSummary | undefined {
  if (!signals.length) return;
  const kinds = peerAttention(self, signals, now);
  if (!kinds.size) return;
  const summary = { approvals: 0, questions: 0, issues: 0 };
  for (const kind of kinds.values()) summary[kind]++;
  return summary;
}

let inFlight = false;
let pending: (() => void) | undefined;
let lastWrite = 0;
let publishedFirstCheck = false;
let previousSession: string | undefined;
let previousSignal = '';
let previousSingle = false;
let previousBinding = '';
let retryAfterMs = 0;
let failureBackoffMs = 0;

/** Publish an atomic diagnostic snapshot. Piggyback a tiny attention feed on
 * the same tmux client so single view never scans peer logs or spawns a poller. */
export function publishDiagnostics(
  session: string | undefined, data: DiagnosticData, single: boolean, onChange: () => void,
  deepIdle: boolean = false
): void {
  if (!session) return;
  if (inFlight) {
    // Keep only the newest frame. Recheck the write interval and backoff
    // after the in-flight update settles, including during rapid /resume.
    pending = () => publishDiagnostics(session, data, single, onChange, deepIdle);
    return;
  }
  if (previousSession !== session) {
    previousSession = session;
    lastWrite = 0;
    publishedFirstCheck = false;
    previousSignal = '';
    previousSingle = false;
    previousBinding = '';
    retryAfterMs = 0;
    failureBackoffMs = 0;
  }
  const firstCheck = !publishedFirstCheck && data.binding.lastCheckAt !== null;
  const now = Date.now();
  if (retryAfterMs > 0 && now >= retryAfterMs - MAX_FAILURE_BACKOFF_MS && now < retryAfterMs) {
    return;
  }
  const id = data.binding.sessionId;
  const kind = data.attention;
  const signal = kind && id ? kind + ':' + id : '';
  const bindingKey = JSON.stringify([id, data.binding.lastChange?.at, data.binding.publicationPending,
    data.binding.reliability, data.binding.waitingReason, data.binding.source, data.binding.awaitingSessionId,
    data.binding.awaitingFirstTurn, data.panelOpen, data.settingsId]);
  const period = deepIdle ? DEEP_IDLE_PERIOD_MS : PERIOD_MS;
  if (!firstCheck && bindingKey === previousBinding && single === previousSingle && signal === previousSignal &&
      now >= lastWrite && now - lastWrite < period) return;
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64');
  const { sample, ...status } = data;
  const payload = encode({
    schemaVersion: 1, pid: process.pid, parentPid: process.ppid,
    node: process.version, updatedAt: new Date(now), ...status, ...sample(),
  });
  const target = exactSession(session);
  const args = ['set-option', '-t', target, DIAGNOSTICS_OPTION, payload];
  if (signal || previousSignal || !lastWrite) {
    const status = id && kind ? encode({ namespace: data.namespace, id, kind, at: now,
      pid: process.pid, parent: process.ppid } satisfies Peer) : '';
    args.push(';', 'set-option', '-t', target, ATTENTION_OPTION, status);
  }
  if (single) args.push(';', 'list-panes', '-a', '-F', peerFormat);
  inFlight = true;
  void exec('tmux', args, { timeout: TMUX_TIMEOUT_MS, maxBuffer: 1024 * 1024 })
    .then(({ stdout }) => {
      lastWrite = now;
      retryAfterMs = 0;
      failureBackoffMs = 0;
      previousSignal = signal;
      previousBinding = bindingKey;
      previousSingle = single;
      if (firstCheck) publishedFirstCheck = true;
      if (!single) { peers = []; return; }
      const before = peerSummary(id ?? undefined);
      peers = readPeerSignals(stdout, data.namespace, Date.now());
      if (JSON.stringify(before) !== JSON.stringify(peerSummary(id ?? undefined))) onChange();
    })
    .catch(() => {
      // Exponential backoff prevents a 500ms tmux/IPC storm under load.
      failureBackoffMs = failureBackoffMs ? Math.min(MAX_FAILURE_BACKOFF_MS, failureBackoffMs * 2) : 2_000;
      retryAfterMs = Date.now() + failureBackoffMs;
    })
    .finally(() => {
      inFlight = false;
      const next = pending;
      pending = undefined;
      next?.();
    });
}
