import { observer } from './observer/launch.js';
import { FooterFeed, panelQuota } from './observer/footer.js';
import { apply } from './observer/options.js';
import { ownSession } from './observer/publication.js';
import { PanelHost } from './panel/host.js';
import { waitForThread } from './panel/transition.js';
import { panelTransition } from './statusline/health.js';
import { sessionPhase, verifiedThread } from './observer/session-state.js';
import { panelTabs, type PanelTab } from './render/panel-chrome.js';
import { isRootRolloutForCwd } from './utils/rollout-wake.js';
import { attentionFor, peerAttention, peerSummary, publishDiagnostics } from './utils/diagnostics.js';
import { terminalStyle } from './render/colors.js';
import { FrameScheduler } from './utils/frame-scheduler.js';
import { COLLECTOR_TICK_MS, collectorDue, getRenderStats, type RefreshReason } from './utils/refresh-metrics.js';
import { syncInputStats } from './utils/regular-file.js';
import { loadUiState, savePreferences, saveWorkingDirectory, normalizePreferences, type PreferenceSources,
  isLiveOverviewTarget, focusSession, focusPreviousSession, recentSessions, cancelNavigation } from './ui/state.js';
import type { HistoryEntry } from './ui/session-history.js';
import { OverviewView, filterKeys } from './ui/overview.js';
import type { InputHandlers } from './ui/input.js';
import { LineEditor, type LineEditorAction } from './ui/line-editor.js';
import { installFatalHandlers } from './utils/fatal-error.js';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { PanelProject } from './observer/project.js';
import { availableRollout, SessionFinder } from './collectors/session-finder.js';
import type { SessionFile } from './collectors/rollout-discovery.js';
import { getInProcessTuiDiagnostics } from './collectors/in-process-tuis.js';
import { getLedgerTailDiagnostics } from './collectors/ledger-tail.js';
import {
  AgentActivityCollector,
  AGENT_INACTIVITY_TIMEOUT_ENV,
  parseAgentInactivityTimeoutMs,
} from './collectors/agent-activity.js';
import { RolloutIdentityError, RolloutParser } from './collectors/rollout.js';
import { latestWindowObservedAt, liveWindows, windowObservedAtMs } from './collectors/rate-limit-windows.js';
import {
  hudBindingRowId,
  publishHudBinding,
} from './collectors/open-huds.js';
import { AccountQuota, ACCOUNT_LIMITS_INTERVAL_MS } from './collectors/account-quota.js';
import type { OverviewCollector } from './collectors/overview.js';
import { ApprovalDetector, isApprovalProbeCandidate } from './collectors/approval-detector.js';
import { StallDetector, isStallProbeCandidate } from './collectors/stall-detector.js';
import { CodexLivenessProbe, isLivenessProbeCandidate } from './collectors/codex-liveness.js';
import { extractCodexCliPolicy } from './collectors/runtime-hooks.js';
import { FreshPromptDetector } from './collectors/fresh-prompt-detector.js';
import { withDetectorPhases } from './utils/detector-phases.js';
import { createParseQueue } from './utils/parse-queue.js';
import { AsyncSnapshotCache } from './utils/async-snapshot-cache.js';
import { slowProbes, startProbe, getProbeDiagnostics } from './utils/probe-latency.js';
import { getSqliteWorkerResources, setSqliteDeepIdle } from './collectors/sqlite.js';
import { getSqliteDiagnostics, recentSqliteActivity } from './utils/sqlite-probe.js';
import { sampleCpu } from './utils/runtime-samples.js';
import { getCodexDataNamespace } from './utils/codex-path.js';
import {
  liveCadence,
  type CadencePlan,
} from './utils/idle-policy.js';
import { HudFileWatcher } from './collectors/file-watcher.js';
import type { PanelView } from './render/index.js';
import {
  cycleToolDetailsMode,
  setToolDetailsMode,
  toolDetailsMode,
} from './render/lines/tool-display.js';
import { toggleHudDetails, setHudDetails, hudDetailsExpanded } from './render/detail-level.js';
import { settingWord, text } from './render/locale.js';
import { HudNotifier } from './notify.js';
import { stopNotifications } from './notify-command.js';
import { logHudError } from './utils/hud-log.js';
import { recordCollectorFailure } from './utils/collector-health.js';
import { buildContextUsage } from './context-usage.js';
import { currentBuildId } from '../scripts/build-identity.mjs';
import type {
  HudData,
  HudDisplayMode,
  SessionOverview,
  CollectorHealth,
  CollectorHealthMap,
} from './types.js';

// Session start time
const SESSION_START = new Date();

// Freeze the running JavaScript at startup. Keep the entry timestamp only
// for display, since a clean rebuild can emit exactly the same code.
const HUD_ENTRY_PATH = fileURLToPath(import.meta.url);
const HUD_BUILD_ROOT = path.dirname(path.dirname(HUD_ENTRY_PATH));
const initialBuildId = currentBuildId(HUD_BUILD_ROOT);
const initialBuildMtimeMs: number | null = (() => {
  try {
    return fs.statSync(HUD_ENTRY_PATH).mtimeMs;
  } catch {
    return null;
  }
})();
let hudBuildUpdated = false;
const BUILD_CHECK_INTERVAL_MS = 60_000;
let lastBuildCheckMs = Date.now();

function checkBuildFreshness(): void {
  if (!initialBuildId) return;
  const id = currentBuildId(HUD_BUILD_ROOT);
  // The installer briefly moves dist away during activation.
  if (id) hudBuildUpdated = id !== initialBuildId;
}

// Refresh intervals come from the cadence policy (utils/idle-policy.ts);
// this is only the fallback used when a render tick itself throws.
const RENDER_ERROR_RETRY_INTERVAL = 1500;
// Account-wide rate limits change only when some session on this machine
// completes a turn, so a slow poll is enough; deep idle stretches it further.
const ACCOUNT_LIMITS_DEEP_IDLE_INTERVAL_MS = 5 * 60_000;
const OVERVIEW_CACHE_TTL_MS = 5000;

// Current working directory for the HUD
const LAUNCH_CWD = process.env.CODEX_HUD_CWD || process.cwd();
let HUD_CWD = LAUNCH_CWD;
function realWorkingDirectory(cwd: string): string {
  try {
    return fs.realpathSync(cwd);
  } catch {
    return cwd;
  }
}
let HUD_CWD_REAL = realWorkingDirectory(HUD_CWD);

// Optional HUD session start time (for session isolation)
const HUD_SESSION_START = (() => {
  const raw = process.env.CODEX_HUD_SESSION_START;
  if (!raw) return null;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return null;
  return parsed > 1_000_000_000_000 ? new Date(parsed) : new Date(parsed * 1000);
})();

// Track if we're running
let isRunning = true;
let panelHost: PanelHost | undefined;
let panel: PanelView | undefined;
let transition: ReturnType<typeof waitForThread> | undefined;
let renderer: typeof import('./render/index.js') | undefined;
let inputReader: typeof import('./ui/input.js');
let details: typeof import('./panel/details.js');
let appearance: typeof import('./panel/appearance.js');
let health: typeof import('./panel/health.js');
let inspection: HudData['windowHealth'];
let recoverySteps = false;
let popupInput: ReturnType<typeof inputReader.connectHudInput> | undefined;

async function prepareView() {
  if (renderer) return;
  [renderer, inputReader, details, appearance, health] = await Promise.all([
    import('./render/index.js'), import('./ui/input.js'), import('./panel/details.js'), import('./panel/appearance.js'),
    import('./panel/health.js'),
  ]);
}
let isShuttingDown = false;
let collectorTimer: NodeJS.Timeout | undefined;
let lastOverviewRefreshMs = 0;
let overviewHiddenAt = 0;
let overviewWakeTimer: NodeJS.Timeout | null = null;
// Display mode (single vs overview)
let displayMode: HudDisplayMode =
  process.env.CODEX_HUD_MODE === 'overview' ? 'overview' : 'single';

const TOGGLE_KEYS = ['\u0014']; // Ctrl+T

const frames = new FrameScheduler(mainLoop, () => renderNow('collector'));

let uiPreferences = normalizePreferences({});
// Temporary focus never enters the tmux preference or a restored session.
let focusMode = false;
let preferenceSources: PreferenceSources;
let lastPreferences = uiPreferences;
let overlay: 'help' | 'inspection' | 'agents' | 'plan' | 'history' | undefined;
let historyList: { entries: HistoryEntry[]; selected: number; loading: boolean } | undefined;
let navigationGeneration = 0;
function cancelFocus(): void {
  navigationGeneration++;
  cancelNavigation();
}

function inspectPreferences(): HudData['configSources'] {
  // Never send a label, path, or list of thread IDs to the inspector.
  return (['mode', 'details', 'tools', 'layout', 'filter', 'group', 'label', 'pinned'] as const)
    .map(key => ({ key, source: preferenceSources[key],
      ...(key === 'label' || key === 'pinned' ? {} : { value: uiPreferences[key] }) }));
}
let overlayPage = 0;
let labelEditor: LineEditor | undefined;
const overviewView = new OverviewView(() => showUiNotice(text('Read status not saved · this session only', '未能保存已读状态，仅本次有效')));
const currentFilter = () => overviewView.peersOnly ? 'attention' : uiPreferences.filter;
let uiNotice: string | undefined;
let uiNoticeShort: string | undefined;
let uiNoticeUntil = 0;
let pendingAttention: { snapshot: SessionOverview; delta: 1 | -1; until: number } | undefined;
let preferenceSave = Promise.resolve();
function persistUi(confirmation?: string): void {
  uiPreferences = { ...uiPreferences, mode: overviewView.peersOnly ? 'single' : displayMode,
    details: hudDetailsExpanded() ? 'full' : 'compact', tools: toolDetailsMode() };
  for (const key of Object.keys(preferenceSources) as (keyof PreferenceSources)[]) {
    if (JSON.stringify(lastPreferences[key]) !== JSON.stringify(uiPreferences[key])) preferenceSources[key] = 'preferences';
  }
  lastPreferences = { ...uiPreferences };
  const snapshot = uiPreferences;
  preferenceSave = savePreferences(hudSession, snapshot).then(saved => {
    if (confirmation && snapshot === uiPreferences) {
      showUiNotice(saved ? confirmation : text('Label changed · this session only', '已修改标签，仅本次有效'));
    }
  }, () => {
    if (snapshot === uiPreferences) showUiNotice(text('Save failed · this session only', '保存失败，仅本次有效'));
  });
}
function showUiNotice(message: string, short?: string): void {
  uiNotice = message;
  uiNoticeShort = short;
  uiNoticeUntil = Date.now() + 4000;
  renderNow();
}

