/**
 * Open codex-hud panes, as reported by tmux.
 *
 * The overview used to define "active session" as "rollout file written
 * recently", which is not what the dashboard is for. Measured on this machine:
 * two Codex sessions open in tmux, and no mtime window surfaced either of them
 * — one had not written since a resume five days earlier, and the other had no
 * rollout file at all, because Codex creates a rollout lazily on the first
 * turn. Every window from one minute to twelve hours returned zero rows.
 *
 * Each HUD publishes what it is bound to onto its own tmux session, so the
 * dashboard can enumerate the sessions that are genuinely open right now
 * instead of inferring it from file timestamps.
 */

import { execFile } from 'child_process';

import { startProbe } from '../utils/probe-latency.js';
import { getCodexDataNamespace } from '../utils/codex-path.js';
import { exactSession, publisherPane } from '../utils/tmux-server.js';
import { publisherId, writeSessionOptions } from '../observer/publication.js';
import { sameSession } from '../utils/diagnostics-contract.js';
import { getProcessStartTimesMs } from './process-start-times.js';
import { isProcessAlive } from './codex-liveness.js';

/**
 * Matches the pane-probe timeout in session-finder, for the same measured
 * reason: on a loaded machine a bare `/bin/sh` spawn takes 0.7-2.1s here, so a
 * two-second budget expired on 10 of 25 consecutive calls. Timing out returns
 * no bindings, which silently drops every open HUD from the overview and
 * leaves the mtime scan — the source this collector exists to replace — as the
 * only answer. Nothing waits on this call: it refreshes a cache that keeps
 * serving its previous snapshot, so a late result costs nothing.
 */
const TMUX_TIMEOUT_MS = 8000;
const TMUX_MAX_BUFFER = 1024 * 1024;

/**
 * One option carrying the whole binding.
 *
 * Per-field options are not an alternative: publishing three of them
 * concurrently let an unbind and the rebind that followed it interleave, and
 * the live HUDs ended up advertising a session id from the new binding beside
 * an empty cwd from the old one.
 *
 * The payload is base64 because tmux escapes non-printable bytes *as it
 * stores them* — a `\x1f`-joined value came back as the four literal
 * characters `\`, `0`, `3`, `7` from both show-option and a format string, so
 * no control-character delimiter can survive the round trip. Base64's
 * alphabet is stored verbatim and cannot collide with a path or a session
 * name, which removes the delimiter question entirely.
 */
const BOUND_OPTION = '@codex_hud_bound';

interface BoundPayload {
  namespace: string;
  tmuxSid?: string;
  label?: string;
  tmuxSession: string;
  sessionId: string | null;
  previousSessionId?: string;
  ownerPid?: number;
  ownerStartedAt?: number;
  rolloutPath?: string;
  cwd?: string;
  approvalNeeded?: boolean;
  likelyInterrupted?: boolean;
  codexExited?: boolean;
  freshPrompt?: boolean;
  activeAgentCount?: number;
}

export interface OpenHudBinding {
  label?: string;
  tmuxSession: string;
  /** Live HUD pane, usable as an exact wrapper --target on this tmux server. */
  tmuxPane?: string;
  /** Null while a confirmed new session is waiting for its real thread ID. */
  sessionId: string | null;
  previousSessionId?: string;
  /** Absent when the bound session has not produced a rollout yet. */
  rolloutPath?: string;
  /**
   * The HUD's working directory. A session with no rollout has no parsed cwd,
   * and the dashboard's leading column is the project name.
   */
  cwd?: string;
  /** The owning HUD confirmed an approval prompt in its current main pane. */
  approvalNeeded?: boolean;
  /**
   * The owning HUD confirmed a stream-error banner on its main pane. Same
   * kind of evidence as `approvalNeeded` — pane text only the owning HUD can
   * read — and the dashboard exists to say which session needs a human, so a
   * dead turn must not keep reading as "Thinking" on every other HUD.
   */
  likelyInterrupted?: boolean;
  /** The owning HUD confirmed the Codex process left the main pane. */
  codexExited?: boolean;
  /**
   * The owning HUD confirmed a new session through the current connection's
   * successful start notification, or the legacy footer fallback. The old
   * task's data must not remain visible while the new ID/rollout is pending.
   */
  freshPrompt?: boolean;
  /** Visible active subagents owned by this HUD's root session. */
  activeAgentCount?: number;
}