function toggleDisplayMode(): void {
  if (panel) return selectTab(displayMode === 'overview' ? 'current' : 'overview');
  cancelFocus();
  historyList = undefined;
  pendingAttention = undefined;
  frames.wake();
  displayMode = displayMode === 'single' ? 'overview' : 'single';
  overviewHiddenAt = displayMode === 'single' ? Date.now() : 0;
  if (displayMode === 'single') overviewView.closePeers();
  else focusMode = false;
  overlay = undefined;
  labelEditor = undefined;
  overviewView.editor = undefined;
  if (!focusMode) persistUi();
  if (overviewView.peersOnly) {
    showUiNotice(text('Esc return · n/N next/prev', 'Esc 返回 · n/N 下个/上个'));
  } else if (displayMode === 'single') {
    showUiNotice(text('View: single', '单会话视图'));
  } else {
    // Switching to overview is visually obvious; avoid a transient notice that
    // crowds one session row out of the table for 4 seconds.
    uiNoticeUntil = 0;
    renderNow();
  }
  if (displayMode === 'overview') {
    void overviewCache.refresh(true).then(frames.request).catch(() => {
      // Keep the previous overview snapshot.
    });
  } else {
    hudFileWatcher.setOverviewRolloutPaths([]);
  }
}

// Phase 2: Session and rollout tracking
let agentActivityCollector: AgentActivityCollector;
let cachedAgentActivity: HudData['agentActivity'];
let agentRefreshInFlight: Promise<void> | null = null;
const collectorHealth: CollectorHealthMap = {};

function recordCollectorAttempt(
  name: keyof CollectorHealthMap
): CollectorHealth {
  const health: CollectorHealth = {
    ...collectorHealth[name],
    status: collectorHealth[name]?.status ?? 'pending',
    lastAttemptAt: new Date(),
  };
  collectorHealth[name] = health;
  return health;
}

function recordCollectorSuccess(name: keyof CollectorHealthMap): void {
  const now = new Date();
  collectorHealth[name] = {
    status: 'fresh',
    lastAttemptAt: collectorHealth[name]?.lastAttemptAt ?? now,
    lastSuccessAt: now,
  };
}

function recordCollectorError(
  name: keyof CollectorHealthMap,
  error: unknown
): void {
  collectorHealth[name] = recordCollectorFailure(name, error, collectorHealth[name]);
}

let hudSession = process.env.CODEX_HUD_TMUX_SESSION || undefined;
const approvalDetector = new ApprovalDetector({
  mainPane: process.env.CODEX_HUD_MAIN_PANE || undefined,
});
const stallDetector = new StallDetector({
  mainPane: process.env.CODEX_HUD_MAIN_PANE || undefined,
});
const codexLiveness = new CodexLivenessProbe({
  mainPane: process.env.CODEX_HUD_MAIN_PANE || undefined,
});
const freshPromptDetector = new FreshPromptDetector({
  mainPane: process.env.CODEX_HUD_MAIN_PANE || undefined,
});
// Edge-triggered outbound notifications (CODEX_HUD_NOTIFY_CMD); inert unless
// the user configured a command.
const notifier = new HudNotifier();

let bindingGeneration = 0;
let finishRolloutPaint: (() => void) | undefined;
let lastBindingChange: { at: Date; reason: string } | undefined;
let notificationBaselineReady = false;
let initialDetectorsSettled = false;
let reloadPending = !!observer?.reload;
const sessionFinder = new SessionFinder(HUD_CWD_REAL, session => {
  if (!reloadPending) onSessionChange(session);
}, HUD_SESSION_START);

function onSessionChange(session: SessionFile | null) {
  if (isShuttingDown) return;
  bindingGeneration++;
  footerFeed?.reset();
  finishRolloutPaint = undefined;
  notificationBaselineReady = false;
  initialDetectorsSettled = false;
  const rolloutSession = availableRollout(session);
  const freshSession = sessionFinder.isAwaitingSessionId();
  lastBindingChange = { at: new Date(), reason: freshSession ? 'session-ready' :
    session ? sessionFinder.getDiagnostics().source : 'unbound' };
  approvalDetector.reset();
  stallDetector.reset();
  codexLiveness.reset();
  freshPromptDetector.reset();
  notifier.reset();
  // Publication reads this count synchronously. A switch from N agents
  // to zero might otherwise pin N until the next lifecycle event.
  cachedAgentActivity = undefined;
  // Let other HUDs' overviews see this binding. A session bound before its
  // first turn has no rollout yet, which is exactly the case file timestamps
  // cannot represent.
  void publishCurrentHudBinding().then(async () => {
    if (displayMode === 'overview') {
      await overviewCache.refresh(true);
      renderNow('binding');
    }
  }).catch(() => {
    // The overview degrades to the mtime scan; never fail a binding on this.
  });
  agentActivityCollector.setRootSession(rolloutSession);
  hudFileWatcher.setAgentRolloutPaths([]);
  delete collectorHealth.rollout;
  delete collectorHealth.agents;
  recordCollectorAttempt('session');
  recordCollectorSuccess('session');

  // Drop the old row synchronously, including any load begun before this
  // selection. A pending thread uses pane identity until its real ID arrives.
  overviewCollector?.noteBindingChanged();
  const previousId = sessionFinder.getPreviousSessionId();
  const overview = overviewCache.get();
  overviewCache.reset({ ...overview, sessions: [
    ...overview.sessions.filter(row => (!hudSession || row.tmuxSession !== hudSession) &&
      (row.id !== previousId || Boolean(row.tmuxSession))),
    ...(!rolloutSession && (session || freshSession) ? [{
      id: hudBindingRowId({ sessionId: session?.sessionId ?? null, tmuxSession: hudSession ?? '' }),
      cwd: HUD_CWD, projectName: path.basename(HUD_CWD), tmuxSession: hudSession,
      label: uiPreferences.label, neverStarted: true,
    }] : []),
  ] });

  // When session changes, update rollout path
  if (rolloutSession) {
    rolloutParser.setRolloutPath(rolloutSession.path, rolloutSession.sessionId);
    hudFileWatcher.setRolloutPath(rolloutSession.path);
    void refreshRolloutAndAgents();
    return;
  }

  rolloutParser.setRolloutPath(null);
  hudFileWatcher.setRolloutPath(null);
  renderNow('binding');
}

const footerFeed = observer ? new FooterFeed() : undefined;
const rolloutParser = new RolloutParser(10, !!footerFeed);
const hudFileWatcher = new HudFileWatcher();
const parseRolloutSafely = createParseQueue(async () => {
  const generation = bindingGeneration;
  let offset = rolloutParser.getDiagnostics().offset;
  while (!isShuttingDown && generation === bindingGeneration) {
    const batch = await rolloutParser.parse();
    if (!batch?.hasMore || generation !== bindingGeneration) break;
    const next = rolloutParser.getDiagnostics().offset;
    // A partial record needs another file write. A bounded batch with
    // committed progress can continue without waiting for the polling clock.
    if (next <= offset) break;
    offset = next;
    frames.request();
    await new Promise<void>(resolve => setImmediate(resolve));
  }
});

const panelProject = new PanelProject(HUD_CWD, HUD_CWD_REAL, sessionFinder);
const CODEX_DATA_NAMESPACE = getCodexDataNamespace();
const accountQuota = new AccountQuota(CODEX_DATA_NAMESPACE, () => sessionFinder.getCurrentSession()?.path);

function updateWorkingDirectory(cwd: string): void {
  if (!path.isAbsolute(cwd) || cwd === HUD_CWD) return;
  HUD_CWD = cwd;
  HUD_CWD_REAL = realWorkingDirectory(cwd);
  sessionFinder.setTargetCwd(HUD_CWD_REAL);
  void Promise.allSettled([
    panelProject.move(cwd, HUD_CWD_REAL),
    saveWorkingDirectory(hudSession, HUD_CWD_REAL), publishCurrentHudBinding(),
  ]).then(frames.request);
}

let overviewCollector: OverviewCollector | undefined;
function currentOverviewRowId(): string | undefined {
  const sessionId = sessionFinder.getCurrentSession()?.sessionId;
  if (sessionId) return sessionId;
  if (sessionFinder.isAwaitingSessionId() && hudSession) {
    return hudBindingRowId({ sessionId: null, tmuxSession: hudSession });
  }
  return undefined;
}

async function refreshOverviewData(): Promise<SessionOverview> {
  if (!overviewCollector) {
    const { OverviewCollector } = await import('./collectors/overview.js');
    overviewCollector ??= new OverviewCollector();
  }
  const snapshot = await overviewCollector.refresh([
    overviewView.selectedId,
    ...overviewView.peerIds,
    currentOverviewRowId(),
    ...uiPreferences.pinned,
    ...overviewCache.get().sessions.slice(0, 8).map(row => row.id),
  ].filter((id): id is string => Boolean(id)));
  if (displayMode === 'overview' && !isShuttingDown) {
    hudFileWatcher.setOverviewRolloutPaths(snapshot.sessions.flatMap(row => typeof row.rolloutPath === 'string' ? [row.rolloutPath] : []));
  }
  return snapshot;
}

const overviewCache = new AsyncSnapshotCache<SessionOverview>(
  { sessions: [], updatedAt: new Date(0) },
  refreshOverviewData,
  {
    ttlMs: OVERVIEW_CACHE_TTL_MS,
    // Deep idle refreshes every 30s; allow a slow tmux probe before warning.
    staleAfterMs: 45_000,
  }
);

// Coalesce peer appends without running the current pane's binding probes.
function scheduleOverviewRefresh(): void {
  if (displayMode !== 'overview' || isShuttingDown || overviewWakeTimer) return;
  overviewWakeTimer = setTimeout(async () => {
    overviewWakeTimer = null;
    if (displayMode !== 'overview' || isShuttingDown) return;
    lastOverviewRefreshMs = Date.now();
    try {
      await overviewCache.refresh(true);
      frames.request();
      if (overviewCollector?.hasPendingChanges()) scheduleOverviewRefresh();
    } catch { /* The regular refresh retries and retains the last snapshot. */ }
  }, Math.max(100, lastOverviewRefreshMs + 1000 - Date.now()));
}

let publicationRevision = 0;
let publishedGeneration = 0;
let publicationRetry: NodeJS.Timeout | undefined;

// A delayed attempt reads the latest state. A newer selection, label edit,
// exit or detector update supersedes both the timer and any in-flight result.
async function publishCurrentHudBinding(retryMs = 300): Promise<void> {
  if (isShuttingDown || !hudSession) return;
  const revision = ++publicationRevision;
  if (publicationRetry) clearTimeout(publicationRetry);
  publicationRetry = undefined;
  const session = sessionFinder.getCurrentSession();
  const rolloutSession = availableRollout(session);
  const published = await publishHudBinding(
    hudSession,
    session?.sessionId ?? null,
    rolloutSession?.path ?? null,
    HUD_CWD,
    approvalDetector.isApprovalNeeded(),
    stallDetector.isLikelyInterrupted(),
    codexLiveness.isCodexGone(),
    sessionFinder.isAwaitingSessionId() || freshPromptDetector.isPaneOnFreshSession(),
    uiPreferences.label,
    sessionFinder.getPreviousSessionId(),
    cachedAgentActivity?.rootTrackingError ? undefined : cachedAgentActivity?.activeAgentCount
  ).catch((error: unknown) => error instanceof Error ? error : new Error(String(error)));
  if (isShuttingDown || revision !== publicationRevision) return;
  if (published === true) {
    const switched = publishedGeneration !== bindingGeneration;
    publishedGeneration = bindingGeneration;
    const recovered = !!collectorHealth.publication;
    if (collectorHealth.publication) {
      delete collectorHealth.publication;
      overviewCollector?.noteBindingChanged();
      if (displayMode === 'overview') scheduleOverviewRefresh();
    }
    // Footer routing requires both the binding and its matching diagnostic.
    // Publish that pair without waiting for an idle render interval.
    if (recovered || (observer && switched)) frames.schedule(0);
    return;
  }
  recordCollectorAttempt('publication');
  recordCollectorError('publication', published || new Error('tmux binding update failed, retrying'));
  frames.schedule(0);
  publicationRetry = setTimeout(() => {
    void publishCurrentHudBinding(Math.min(8000, retryMs * 2));
  }, retryMs);
}

/**
 * Pane probing (approval waits and stream-error stalls) stays outside both
 * the render clock and rollout parser. Each detector performs no tmux capture
 * until the persisted structure has stalled; each owns its own low-frequency
 * gate after that point.
 */
async function refreshPaneDetectors(deepIdle: boolean = false): Promise<void> {
  const generation = bindingGeneration;
  const rolloutData = rolloutParser.getCached();
  const runtimePolicy = rolloutData?.session?.approvalPolicy;
  // Launch flags outrank the config file; the liveness capture is the only
  // witness for them while the session has no records.
  const codexCommand = codexLiveness.getCodexCommand();
  const cliApprovalPolicy = codexCommand
    ? extractCodexCliPolicy(codexCommand).approvalPolicy
    : undefined;
  const idleMultiplier = deepIdle ? 5 : 1;
  const [approvalChanged, stallChanged, livenessChanged, freshChanged] =
    await Promise.all([
      approvalDetector.refresh({
        turnActivity: rolloutData?.turnActivity,
        toolActivity: rolloutData?.toolActivity,
        lastEventAt: rolloutData?.lastEventTime,
        approvalPolicy: runtimePolicy ?? cliApprovalPolicy,
      }),
      stallDetector.refresh({
        turnActivity: rolloutData?.turnActivity,
        lastEventAt: rolloutData?.lastEventTime,
      }),
      codexLiveness.refresh({
        turnActivity: rolloutData?.turnActivity,
        lastEventAt: rolloutData?.lastEventTime,
      }, Date.now(), idleMultiplier),
      freshPromptDetector.refresh({
        turnActivity: rolloutData?.turnActivity,
        lastEventAt: rolloutData?.lastEventTime,
      }, Date.now(), idleMultiplier),
    ]);
  if (generation === bindingGeneration && !initialDetectorsSettled && rolloutData?.pendingBytes === 0) {
    initialDetectorsSettled = true;
    notificationBaselineReady = true;
  }
  const changed =
    approvalChanged || stallChanged || livenessChanged || freshChanged;
  if (!changed) {
    return;
  }

  // Publish first so this HUD and every other overview read the same state.
  // A failed publish only delays overview propagation; the owning single view
  // already renders from the local detector cache.
  await publishCurrentHudBinding();
  if (displayMode === 'overview') {
    try {
      await overviewCache.refresh(true);
    } catch {
      // Keep the previous overview snapshot.
    }
  }
  renderNow('detector');
}

/**
 * Parse rollout updates outside the render clock. Returns false when there is
 * no bound rollout or the parse failed. A parse that changed the result paints
 * at once: the state used to sit in the cache until the next render tick,
 * which is up to three seconds in deep idle.
 */
async function refreshRolloutOnly(watcherSample?: () => void): Promise<boolean> {
  const generation = bindingGeneration;
  const session = availableRollout(sessionFinder.getCurrentSession());
  if (!session) {
    cachedAgentActivity = undefined;
    return false;
  }

  recordCollectorAttempt('rollout');
  const before = rolloutParser.getCached();
  try {
    await parseRolloutSafely();
    if (generation !== bindingGeneration) return false;
    const parsedSession = rolloutParser.getCached()?.session;
    if (parsedSession?.id === session.sessionId && parsedSession.cwd) updateWorkingDirectory(parsedSession.cwd);
    recordCollectorSuccess('rollout');
    const cached = rolloutParser.getCached();
    if (cached?.pendingBytes === 0) {
      if (initialDetectorsSettled || !process.env.CODEX_HUD_MAIN_PANE) {
        notificationBaselineReady = true;
      } else {
        const needsInitialProbe =
          isApprovalProbeCandidate({
            turnActivity: cached.turnActivity,
            toolActivity: cached.toolActivity,
            lastEventAt: cached.lastEventTime,
            approvalPolicy: cached.session?.approvalPolicy,
          }) ||
          isStallProbeCandidate({
            turnActivity: cached.turnActivity,
            lastEventAt: cached.lastEventTime,
          });
        if (needsInitialProbe) {
          void refreshPaneDetectors().then(frames.request);
        } else {
          initialDetectorsSettled = true;
          notificationBaselineReady = true;
        }
      }
    }
  } catch (error) {
    if (generation !== bindingGeneration) return false;
    recordCollectorError('rollout', error);
    if (error instanceof RolloutIdentityError) {
      cachedAgentActivity = undefined;
      notificationBaselineReady = false;
      frames.request();
      void sessionFinder.check(true);
    }
    return false;
  }
  if (rolloutParser.getCached() !== before) {
    // Several file events can yield one frame. Measure from the first
    // event that actually advanced the bound parser, never from a poll.
    finishRolloutPaint ??= watcherSample;
    panelProject.toolCompleted(rolloutParser.getCached()?.toolActivity.recentCalls ?? []);
    frames.request();
  }
  return true;
}

/**
 * Parse watcher-driven rollout and agent updates outside the render clock.
 */
async function refreshRolloutAndAgents(watcherSample?: () => void): Promise<void> {
  if (await refreshRolloutOnly(watcherSample)) {
    await refreshAgents();
    frames.request();
  }
}

let agentRefreshPending = false;