/** A pending row has pane identity, never a fabricated Codex session ID. */
export function hudBindingRowId(binding: Pick<OpenHudBinding, 'sessionId' | 'tmuxSession'>): string {
  return binding.sessionId ?? `hud:${binding.tmuxSession}`;
}

function tmux(args: readonly string[]): Promise<string | null> {
  return new Promise((resolve) => {
    const finishProbe = startProbe('tmux');
    execFile(
      'tmux',
      args,
      {
        encoding: 'utf8',
        timeout: TMUX_TIMEOUT_MS,
        maxBuffer: TMUX_MAX_BUFFER,
      },
      (error, stdout) => {
        finishProbe();
        // Running outside tmux, a dead server, or a tmux too old for the
        // format used here are all "no data", never a HUD failure.
        resolve(error ? null : stdout);
      }
    );
  });
}

// Bindings are published in call order. Without this an unbind issued before
// a rebind could still land after it, leaving a stale advertisement behind.
let publishQueue: Promise<unknown> = Promise.resolve();
const publishedValues = new Map<string, string>();
let ownerStart: Promise<number | undefined> | undefined;

function getOwnerStart(): Promise<number | undefined> {
  if (!ownerStart) {
    const attempt = getProcessStartTimesMs([String(process.pid)])
      .catch(() => undefined)
      .then((starts) => {
        const value = starts?.get(String(process.pid));
        if (value !== undefined && Number.isFinite(value) && value > 0) return value;
        if (ownerStart === attempt) ownerStart = undefined;
        return undefined;
      });
    ownerStart = attempt;
  }
  return ownerStart;
}

interface OwnerIdentity {
  ownerPid?: number;
  ownerStartedAt?: number;
}
type DecodedBinding = OpenHudBinding & OwnerIdentity & { namespace?: string; tmuxSid?: string };

async function liveOwners(
  bindings: readonly OwnerIdentity[], { keepUnverified = false } = {}
): Promise<Set<OwnerIdentity>> {
  const alive = bindings.filter(binding => binding.ownerPid && isProcessAlive(String(binding.ownerPid)));
  const starts = await getProcessStartTimesMs(alive
    .filter(binding => binding.ownerStartedAt !== undefined && binding.ownerPid !== process.pid)
    .map(binding => String(binding.ownerPid)));
  // This process cannot reuse its own PID while running. Reuse its birth
  // time instead of spawning ps every time a one-HUD overview refreshes.
  if (alive.some(binding => binding.ownerPid === process.pid && binding.ownerStartedAt !== undefined)) {
    const selfStart = await getOwnerStart();
    if (selfStart !== undefined) starts.set(String(process.pid), selfStart);
  }
  return new Set(alive.filter(binding => {
    const observed = starts.get(String(binding.ownerPid));
    return binding.ownerStartedAt === undefined || observed === binding.ownerStartedAt ||
      (keepUnverified && observed === undefined);
  }));
}

/** Also used when activating a cached overview row. */
export async function isHudBindingOwnerAlive(binding: OwnerIdentity): Promise<boolean> {
  if (binding.ownerPid === undefined) return true; // Legacy publisher.
  if (!Number.isInteger(binding.ownerPid) || binding.ownerPid <= 0) return false;
  return (await liveOwners([binding])).has(binding);
}

/**
 * Publish this HUD's binding onto its own tmux session. Called on every
 * binding change; a missing tmux session name simply makes it a no-op.
 */
export async function publishHudBinding(
  tmuxSession: string | undefined,
  sessionId: string | null,
  rolloutPath: string | null,
  cwd: string,
  approvalNeeded: boolean = false,
  likelyInterrupted: boolean = false,
  codexExited: boolean = false,
  freshPrompt: boolean = false,
  label?: string,
  previousSessionId?: string,
  activeAgentCount?: number
): Promise<boolean> {
  if (!tmuxSession) {
    return true;
  }

  const payload: BoundPayload | null = sessionId || freshPrompt
    ? {
        tmuxSession,
        tmuxSid: publisherId(),
        namespace: getCodexDataNamespace(),
        sessionId,
        ...(previousSessionId ? { previousSessionId } : {}),
        ownerPid: process.pid,
        ...(label ? { label } : {}),
        ...(rolloutPath ? { rolloutPath } : {}),
        ...(cwd ? { cwd } : {}),
        ...(approvalNeeded ? { approvalNeeded: true } : {}),
        ...(likelyInterrupted ? { likelyInterrupted: true } : {}),
        ...(codexExited ? { codexExited: true } : {}),
        ...(freshPrompt ? { freshPrompt: true } : {}),
        ...(activeAgentCount && activeAgentCount > 0 ? { activeAgentCount } : {}),
      }
    : null;
  // Enqueue before awaiting the owner. The startup clear usually finds no
  // advertisement; the first real publish can reuse the binding's ps walk.
  const next = publishQueue.then(async () => {
    if (payload) {
      payload.ownerStartedAt = await getOwnerStart();
      // The publisher retries from current state. Never advertise a PID alone.
      if (payload.ownerStartedAt === undefined) return false;
      const value = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
      const done = startProbe('tmux');
      const published = await writeSessionOptions(tmuxSession, { [BOUND_OPTION]: value }, TMUX_TIMEOUT_MS)
        .then(() => true, () => false).finally(done);
      const key = publisherId() ?? tmuxSession;
      if (published) {
        publishedValues.set(key, value);
        return true;
      }
      // The old thread must not stay clickable while the new write retries.
      // Never clear an option another renderer installed in the meantime.
      if (publishedValues.has(key)) await clearPublishedBinding(tmuxSession);
      return false;
    }
    return clearPublishedBinding(tmuxSession);
  });
  // Keep the chain alive even if one publish fails.
  publishQueue = next.catch(() => undefined);
  return next;
}

async function clearPublishedBinding(tmuxSession: string): Promise<boolean> {
  const key = publisherId() ?? tmuxSession;
  let expected = publishedValues.get(key);
  if (!expected) {
    // A killed predecessor cannot run its shutdown handler. A fresh,
    // unbound HUD may remove that advertisement, but never a live owner's.
    const stored = await tmux(['show-option', '-qv', '-t', exactSession(key), BOUND_OPTION]);
    if (stored === null) return false;
    expected = stored.trim();
    if (!expected) return true;
    const old = decodeBinding(expected);
    if (!old?.ownerPid || (old.ownerPid !== process.pid &&
        (await liveOwners([old], { keepUnverified: true })).has(old))) return true;
  }
  const done = startProbe('tmux');
  const cleared = await writeSessionOptions(tmuxSession, { [BOUND_OPTION]: '' }, TMUX_TIMEOUT_MS, [], { [BOUND_OPTION]: expected })
    .then(() => true, () => false).finally(done);
  if (!cleared) return false;
  publishedValues.delete(key);
  return true;
}