function refreshAgents(): Promise<void> {
  if (agentRefreshInFlight) {
    agentRefreshPending = true;
    return agentRefreshInFlight;
  }

  const generation = bindingGeneration;
  const request = (async () => {
    if (!availableRollout(sessionFinder.getCurrentSession())) {
      cachedAgentActivity = undefined;
      return;
    }
    recordCollectorAttempt('agents');
    try {
      const activity = await agentActivityCollector.collect(Date.now());
      if (generation !== bindingGeneration) return;
      hudFileWatcher.setAgentRolloutPaths(agentActivityCollector.getTrackedRolloutPaths());
      const previousAgentCount = cachedAgentActivity?.activeAgentCount ?? 0;
      const previousTrackingError = cachedAgentActivity?.rootTrackingError ?? false;
      cachedAgentActivity = activity;
      recordCollectorSuccess('agents');
      if (activity.activeAgentCount !== previousAgentCount || activity.rootTrackingError !== previousTrackingError) {
        void publishCurrentHudBinding();
        // Expiry has no file event to wake the display.
        frames.request();
      }
    } catch (error) {
      if (generation !== bindingGeneration) return;
      recordCollectorError('agents', error);
      // Withdraw an unverified count from peer overviews immediately. Keep
      // watching the same files so a repair can restore the entire tree.
      const wasTracking = cachedAgentActivity && !cachedAgentActivity.rootTrackingError;
      cachedAgentActivity = { rootTrackingError: true, visibleAgentCount: 0, activeAgentCount: 0, rows: [], updatedAt: new Date() };
      if (wasTracking) void publishCurrentHudBinding();
      frames.request();
    }
  })().finally(() => {
    if (agentRefreshInFlight === request) {
      agentRefreshInFlight = null;
      if (agentRefreshPending && isRunning && generation === bindingGeneration) {
        agentRefreshPending = false;
        void refreshAgents().then(frames.request);
      } else {
        agentRefreshPending = false;
      }
    }
  });
  agentRefreshInFlight = request;
  return request;
}

/**
 * Assemble an in-memory snapshot. No filesystem or subprocess work belongs in
 * this function; collectors update their caches independently.
 */
function collectData(binding: ReturnType<typeof sessionFinder.getDiagnostics>, fresh: boolean): HudData {
  const slowData = panelProject.snapshot;
  const overviewHealth =
    displayMode === 'overview'
      ? { overview: overviewCache.getHealth() }
      : {};
  const baseData = {
    layoutPreset: uiPreferences.layout,
    sessionLabel: uiPreferences.label,
    labelDraft: labelEditor?.value,
    labelCursor: labelEditor?.cursor,
    editorLimited: (labelEditor ?? overviewView.editor)?.limited,
    focusMode,
    configSources: overlay === 'inspection' ? inspectPreferences() : undefined,
    sessionHistory: overlay === 'history' && historyList ? {
      selected: historyList.selected, loading: historyList.loading,
      entries: historyList.entries.map(({ tmuxSession, tmuxPane, at }) => ({ tmuxSession, tmuxPane, at })),
    } : undefined,
    helpVisible: overlay === 'help',
    helpPage: overlayPage,
    inspectionVisible: overlay === 'inspection',
    inspectionPage: overlayPage,
    agentPage: overlay === 'agents' ? overlayPage : undefined,
    planPage: overlay === 'plan' ? overlayPage : undefined,
    hudSession: hudSession,
    bindingInfo: binding,
    approvalWaitMs: approvalDetector.observedWaitMs(rolloutParser.getCached()?.turnActivity),
    uiNotice: Date.now() < uiNoticeUntil ? uiNotice : undefined,
    uiNoticeShort: Date.now() < uiNoticeUntil ? uiNoticeShort : undefined,
    overviewFilter: currentFilter(),
    overviewPeersOnly: overviewView.peersOnly,
    overviewGroup: uiPreferences.group,
    overviewSelectionId: overviewView.selectedId,
    overviewSearchSelectionId: overviewView.editor ? overviewView.searchPickedId : undefined,
    overviewSearch: overviewView.query,
    overviewSearchCursor: overviewView.editor?.cursor,
    overviewSearching: overviewView.editor !== undefined,
    config: slowData.config,
    git: panelProject.gitStatus,
    project: slowData.project,
    sessionStart: SESSION_START,
    ...(hudBuildUpdated ? { hudBuildUpdated: true } : {}),
    slowProbes: slowProbes(),
    collectorHealth: {
      ...collectorHealth,
      ...panelProject.health(),
      ...overviewHealth,
    },
  };

  const session = sessionFinder.getCurrentSession();
  const rolloutData = rolloutParser.getCached();

  // Build context usage from token usage if available
  // Matches codex "context window left" calculation based on last_token_usage.
  const contextUsage = buildContextUsage(
    rolloutData?.tokenUsage ?? undefined,
    rolloutData?.compactCount,
    rolloutData?.lastCompactTime
  );
  const { reading: quotaReading, projections: quotaProjections } = accountQuota.read(
    rolloutData?.rateLimits, rolloutData?.rateLimitsAt
  );
  const rateLimits = quotaReading?.limits;
  const boundSession = rolloutData?.session ?? session?.metadata ?? undefined;
  const freshness = { rateLimitsSource: quotaReading?.source ?? 'unavailable',
    rateLimitsObservedAt: latestWindowObservedAt(rateLimits, quotaReading?.observedAt, Date.now()) ?? quotaReading?.observedAt,
    pendingBytes: rolloutData?.pendingBytes };
  const codexExited = codexLiveness.isCodexGone() && isLivenessProbeCandidate({
    turnActivity: rolloutData?.turnActivity, lastEventAt: rolloutData?.lastEventTime,
  });
  const turnActivity = withDetectorPhases(
    rolloutData?.turnActivity,
    approvalDetector.isApprovalNeeded(),
    stallDetector.isLikelyInterrupted(),
    codexExited,
    rolloutData?.lastEventTime ?? undefined
  );

  const pendingQuestionCount = codexExited || fresh
    ? 0 : rolloutData?.pendingQuestionCount;
  if (displayMode === 'overview') {
    return {
      ...baseData,
      pendingQuestionCount,
      ...freshness,
      displayMode,
      overview: overviewView.snapshot(overviewCache.get(), uiPreferences.pinned, currentOverviewRowId(),
        session && rolloutData?.session?.id === session.sessionId && rolloutData.lastEventTime &&
        turnActivity && !rolloutData.hasMore && !rolloutData.pendingBytes && !fresh
          ? { rolloutPath: session.path, turnActivity, contextUsage, pendingQuestionCount, lastActivityAt: rolloutData.lastEventTime, activeAgentCount: cachedAgentActivity?.rootTrackingError ? undefined : cachedAgentActivity?.activeAgentCount }
          : undefined, uiPreferences.group, currentFilter()),
      // Lets the overview mark the row this HUD is bound to.
      overviewSelfSessionId: currentOverviewRowId(),
      // The overview states the account quota, which belongs to every row at
      // once, and lists the bound session before the scan finishes. Both read
      // the same already-collected values the single view uses; leaving them
      // off made both features render nothing in a real pane while unit
      // fixtures that supplied them by hand still passed.
      session: boundSession,
      turnActivity,
      contextUsage,
      rateLimits,
      quotaProjections,
      ...(codexExited ? { codexExited: true } : {}),
    };
  }

  // The pane's live invocation carries launch flags the config file cannot
  // see; while the bound session has no records they are the only truth.
  const codexCommand = codexLiveness.getCodexCommand();
  const cliPolicy = codexCommand
    ? extractCodexCliPolicy(codexCommand)
    : undefined;
  const paneCliPolicy =
    cliPolicy &&
    (cliPolicy.approvalPolicy ||
      cliPolicy.sandboxMode ||
      // Retain argv provenance for diagnostics; it does not certify config.
      cliPolicy.exhaustive)
      ? cliPolicy
      : undefined;

  return {
    ...baseData,
    pendingQuestionCount,
    ...freshness,
    session: boundSession,
    peerSummary: peerSummary(session?.sessionId),
    toolActivity: rolloutData?.toolActivity ?? undefined,
    agentActivity: cachedAgentActivity,
    planProgress: rolloutData?.planProgress ?? undefined,
    tokenUsage: rolloutData?.tokenUsage ?? undefined,
    rateLimits,
    quotaProjections,
    turnActivity,
    protocolHealth: rolloutData?.protocolHealth,
    ...(codexExited ? { codexExited: true } : {}),
    ...(fresh ? { paneFreshSession: true } : {}),
    ...(paneCliPolicy ? { paneCliPolicy } : {}),
    ...(session && !rolloutData ? { boundWithoutRollout: true } : {}),
    partialHistory: rolloutData?.partialHistory,
    runtimeStateComplete: rolloutData?.runtimeStateComplete,
    contextUsage,
    displayMode,
  };
}

function computeCadence(nowMs = Date.now()): CadencePlan {
  return liveCadence({
    nowMs, lastWakeMs: frames.lastWakeMs, modifiedAt: sessionFinder.getCurrentSession()?.modifiedAt,
    rollout: rolloutParser.getCached(), agents: cachedAgentActivity, gitIsRepo: panelProject.gitStatus.isGitRepo,
    peers: displayMode === 'overview' ? overviewCache.get().sessions : undefined,
    approval: approvalDetector.isApprovalNeeded(), interrupted: stallDetector.isLikelyInterrupted(), exited: codexLiveness.isCodexGone(),
  });
}

/** Snapshot only on publication. Most render ticks need no diagnostic
 * allocations, probe histograms or worker resource requests. */
function sampleRuntime(data: HudData, plan: CadencePlan) {
  const windows = liveWindows(data.rateLimits, Date.now()).map(w => ({
    minutes: w.window_minutes, observedAtMs: windowObservedAtMs(w, data.rateLimitsObservedAt),
  }));
  return {
    ...(observer ? { role: 'observer', mainPid: observer.mainPid,
      footerApi: 1, lastFooterRequest: footerFeed?.report(sessionFinder.getDiagnostics()),
      hideTitles: process.env.CODEX_HUD_HIDE_TITLES === '1' } : {}),
    build: { root: HUD_BUILD_ROOT, id: initialBuildId, mtimeMs: initialBuildMtimeMs, updated: hudBuildUpdated },
    probes: getProbeDiagnostics(), sqlite: getSqliteDiagnostics(), overview: overviewCollector?.getDiagnostics() ?? { parserCount: 0, parsedLastRefresh: 0, sessionCount: 0 },
    processHistory: getInProcessTuiDiagnostics(), ledgerTail: getLedgerTailDiagnostics(),
    rollout: rolloutParser.getDiagnostics(), cliVersion: data.session?.cliVersion,
    collectors: data.collectorHealth, protocol: data.protocolHealth,
    quota: { source: data.rateLimitsSource, observedAt: data.rateLimitsObservedAt,
      windows: windows.length ? windows : undefined },
    cadence: plan, preferences: uiPreferences, terminalStyle, mainPane: process.env.CODEX_HUD_MAIN_PANE,
    resources: {
      rssBytes: process.memoryUsage.rss(),
      refresh: { ...frames.metrics.snapshot(), ...getRenderStats(), ...syncInputStats() },
      cpu: sampleCpu(), recentSqlite: recentSqliteActivity(),
      sqliteWorker: getSqliteWorkerResources(true),
      subscriptions: hudFileWatcher.getDiagnostics(),
    },
  };
}

/** Main render loop. */
async function mainLoop(): Promise<void> {
  if (!isRunning) {
    return;
  }

  if (observer) {
    try {
      if (observer.supervisor !== process.ppid) return void shutdown();
      process.kill(observer.mainPid, 0);
    } catch { return void shutdown(); }
  }
  try {
    const { data, binding, current } = paintFrame('cadence');
    const plan = computeCadence();
    if (overviewHiddenAt && Date.now() - overviewHiddenAt >= 30_000 && overviewCollector?.releaseIdleParsers()) {
      overviewHiddenAt = 0;
    } else if (plan.deepIdle) {
      overviewCollector?.releaseIdleParsers(true);
    }
    setSqliteDeepIdle(plan.deepIdle);
    hudFileWatcher.setRolloutPollMs(plan.rolloutPollMs);
    publishDiagnostics(hudSession, {
      namespace: CODEX_DATA_NAMESPACE, startedAt: SESSION_START,
      panelOpen: observer ? !!panel : undefined, settingsId: observer?.settingsId,
      binding: { ...binding, lastChange: lastBindingChange, publicationPending: collectorHealth.publication?.status === 'error' },
      attention: current ? attentionFor(data) : undefined,
      sample: () => sampleRuntime(data, plan),
    }, displayMode === 'single', frames.request, plan.deepIdle);
    sessionFinder.setIdleFor(plan.idleReason === 'working' ? 0 : plan.idleForMs);
    frames.schedule(plan.renderMs);
  } catch (error) {
    renderError(error);
  }
}

/**
 * Handle graceful shutdown
 */
async function shutdown(reload = false): Promise<void> {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;
  cancelFocus();
  isRunning = false;
  panelHost?.close();
  stopNotifications();

  frames.close();
  if (collectorTimer) clearInterval(collectorTimer);
  if (publicationRetry) clearTimeout(publicationRetry);
  if (overviewWakeTimer) clearTimeout(overviewWakeTimer);
  sessionFinder.stop();
  await Promise.allSettled([hudFileWatcher.stop(), overviewView.flush(), preferenceSave]);
  if (!reloadPending) await publishHudBinding(hudSession, null, null, HUD_CWD);
  if (!observer) renderer?.cleanupRenderer();
  process.exit(reload ? 76 : 0);
}

function startCollectorTimer(): void {
  let lastAgents = 0;
  let lastSweep = 0;
  let lastDetectors = 0;
  let lastQuota = Date.now();

  // One policy evaluation per tick, even for a busy overview. Collectors
  // remain independent so a slow subprocess never blocks another refresh.
  collectorTimer = setInterval(() => {
    frames.metrics.tick();
    const now = Date.now();
    const plan = computeCadence(now);

    panelProject.tick(now, plan);
    if (collectorDue(now, lastBuildCheckMs, BUILD_CHECK_INTERVAL_MS)) {
      lastBuildCheckMs = now;
      checkBuildFreshness();
    }
    if (collectorDue(now, lastQuota, plan.deepIdle ? ACCOUNT_LIMITS_DEEP_IDLE_INTERVAL_MS : ACCOUNT_LIMITS_INTERVAL_MS)) {
      lastQuota = now;
      void accountQuota.refresh().catch(() => { /* Fall back to the bound session's snapshot. */ });
    }
    if (displayMode === 'overview' && collectorDue(now, lastOverviewRefreshMs, plan.overviewMs)) {
      lastOverviewRefreshMs = now;
      // A second success-based TTL can reject this tick and double the interval.
      void overviewCache.refresh(true).then(frames.request).catch(() => { /* Keep the previous overview. */ });
    }
    if (collectorDue(now, lastAgents, plan.agentsMs)) {
      lastAgents = now;
      void refreshAgents();
    }
    if (collectorDue(now, lastSweep, plan.rolloutFallbackMs)) {
      lastSweep = now;
      // Recover from watcher events lost to moves or network mounts.
      void refreshRolloutOnly();
    }
    if (collectorDue(now, lastDetectors, plan.deepIdle ? 15_000 : 1_000)) {
      lastDetectors = now;
      void refreshPaneDetectors(plan.deepIdle);
    }
  }, COLLECTOR_TICK_MS);
}

function historyFailed() {
  return collectorHealth.rollout?.status === 'error' || !!cachedAgentActivity?.rootTrackingError;
}

function paintFrame(reason: RefreshReason) {
  frames.begin(reason);
  const binding = sessionFinder.getDiagnostics();
  const fresh = binding.awaitingSessionId || freshPromptDetector.isPaneOnFreshSession();
  const phase = sessionPhase(binding, rolloutParser.getCached(), historyFailed(), fresh || !!panel?.waitingSince);
  // Standalone renderers also support local, inferred sessions.
  const current = observer ? phase === 'ready' || phase === 'awaiting' :
    !!binding.sessionId && !binding.error && !fresh;
  const data = collectData(binding, fresh);
  const request = footerFeed?.report(binding);
  if (data.inspectionVisible && data.displayMode === 'single') {
    const log = rolloutParser.getDiagnostics();
    data.inspectionRuntime = { cadence: computeCadence(), rssBytes: process.memoryUsage.rss(),
      ...(data.session && rolloutParser.getCached()?.session?.id === data.session.id && log.path === data.session.rolloutPath
        ? { historyBytes: log.offset + log.pendingBytes, backlogMs: log.backlogMs } : {}) };
  }
  // A refresh may have retired a target or advanced the attention queue.
  // Paint the new identity in the very frame that observed the change.
  if (data.overview) {
    data.overviewSelectionId = overviewView.selectedId;
    data.overviewSearchSelectionId = overviewView.searchPickedId;
    if (data.inspectionVisible) data.overviewInspection = overviewView.inspected(overviewCache.get(), currentFilter());
  }
  if (data.inspectionVisible && observer && panel && panelHost && (data.displayMode === 'single' ||
      (data.overviewSelfSessionId && data.overviewInspection?.row?.id === data.overviewSelfSessionId))) {
    if (!inspection || inspection.thread !== binding.sessionId || inspection.generation !== observer.settingsId ||
        Date.now() - inspection.checkedAt >= 30_000) {
      inspection = health.checkWindow(observer, panelHost.channel, binding, initialBuildId, request,
        recoverySteps, frames.request);
    }
    health.refreshRequest(inspection, request);
    data.windowHealth = inspection;
  } else {
    recoverySteps = false;
    inspection = undefined;
  }
  // A row can acquire a title one pass before its status. Retry n/N once
  // after the view has ordered the new rows, before painting the selection.
  if (pendingAttention && data.overview && overviewCache.get() !== pendingAttention.snapshot) {
    const { delta, until } = pendingAttention;
    pendingAttention = undefined;
    if (Date.now() < until) {
      uiNoticeShort = data.uiNoticeShort = undefined;
      if (overviewView.moveAttention(currentFilter(), currentOverviewRowId(), delta)) {
        data.overviewSelectionId = overviewView.selectedId;
        uiNoticeUntil = 0;
        data.uiNotice = undefined;
      } else {
        uiNotice = data.uiNotice = data.overview.sessions.some(row => row.refreshing)
          ? text('Still updating · n/N to retry', '更新中 · n/N 重试') : text('No pending items in this view', '当前视图没有待处理项');
      }
    }
  }
  if (panel) {
    panel.details = current && panel.tab === 'current' && !overlay && !panel.preview && !data.codexExited
      ? details.nativeDetails(binding.sessionId, binding.tuiPid, binding.tuiStartedAt, panel.terminal.columns) : undefined;
    renderer?.renderToStdout(panelQuota(data, request), panel);
  }
  else if (!observer) renderer?.renderToStdout(data);
  finishRolloutPaint?.();
  finishRolloutPaint = undefined;
  delete collectorHealth.renderer;
  if (notificationBaselineReady && (current || !observer)) notifier.observeFrame(data, {
    sessionId: binding.sessionId ?? undefined, approvalId: approvalDetector.getApprovalId(),
    namespace: CODEX_DATA_NAMESPACE, quotaReady: accountQuota.hasAttempted(), tmuxSession: hudSession, cwd: HUD_CWD,
  });
  return { data, binding, current };
}

function renderNow(reason: RefreshReason = 'interaction'): void {
  if (isShuttingDown) return;
  try {
    paintFrame(reason);
  } catch (error) {
    renderError(error);
  }
}

// Replace an otherwise healthy-looking stale frame without printing into the pane.
function renderError(error: unknown) {
  recordCollectorError('renderer', error);
  if (!observer || panel) renderer?.renderFallbackFrame(collectorHealth.renderer?.errorSummary ?? 'unknown error', panel?.terminal);
  frames.schedule(RENDER_ERROR_RETRY_INTERVAL);
}