function decodeBinding(encoded: string): DecodedBinding | null {
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(encoded, 'base64').toString('utf8')
    );
    if (typeof parsed !== 'object' || parsed === null) {
      return null;
    }
    const {
      tmuxSession,
      tmuxSid,
      sessionId,
      previousSessionId,
      rolloutPath,
      cwd,
      approvalNeeded,
      likelyInterrupted,
      codexExited,
      freshPrompt,
      activeAgentCount,
      label,
      namespace,
      ownerPid,
      ownerStartedAt,
    } = parsed as Record<string, unknown>;
    if (typeof tmuxSession !== 'string' ||
      !(typeof sessionId === 'string' || (sessionId === null && freshPrompt === true))) {
      return null;
    }
    if (!tmuxSession || sessionId === '' || (tmuxSid !== undefined && (typeof tmuxSid !== 'string' || !/^\$\d+$/.test(tmuxSid)))) {
      return null;
    }
    return {
      tmuxSession,
      tmuxSid,
      sessionId,
      ...(typeof previousSessionId === 'string' && previousSessionId ? { previousSessionId } : {}),
      ...(typeof namespace === 'string' ? { namespace } : {}),
      ...(typeof ownerPid === 'number' && Number.isInteger(ownerPid) && ownerPid > 0 ? { ownerPid } : {}),
      ...(typeof ownerStartedAt === 'number' && Number.isFinite(ownerStartedAt) ? { ownerStartedAt } : {}),
      ...(typeof label === 'string' ? {label} : {}),
      ...(typeof rolloutPath === 'string' && rolloutPath
        ? { rolloutPath }
        : {}),
      ...(typeof cwd === 'string' && cwd ? { cwd } : {}),
      ...(approvalNeeded === true ? { approvalNeeded: true } : {}),
      ...(likelyInterrupted === true ? { likelyInterrupted: true } : {}),
      ...(codexExited === true ? { codexExited: true } : {}),
      ...(freshPrompt === true ? { freshPrompt: true } : {}),
      ...(typeof activeAgentCount === 'number' && Number.isInteger(activeAgentCount) && activeAgentCount > 0
        ? { activeAgentCount }
        : {}),
    };
  } catch {
    // A HUD from a different build, or a hand-edited option.
    return null;
  }
}

/**
 * Every tmux session currently running a HUD bound to a Codex session.
 * Returns an empty list when tmux is unavailable, so callers degrade to
 * whatever else they know rather than showing an error.
 */
export async function listOpenHudBindings(options: { strict?: boolean; namespace?: string } = {}): Promise<OpenHudBinding[]> {
  // A retained session option is not evidence that the owning HUD still
  // runs. Query identity and pane liveness in the same tmux snapshot.
  // Use tab delimiters so tmux session names containing spaces survive parsing.
  const stdout = await tmux(['list-panes', '-a', '-F', `#{session_name}\t#{pane_id}\t#{pane_dead}\t${publisherPane}\t#{${BOUND_OPTION}}\t#{session_id}`]);
  if (stdout === null) {
    if (options.strict) throw new Error('Unable to refresh open HUD panes');
    return [];
  }

  const bindings: OpenHudBinding[] = [];
  const candidates: DecodedBinding[] = [];
  const expectedNamespace = options.namespace ?? getCodexDataNamespace();
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    let sessionName: string;
    let paneId: string;
    let paneDead: string;
    let hudPane: string;
    let encoded: string;
    let sid: string | undefined;
    if (line.includes('\t')) {
      const parts = line.split('\t');
      if (parts.length !== 5 && parts.length !== 6) continue;
      [sessionName, paneId, paneDead, hudPane, encoded, sid] = parts;
      if (!/^%\d+$/.test(paneId) || !/^[01]$/.test(paneDead) || !/^%\d+$/.test(hudPane) || !/^\S+$/.test(encoded)) continue;
    } else {
      const match = /^(.+?) (%\d+) ([01]) (%\d+) (\S+)$/.exec(line);
      if (!match) continue;
      [, sessionName, paneId, paneDead, hudPane, encoded] = match;
    }
    if (paneId !== hudPane || paneDead !== '0') continue;
    // A tmux session with no HUD, or a HUD that is not bound, renders empty.
    if (!encoded) {
      continue;
    }
    const decoded = decodeBinding(encoded);
    if (!decoded || decoded.namespace !== expectedNamespace) {
      continue;
    }
    if (!sameSession(decoded, sessionName, sid)) continue;
    candidates.push({ ...decoded, tmuxSession: sessionName, tmuxPane: paneId });
  }
  const owners = await liveOwners(candidates);
  for (const decoded of candidates) {
    // Older publishers without ownership metadata remain readable during a
    // rolling upgrade. New payloads must match a live process incarnation.
    if (decoded.ownerPid && !owners.has(decoded)) continue;
    const { namespace: _namespace, ownerPid: _pid, ownerStartedAt: _started, tmuxSid: _sid, ...binding } = decoded;
    bindings.push(binding);
  }
  return bindings;
}