function editLine(action: Exclude<LineEditorAction, 'switch'>): void {
  if (action === 'shutdown') { closeView(); return; }
  if (action && overviewView.editor) {
    if (!overviewView.finishSearch(action === 'save', currentFilter(), currentOverviewRowId())) {
      showUiNotice(text('Target changed · j/k to select', '目标已变化 · j/k 重新选择'));
      return;
    }
  } else if (action && labelEditor) {
    if (action === 'save') {
      uiPreferences = normalizePreferences({ ...uiPreferences, label: labelEditor.value });
      persistUi(text('Label saved', '标签已保存'));
      void publishCurrentHudBinding();
    }
    labelEditor = undefined;
    if (action === 'save') { uiNoticeUntil = 0; renderNow(); }
    else showUiNotice(text('Rename cancelled', '已取消改名'));
    return;
  }
  renderNow();
}

function overviewKey(input: string, direction: number): boolean {
  const filter = filterKeys[input.toLowerCase()];
  if (filter) {
    if (overviewView.peersOnly) {
      if (filter === 'attention') {
        toggleDisplayMode();
        return true;
      }
      overviewView.closePeers();
      if (panel) panel.tab = 'overview';
      uiPreferences.filter = filter;
    } else {
      uiPreferences.filter = uiPreferences.filter === filter ? 'all' : filter;
    }
    overviewView.selectedId = undefined;
    persistUi();
  } else if (input.toLowerCase() === 'g') {
    overviewView.selectedId ??= renderer?.displayedOverviewRow()?.id;
    uiPreferences.group = uiPreferences.group === 'project' ? 'status' : 'project';
    persistUi();
    showUiNotice(text(`Group: ${uiPreferences.group}`, `分组 · ${uiPreferences.group === 'project' ? '项目' : '状态'}`));
    return true;
  } else if (input === '/') {
    overviewView.editor = new LineEditor(overviewView.search, delta =>
      overviewView.move(currentFilter(), currentOverviewRowId(), delta));
  } else if (direction) {
    overviewView.move(currentFilter(), currentOverviewRowId(), direction);
  } else if (input === 'n' || input === 'N') {
    const delta = input === 'n' ? 1 : -1;
    if (!overviewView.moveAttention(currentFilter(), currentOverviewRowId(), delta)) {
      const snapshot = overviewCache.get();
      if (snapshot.sessions.some(row => row.refreshing)) {
        showUiNotice(text('Checking for pending items…', '正在检查待处理项…'));
        pendingAttention = { snapshot, delta, until: uiNoticeUntil };
        scheduleOverviewRefresh();
      } else showUiNotice(text('No pending items in this view', '当前视图没有待处理项'));
      return true;
    }
  } else if (['\r', '\n', 'p', 'm'].includes(input.toLowerCase())) {
    const visible = renderer?.displayedOverviewRow();
    // The first frame can already show [me] from the confirmed binding
    // while the peer scan is still pending. Enter, like a click on that
    // exact visible row, is a local tab change and needs no peer lookup.
    if ((input === '\r' || input === '\n') && visible && visible.id === currentOverviewRowId()) {
      toggleDisplayMode();
      return true;
    }
    const selected = overviewView.selection(currentFilter(), currentOverviewRowId());
    const unavailable = () => {
      showUiNotice(text('Session unavailable · refreshing overview', '会话不可用，正在刷新总览'));
      void overviewCache.refresh(true).then(frames.request).catch(() => undefined);
    };
    if (!selected && overviewView.selectedId !== undefined) {
      unavailable();
    } else if (!selected || !visible || visible.id !== selected.id || visible.tmuxSession !== selected.tmuxSession ||
        visible.tmuxPane !== selected.tmuxPane) {
      showUiNotice(text('Select a visible session with j/k', '按 j/k 选择可见会话'));
    } else if (input.toLowerCase() === 'm') {
      if (overviewView.toggleUnread(selected, currentFilter())) {
        showUiNotice(selected.unread ? text('Marked read', '已标为已读') : text('Marked unread', '已标为未读'));
      } else {
        showUiNotice(text('Send a message before marking', '发送消息后可标记'));
      }
    } else if (input.toLowerCase() === 'p') {
      const { pinned } = uiPreferences;
      const ids = pinned.includes(selected.id) ? pinned.filter(id => id !== selected.id) : [selected.id, ...pinned];
      uiPreferences = normalizePreferences({ ...uiPreferences, pinned: ids });
      if (ids.includes(selected.id) && !uiPreferences.pinned.includes(selected.id)) {
        showUiNotice(text('Send a message before pinning', '发送消息后可置顶'));
      } else {
        overviewView.selectedId = selected.id;
        persistUi();
        showUiNotice(selected.pinned ? text('Unpinned', '已取消置顶') : text('Pinned', '已置顶'));
      }
    } else if (!isLiveOverviewTarget(selected)) {
      const inactive = selected.tmuxSession
        ? text('Codex exited · no live HUD', 'Codex 已退出，无在线 HUD')
        : text('Log only · no live HUD', '仅有日志，无在线 HUD');
      showUiNotice(inactive, text('no live HUD', '无在线 HUD'));
    } else {
      const generation = navigationGeneration;
      void focusSession(selected.tmuxSession, selected.id, currentOverviewRowId(), selected.tmuxPane, { client: panel?.terminal.client }).then(ok => {
        if (generation !== navigationGeneration) return;
        if (!ok) return unavailable();
        overviewView.acknowledge(selected.id, selected.turnActivity?.turnId, false);
        if (panel) panelHost?.dismiss();
        else frames.request();
      });
    }
    return true;
  } else return false;
  uiNoticeUntil = 0;
  renderNow();
  return true;
}

function cycleToolText(): void {
  frames.wake();
  cycleToolDetailsMode();
  persistUi();
  const mode = settingWord(toolDetailsMode());
  showUiNotice(text(`Tool text: ${mode} · t cycle`, `工具信息 · ${mode} · t 切换`), `t ${mode}`);
}

function openHistory(): void {
  overlay = 'history';
  uiNoticeUntil = 0;
  const list: NonNullable<typeof historyList> = { entries: [], selected: 0, loading: true };
  historyList = list;
  const id = currentOverviewRowId();
  renderNow();
  void recentSessions(id, panel?.terminal.client).then(entries => {
    if (overlay !== 'history' || historyList !== list || isShuttingDown) return;
    list.loading = false;
    if (id === currentOverviewRowId()) list.entries = entries;
    renderNow();
  });
}

function returnToSession(entry?: HistoryEntry): void {
  const generation = navigationGeneration;
  if (!panel && overlay === 'history') {
    overlay = undefined;
    historyList = undefined;
    renderNow();
  }
  void focusPreviousSession(currentOverviewRowId(), entry, panel?.terminal.client).then(ok => {
    if (generation !== navigationGeneration) return;
    if (ok && panel) panelHost?.dismiss();
    if (!ok) showUiNotice(text('Previous session unavailable', '上一个会话不可用'));
  });
}

function closeView() {
  if (observer) panelHost?.dismiss();
  else void shutdown();
}

function clearPanel() {
  transition?.close();
  transition = undefined;
  cancelFocus();
  if (!isShuttingDown) frames.wake();
  panelProject.close();
  popupInput?.close();
  popupInput = undefined;
  panel = undefined;
  inspection = undefined;
  recoverySteps = false;
  overlay = undefined;
  historyList = undefined;
  labelEditor = undefined;
  focusMode = false;
  pendingAttention = undefined;
  overviewView.closePeers();
  overviewView.clearSearch();
  overviewView.selectedId = undefined;
  uiNoticeUntil = 0;
  displayMode = 'single';
  overviewHiddenAt = Date.now();
  hudFileWatcher.setOverviewRolloutPaths([]);
  renderer?.invalidateRenderedFrame();
}

function selectTab(tab: PanelTab) {
  if (!panel) return;
  cancelFocus();
  overlay = undefined;
  overlayPage = panel.page = 0;
  historyList = undefined;
  labelEditor = undefined;
  focusMode = false;
  uiNoticeUntil = 0;
  pendingAttention = undefined;
  overviewView.closePeers();
  overviewView.editor = undefined;
  panel.tab = tab;
  panel.preview = undefined;
  displayMode = tab === 'overview' || tab === 'attention' ? 'overview' : 'single';
  frames.wake();
  if (displayMode === 'overview') {
    overviewHiddenAt = 0;
    if (tab === 'attention') overviewView.openPeers(peerAttention(currentOverviewRowId()).keys());
    void overviewCache.refresh(true).then(frames.request).catch(() =>
      showUiNotice(text('Overview refresh failed', '总览刷新失败')));
  } else {
    overviewHiddenAt = Date.now();
    hudFileWatcher.setOverviewRolloutPaths([]);
  }
  if (tab === 'history') return openHistory();
  if (tab === 'agents') overlay = 'agents';
  renderNow();
}

function dismissOverlay() {
  // Re-enter only tabs that are themselves overlays. Reopening the ordinary
  // overview would reset the search and start a new attention queue.
  if (panel && (panel.tab === 'history' || panel.tab === 'agents')) return selectTab(panel.tab);
  overlay = undefined;
  overlayPage = 0;
  historyList = undefined;
  uiNoticeUntil = 0;
  renderNow();
}

function inputHandlers(): InputHandlers {
  const handleKey = (input: string): void => {
    pendingAttention = undefined;
    // Raw mode suppresses the terminal's SIGINT; handle Ctrl+C explicitly so
    // the pane stays killable and the cursor is restored on the way out.
    if (observer && !panel) return;
    if (input.includes('\u0003')) {
      closeView();
      return;
    }
    if (panel?.waitingSince) {
      if (input === '\x1b' || input.toLowerCase() === 'q') closeView();
      else if (input.toLowerCase() === 'r') void transition?.check();
      return;
    }
    if (input === '\u001b[I') {
      renderNow();
      return;
    }
    if (input === '\u001b[O') return;
    cancelFocus();
    if (panel) {
      if (input === '\t' || input === '\x1b[Z') {
        const step = input === '\t' ? 1 : -1;
        return selectTab(panelTabs[(panelTabs.indexOf(panel.tab) + step + panelTabs.length) % panelTabs.length]);
      }
      const back = input === '\x1b' || input.toLowerCase() === 'q';
      if (input.toLowerCase() === 'v' && observer && panelHost) {
        if (input === 'V' && !panel.preview && !overlay && displayMode === 'overview') {
          const row = overviewView.selection(currentFilter(), currentOverviewRowId());
          const visible = renderer?.displayedOverviewRow();
          if (row && visible && visible.id === row.id && visible.tmuxPane === row.tmuxPane &&
              visible.tmuxSession === row.tmuxSession && isLiveOverviewTarget(row)) {
            panel.preview = appearance.openPreview(observer, panelHost.channel, row);
          }
          if (!panel.preview) return showUiNotice(text('Select another live HUD with j/k', '请用 j/k 选择其他在线 HUD'));
        } else panel.preview = panel.preview ? undefined : appearance.openPreview(observer, panelHost.channel);
        uiNoticeUntil = 0;
        return renderNow();
      }
      if (panel.preview) {
        if (back || input === '?') {
          panel.preview = undefined;
          if (back || overlay === 'help') return renderNow();
        } else if ((input === '\r' || input === '\n') && observer && panelHost) {
          if (appearance.savePreview(panel.preview, observer, panelHost.channel)) {
            panel.preview = undefined;
            showUiNotice(text('Appearance saved for this window', '外观已应用到当前窗口'));
            frames.schedule(0);
          }
          return renderNow();
        } else {
          if (panel.preview.input(input)) renderNow();
          return;
        }
      }
      if (back) {
        if (overlay === 'help' || overlay === 'inspection' || overlay === 'plan') return dismissOverlay();
        if (input === '\x1b' && displayMode === 'overview' && overviewView.search) {
          overviewView.clearSearch();
          renderNow();
          return;
        }
        return closeView();
      }
      if (input === 'o') return selectTab('overview');
      if (input === 's') return selectTab('current');
      if (input === 'B') return selectTab(panel.tab === 'history' ? 'overview' : 'history');
      if (input.toLowerCase() === 'a') return selectTab(panel.tab === 'agents' ? 'current' : 'agents');
      if (input.toLowerCase() === 'f') return selectTab(panel.tab === 'attention' ? 'overview' : 'attention');
      if (TOGGLE_KEYS.includes(input)) return toggleDisplayMode();
    }
    if (input === 'B' && (!overlay || overlay === 'history')) {
      if (!overlay) openHistory();
      else { overlay = undefined; historyList = undefined; renderNow(); }
      return;
    }
    if (overlay === 'history' && historyList && (input === '\r' || input === '\n')) {
      const entry = historyList.entries[historyList.selected];
      if (entry) returnToSession(entry);
      return;
    }
    if (panel && overlay === 'inspection' && (input === 'r' || input === 'R')) {
      overlayPage = 0;
      if (inspection) {
        recoverySteps = input === 'R' && !recoverySteps;
        if (inspection.result || inspection.failed) inspection = undefined;
        else inspection.recovery = recoverySteps;
      } else if (displayMode === 'overview') {
        void overviewCache.refresh(true).then(frames.request).catch(() =>
          showUiNotice(text('Overview refresh failed', '总览刷新失败')));
      }
      return renderNow();
    }
    if (input === 'r' || input === 'R') {
      if (!panel) {
        overlay = undefined;
        historyList = undefined;
      }
      uiNoticeUntil = 0;
      labelEditor = new LineEditor(uiPreferences.label);
      renderNow();
      return;
    }
    const page = input === '?' ? 'help'
      : input.toLowerCase() === 'i' ? 'inspection'
      : input.toLowerCase() === 'a' && displayMode === 'single' ? 'agents'
      : input === 'P' && displayMode === 'single' ? 'plan'
      : undefined;
    if (page) {
      historyList = undefined;
      if (overlay === page) return dismissOverlay();
      overlay = page;
      if (overlay === 'inspection' && displayMode === 'overview') {
        overviewView.inspect(renderer?.displayedOverviewRow() ?? null);
        const selected = overviewView.selection(currentFilter(), currentOverviewRowId());
        if (selected && renderer?.displayedOverviewRow()?.id === selected.id) overviewView.acknowledge(selected.id);
      }
      overlayPage = 0;
      uiNoticeUntil = 0;
      renderNow();
      return;
    }
    if (overlay && (input === 'q' || input === 'Q')) return dismissOverlay();
    if (input === '\u001b') {
      uiNoticeUntil = 0;
      if (overlay) {
        dismissOverlay();
      } else if (displayMode === 'overview' && overviewView.search) {
        overviewView.clearSearch();
        renderNow();
      } else if (overviewView.peersOnly) {
        toggleDisplayMode();
      } else if (displayMode === 'overview' && uiPreferences.filter !== 'all') {
        overviewKey('0', 0);
      } else {
        const generation = navigationGeneration;
        void focusSession(hudSession).then(ok => {
          if (!ok && generation === navigationGeneration) showUiNotice(text('Main pane unavailable', '主窗格不可用'));
        });
      }
      return;
    }
    const navigation = ['j', 'k', '\u001b[A', '\u001b[B'].includes(input);
    const pageNav = [' ', '\u001b[C', '\u001b[D', '\u001b[5~', '\u001b[6~'].includes(input);
    const direction = ['j', '\u001b[B', ' ', '\u001b[C', '\u001b[6~'].includes(input) ? 1 : -1;
    if (TOGGLE_KEYS.includes(input)) {
      toggleDisplayMode();
      return;
    }
    if (overlay) {
      if (navigation || pageNav) {
        if (overlay === 'history' && historyList) {
          const size = historyList.entries.length;
          if (size) historyList.selected = (historyList.selected + direction + size) % size;
        } else overlayPage += direction;
        renderNow();
      }
      return;
    }
    if (input === 'b') {
      returnToSession();
      return;
    }
    if (input === 'z' || input === 'Z') {
      const enable = displayMode === 'overview' || !focusMode;
      if (displayMode === 'overview') toggleDisplayMode();
      focusMode = enable;
      showUiNotice(focusMode ? text('Focus on · z restore', '专注模式 · z 恢复') : text('Focus off', '已退出专注模式'),
        focusMode ? text('z focus', 'z 专注') : text('z off', 'z 关闭'));
      return;
    }
    if (panel?.tab === 'current' && (navigation || pageNav)) {
      panel.page += direction;
      renderNow();
      return;
    }
    if (input === 'c' || input === 'C') {
      uiPreferences.layout = uiPreferences.layout === 'standard' ? 'coexist' : 'standard';
      persistUi();
      const layout = text(uiPreferences.layout, uiPreferences.layout === 'standard' ? '标准' : '共存');
      showUiNotice(text(`Layout: ${layout}`, `布局 · ${layout}`), `c ${layout}`);
      return;
    }
    if (displayMode === 'single' && input.toLowerCase() === 'f') {
      overviewView.openPeers(peerAttention(currentOverviewRowId()).keys());
      toggleDisplayMode();
      return;
    }
    if (displayMode === 'overview' && overviewKey(input, navigation ? direction : 0)) return;
    if (input === 't' || input === 'T') {
      cycleToolText();
    } else if (input === 'd' || input === 'D') {
      toggleHudDetails();
      persistUi();
      const level = hudDetailsExpanded() ? text('full', '完整') : text('compact', '紧凑');
      showUiNotice(text(`History/info: ${level}`, `详情 · ${level}`), `d ${level}`);
    }
  };
  let lastRowClick: { id: string; tmuxSession?: string; tmuxPane?: string; at: number } | undefined;
  return {
    wake: frames.wake,
    editor: () => labelEditor ?? overviewView.editor,
    edited: editLine,
    key: key => {
      lastRowClick = undefined;
      const tab = panel?.tab, mode = displayMode, cover = overlay, preview = panel?.preview;
      handleKey(key);
      return tab !== panel?.tab || mode !== displayMode || cover !== overlay || preview !== panel?.preview;
    },
    mouse: ({ click, wheel }) => {
      if ((observer && !panel) || panel?.waitingSince) return;
      cancelFocus();
      const previousClick = lastRowClick;
      lastRowClick = undefined;
      pendingAttention = undefined;
      if (click === 'view') toggleDisplayMode();
      else if (click === 'help') handleKey('?');
      else if (click === 'close') closeView();
      else if (click === 'attention' && !panel) handleKey('f');
      else if (typeof click === 'string') selectTab(click);
      else if (click && 'historyIndex' in click) {
        const entry = historyList?.entries[click.historyIndex];
        if (overlay !== 'history' || !historyList || !entry) return;
        const now = Date.now();
        const id = 'history:' + click.historyIndex;
        if (previousClick?.id === id && now >= previousClick.at && now - previousClick.at <= 500) {
          returnToSession(entry);
          return;
        }
        lastRowClick = { id, at: now };
        historyList.selected = click.historyIndex;
        renderNow();
      }
      else if (click && !overlay && displayMode === 'overview') {
        if (click.id === currentOverviewRowId()) {
          overviewView.selectedId = click.id;
          toggleDisplayMode();
          return;
        }
        const row = overviewCache.get().sessions.find(item => item.id === click.id);
        if (!row || row.tmuxSession !== click.tmuxSession || row.tmuxPane !== click.tmuxPane) return;
        const now = Date.now();
        const isDoubleClick = previousClick?.id === row.id && previousClick.tmuxSession === row.tmuxSession &&
          previousClick.tmuxPane === row.tmuxPane && now >= previousClick.at && now - previousClick.at <= 500;
        lastRowClick = { id: row.id, tmuxSession: row.tmuxSession, tmuxPane: row.tmuxPane, at: now };
        const alreadySelected = overviewView.selectedId === row.id;
        overviewView.selectedId = row.id;
        overviewView.acknowledge(row.id);
        uiNoticeUntil = 0;
        if (alreadySelected && isDoubleClick) {
          handleKey('\r');
          return;
        }
        renderNow();
      } else if (wheel && (panel || overlay || displayMode === 'overview')) handleKey(wheel > 0 ? 'j' : 'k');
    },
  };
}

function resizeView() {
  frames.wake();
  if (panel?.preview && observer && panelHost) appearance.resizePreview(panel.preview, observer, panelHost.channel);
  renderer?.invalidateRenderedFrame();
  renderNow('resize');
}

async function setupTerminal() {
  if (!observer) {
    process.stdin.on('close', () => void shutdown());
    process.stdin.resume();
    await prepareView();
    inputReader.setupHudInput(inputHandlers());
    process.stdout.on('resize', resizeView);
    process.on('SIGUSR1', toggleDisplayMode);
    process.on('SIGUSR2', cycleToolText);
    return;
  }
  panelHost = new PanelHost(observer.main, {
    privacy: () => ({ hideTitles: process.env.CODEX_HUD_HIDE_TITLES === '1', hideTools: toolDetailsMode() === 'off' }),
    async prepare() {
      const [waiting] = await Promise.all([panelTransition(observer!, panelHost!.channel), prepareView()]);
      return waiting;
    },
    footer: request => !reloadPending && !isShuttingDown && !freshPromptDetector.isPaneOnFreshSession()
      ? footerFeed?.read(request, sessionFinder.getDiagnostics(), rolloutParser.getCached(), cachedAgentActivity, historyFailed()) : undefined,
    open(view, terminal, waiting) {
      renderer?.invalidateRenderedFrame();
      panel = { terminal, tab: view, page: 0 };
      void panelProject.open().then(frames.request);
      renderer?.enableMouseReporting(terminal);
      popupInput = inputReader.connectHudInput(inputHandlers());
      if (waiting) {
        const previous = sessionFinder.getDiagnostics().sessionId;
        const since = panel.waitingSince = Date.now();
        transition = waitForThread(observer!, panelHost!.channel, () => {
          const binding = sessionFinder.getDiagnostics();
          if (!verifiedThread(binding)) return false;
          return (binding.sessionId && binding.sessionId !== previous) ||
            (footerFeed?.report(binding)?.at ?? 0) >= since;
        }, () => {
          if (!panel) return;
          panel.waitingSince = undefined;
          transition = undefined;
          selectTab(view);
        });
        return renderNow();
      }
      selectTab(view);
    },
    input: chunk => popupInput?.write(chunk),
    resize: resizeView,
    close: clearPanel,
    stop: reload => void shutdown(reload),
  });
  await panelHost.listen();
  if (reloadPending) {
    const { awaitReload } = await import('./observer/reload.js');
    if (!await awaitReload(observer, panelHost.channel, sessionFinder, initialBuildId)) {
      panelHost.close();
      process.exit(76);
    }
    reloadPending = false;
  } else {
    apply(observer.main, {
      session_id: observer.sid, pane_pid: String(observer.mainPid), pane_dead: '0',
      '@codex_hud_main_pane': observer.main, '@codex_hud_layout': 'native',
      '@codex_hud_channel': '', '@codex_hud_supervisor': String(observer.supervisor),
      '@codex_hud_namespace': observer.namespace, '@codex_hud_unmanaged': '',
    }, ['set-option -p -t ' + observer.main + ' @codex_hud_channel ' + panelHost.channel]);
  }
  ownSession(observer, panelHost.channel, name => {
    hudSession = process.env.CODEX_HUD_TMUX_SESSION = name;
    overviewView.rename(name);
    overviewCollector?.noteBindingChanged();
    void publishCurrentHudBinding();
    if (displayMode === 'overview') scheduleOverviewRefresh();
  });
}

/**
 * Main entry point
 */
async function main(): Promise<void> {
  const reloading = reloadPending;
  if (reloading) await setupTerminal();
  const { preferences, receipts, sources } = await loadUiState(hudSession, observer?.sid);
  preferenceSources = sources;
  lastPreferences = { ...preferences };
  uiPreferences = preferences;
  overviewView.restore(hudSession, receipts);
  displayMode = observer ? 'single' : uiPreferences.mode;
  setHudDetails(uiPreferences.details === 'full');
  setToolDetailsMode(uiPreferences.tools);
  const inactivityTimeoutMs = parseAgentInactivityTimeoutMs(
    process.env[AGENT_INACTIVITY_TIMEOUT_ENV]
  );
  agentActivityCollector = new AgentActivityCollector({ inactivityTimeoutMs, idleCheckIntervalMs: 5000 });

  // Set up signal handlers
  // In single-pane mode only the foreground application owns Ctrl+C.
  process.on('SIGINT', () => { if (!observer) void shutdown(); });
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGHUP', () => void shutdown());
  installFatalHandlers();
  if (!reloading) await setupTerminal();
  persistUi();
  if (reloading) onSessionChange(sessionFinder.getCurrentSession());
  else await publishCurrentHudBinding();

  // Set up file watchers
  hudFileWatcher.onConfigChange(() => {
    frames.wake();
    panelProject.configChanged();
  });

  hudFileWatcher.onOverviewChange(rolloutPath => {
    if (displayMode !== 'overview') return;
    overviewCollector?.noteRolloutChanged(rolloutPath);
    frames.wake();
    scheduleOverviewRefresh();
  });

  hudFileWatcher.onRolloutChange(async (rolloutPath, event) => {
    const isShellSnapshot = rolloutPath.endsWith('.sh');
    if (isShellSnapshot) {
      // Shell snapshot churn must never poison overview shared cache or
      // stampede all HUDs with force=true probes on unrelated unlinks.
      if (event !== 'unlink') {
        const generation = bindingGeneration;
        await sessionFinder.check(false);
        if (generation !== bindingGeneration) {
          frames.wake();
          await refreshRolloutAndAgents();
          void refreshPaneDetectors();
        }
      }
      return;
    }
    const wakingOverview = displayMode === 'overview' && computeCadence().deepIdle;
    overviewCollector?.noteRolloutChanged(rolloutPath);
    const generation = bindingGeneration;
    const currentPath = sessionFinder.getCurrentSession()?.path;
    const watcherSample = rolloutPath === currentPath && event === 'change' ? startProbe('rolloutPaint') : undefined;
    const trackedAgent = agentActivityCollector.noteRolloutChanged(rolloutPath, event === 'add');
    const candidate = !trackedAgent && rolloutPath !== currentPath && await isRootRolloutForCwd(rolloutPath,HUD_CWD_REAL);
    if (candidate) sessionFinder.setIdleFor(0);
    // Parsing the bound file must not wait for unrelated process/SQLite
    // probes. Add/unlink and other identity evidence still recheck binding.
    if (!trackedAgent && (rolloutPath !== currentPath || event !== 'change')) {
      const refreshed = await sessionFinder.noteRolloutAppeared(rolloutPath);
      if (!refreshed) await sessionFinder.check(candidate || event === 'unlink');
    }
    const relevant = generation !== bindingGeneration ||
      rolloutPath === sessionFinder.getCurrentSession()?.path ||
      trackedAgent;
    if (relevant || candidate || displayMode === 'overview') frames.wake();
    if (relevant) {
      await refreshRolloutAndAgents(watcherSample);
      void refreshPaneDetectors();
    }
    if (displayMode === 'overview') {
      // The bound row already has an incremental result. Cold, shared or
      // missing rows still need the coalesced fleet refresh on wake.
      const row = overviewCache.get().sessions.find(item => item.id === currentOverviewRowId());
      if (wakingOverview || !row || (row.targets?.length ?? 0) > 1 || rolloutPath !== currentPath || event !== 'change') {
        scheduleOverviewRefresh();
      }
    }
  });

  hudFileWatcher.start();
  sessionFinder.start(2000); // Incremental lifecycle reads; full discovery retains its backoff.

  // Paint a provisional frame immediately; the initial collector round used
  // to gate the first frame (~940ms measured, longer under load) and the
  // pane stayed blank for that whole time.
  // None of the first rounds is awaited: the render loop used to wait for
  // git and the project scan, so a session bound in the meantime stayed off
  // the pane until both finished — seconds under load. Each paints on its
  // own when it lands; the health row stays silent while they are pending.
  void accountQuota.refresh(true).catch(() => {
    // Falls back to the bound session's own snapshot.
  });
  void Promise.allSettled([
    ...(!observer ? [panelProject.open()] : []),
    ...(displayMode === 'overview' ? [overviewCache.refresh(true)] : []),
  ]).then(frames.request);
  // Spread background polling across panes launched together. The first
  // frame, initial collection, input and file events do not wait for it.
  const offsetMs = (process.pid * 37) % 250;
  setTimeout(() => {
    if (isRunning) startCollectorTimer();
  }, offsetMs).unref();

  // The first tick paints synchronously, before any collector result is awaited.
  await mainLoop();
}

// Run main
main().catch((error) => {
  logHudError('startup', error);
  if (!observer) console.error('Fatal error:', error);
  process.exit(1);
});
