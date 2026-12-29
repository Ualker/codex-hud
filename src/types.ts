/**
 * Type definitions for codex-hud
 * Phase 3: Redesigned to match claude-hud structure
 */

import type { ApprovalPolicy } from './protocol/approval-policy.js';
import type { CadencePlan } from './utils/idle-policy.js';

// ============================================================================
// Constants (matching openai/codex protocol)
// ============================================================================

/**
 * Baseline tokens reserved for system prompts, tools and space to call compact.
 * This matches the BASELINE_TOKENS constant in codex-rs/protocol/src/protocol.rs
 */
export const BASELINE_TOKENS = 12000;

// ============================================================================
// Configuration Types
// ============================================================================

export interface CodexConfig {
  model?: string;
  model_reasoning_effort?: string;
  model_provider?: string;
  service_tier?: string;
  hooks?: boolean;
  approval_policy?: ApprovalPolicy;
  sandbox_mode?: string;
  mcp_servers?: Record<string, McpServerConfig>;
  skills?: { config: { path: string; enabled: boolean }[] };
}

export interface PermissionState {
  approvalPolicy?: ApprovalPolicy;
  sandboxMode?: string;
}

export interface FastModeState {
  serviceTier?: string | null;
}

export interface McpServerConfig {
  command?: string[];
  url?: string;
  enabled?: boolean;
}

// ============================================================================
// Git Status (Extended)
// ============================================================================

export interface GitStatus {
  branch: string | null;
  isDirty: boolean;
  isGitRepo: boolean;
  // Extended git sync status
  ahead: number;
  behind: number;
  // File stats
  modified: number;
  added: number;
  deleted: number;
  untracked: number;
}

// ============================================================================
// Project Information (Extended)
// ============================================================================

export interface ProjectInfo {
  cwd: string;
  projectName: string;
  agentsMdCount: number;
  // Extended config counts
  rulesCount: number;           // .codex/rules/*.md
  mcpCount: number;             // From config
  // Codex-specific module status
  configsCount: number;         // Active configuration files
  extensionsCount: number;      // Loaded extensions/plugins
  skillsCount: number;          // Discovered skills enabled by the inspected config
  installedSkillsCount?: number; // Discovered manifests, not a runtime loaded count
  otherAgentSkillsCount?: number; // Legacy compatibility; .agents is now a Codex source
  hooksCount: number;           // Effective enabled hooks
  globalConfigActive?: boolean;
}

// ============================================================================
// Context Usage (Token/Context Window)
// ============================================================================

export interface ContextUsage {
  /**
   * Tokens used, in the same basis as `total` — so `used / total` matches
   * `percent`. These are display values (effective for a normal window, raw
   * bounded for a small window), not raw `total_tokens`. See
   * `calculateContextUsage` in `context-usage.ts`.
   */
  used: number;
  /** Denominator the percentage is measured against (see `used`). */
  total: number;
  /** Rounded 0–100 context-window usage percentage, matching Codex. */
  percent: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  // Compact tracking
  compactCount: number;
  lastCompactTime?: Date;
}

// ============================================================================
// Display Mode (Single vs Overview)
// ============================================================================

export type HudDisplayMode = 'single' | 'overview';
export type OverviewFilter = 'all' | 'attention' | 'running' | 'waiting' | 'completed' | 'live' | 'active' | 'unread';

export interface PeerSummary {
  approvals: number;
  questions: number;
  issues: number;
}

export interface SessionOverviewItem {
  /** Viewer-local decorations, never published in shared snapshots. */
  pinned?: boolean;
  unread?: boolean;
  attentionSince?: Date;
  pendingQuestionCount?: number;
  id: string;
  rolloutPath?: string;
  projectName?: string;
  cwd?: string;
  /**
   * tmux session hosting this Codex session, when it runs under a codex-hud
   * pane. With several sessions open in one project every other column reads
   * the same, and this is the address that switches to one: the session id
   * resumes a session but cannot select a live pane. Absent for rows found by
   * the rollout scan alone.
   */
  tmuxSession?: string;
  tmuxPane?: string;
  /** All live HUD addresses for this thread, with actionable panes first. */
  targets?: Array<{ tmuxSession: string; tmuxPane?: string; label?: string; codexExited?: boolean }>;
  /** First prompt of the session; see SessionInfo.title. */
  title?: string;
  /** Explicit user label, safe to retain when prompt titles are hidden. */
  label?: string;
  /** Git branch recorded by Codex at session start. Never a live Git probe. */
  initialBranch?: string;
  model?: string;
  turnActivity?: TurnActivity;
  /** Raw log values survive temporary pane detector overrides and shared-cache handoff. */
  rolloutPhase?: TurnPhase;
  rolloutPendingQuestionCount?: number;
  lastActivityAt?: Date;
  activeAgentCount?: number;
  contextUsage?: ContextUsage;
  /**
   * The session is open but has never run a turn, so Codex has not created a
   * rollout for it yet. Distinguishes "nothing to report" from "we could not
   * read what happened", which the phase column would otherwise merge.
   */
  neverStarted?: boolean;
  /**
   * The owning HUD confirmed a fresh `/new` session at the bound pane's
   * prompt: this row's phase and context describe the previous session until
   * the first message rebinds it.
   */
  freshPrompt?: boolean;
  /** Identity is retained while this session's rollout cannot be read. */
  unavailable?: boolean;
  /** Collection is queued or catching up; cached state is not current yet. */
  refreshing?: boolean;
}

export interface SessionOverview {
  sessions: SessionOverviewItem[];
  updatedAt: Date;
  namespace?: string;
}

/** Resolved on each frame against the address captured when opening details. */
export type OverviewInspection =
  | { state: 'active' | 'settled'; row: SessionOverviewItem }
  | { state: 'empty' | 'loading' | 'offline' | 'changed'; row?: never };

// ============================================================================
// Layout Configuration
// ============================================================================

export type LayoutMode = 'compact' | 'standard' | 'expanded';

export interface LayoutConfig {
  mode: LayoutMode;
  maxWidth?: number;
  showSeparators?: boolean;
  showDuration: boolean;
  showContextBar?: boolean;
  showGitStatus?: boolean;
  showToolActivity?: boolean;
  showPlanProgress?: boolean;
  showContextBreakdown?: boolean;  // Show token breakdown at high context pressure
  barWidth?: number;               // Width of context progress bar
  contextBarWidth?: number;
}

// ============================================================================
// Rollout Parsing Types
// ============================================================================

export interface RolloutLine {
  timestamp: string;
  type:
    | 'session_meta'
    | 'response_item'
    | 'event_msg'
    | 'turn_context'
    | 'compacted'
    | 'world_state'
    | (string & {});
  payload: RolloutPayload;
}

export type RolloutPayload =
  | SessionMetaPayload
  | ResponseItemPayload
  | EventMsgPayload
  | TurnContextPayload;

export type AuxiliaryThread = 'subagent' | 'tui_side_chat';

export type SessionSource =
  | 'cli'
  | 'vscode'
  | 'exec'
  | 'mcp'
  | 'unknown'
  | { custom: string }
  | { internal: unknown }
  | { subagent: SubagentSource };

export type SubagentSource =
  | 'review'
  | 'compact'
  | 'memory_consolidation'
  | { other: string }
  | {
      thread_spawn: {
        parent_thread_id: string;
        depth: number;
        agent_path?: string;
        agent_nickname?: string;
        agent_role?: string;
      };
    };

export interface SessionMetaPayload {
  id: string;
  timestamp: string;
  cwd: string;
  originator: string;
  cli_version: string;
  instructions?: string;
  source?: SessionSource;
  thread_source?: string;
  forked_from_id?: string;
  parent_thread_id?: string;
  agent_path?: string;
  model_provider?: string;
  git?: {
    commit_hash?: string;
    branch?: string;
    repository_url?: string;
  };
}

export interface ResponseItemPayload {
  internal_chat_message_metadata_passthrough?: unknown;
  type:
    | 'message'
    | 'reasoning'
    | 'function_call'
    | 'function_call_output'
    | 'custom_tool_call'
    | 'custom_tool_call_output'
    | 'tool_search_call'
    | 'tool_search_output'
    | 'configuration_update'
    | (string & {});
  role?: 'user' | 'assistant' | 'developer';
  content?: string | ContentBlock[];
  id?: string;
  call_id?: string;
  name?: string;
  arguments?: string | Record<string, unknown>;
  input?: string;
  execution?: string;
  tools?: unknown[];
  reasoning?: { effort?: string | null } | null;
  status?: string;
  output?: FunctionOutput | ContentBlock[] | string | null;
}

export interface ContentBlock {
  type: string;
  text?: string;
}

export interface FunctionOutput {
  content?: string;
  exit_code?: number;
  success?: boolean;
  content_items?: ContentBlock[];
}

export interface EventMsgPayload {
  type:
    | 'plan_update'
    | 'token_count'
    | 'rate_limit'
    | 'context_compacted'
    | 'turn_started'
    | 'task_started'
    | 'task_complete'
    | 'turn_aborted'
    | 'agent_reasoning'
    | 'agent_message'
    | 'user_message'
    | 'thread_settings_applied'
    | 'mcp_tool_call_begin'
    | 'mcp_tool_call_end'
    | (string & {});
  explanation?: string;
  plan?: PlanStep[];
  info?: TokenUsageInfo | null;
  rate_limits?: RateLimitSnapshot;
  turn_id?: string;
  started_at?: string | number;
  completed_at?: string | number;
  duration_ms?: number;
  time_to_first_token_ms?: number;
  /** task_complete: present when the provider ended the turn on an error. */
  error?: {
    message?: string;
    codex_error_info?: string;
  } | null;
  // For context_compacted events
  compacted_items?: CompactedItem[];
  summary?: string;
  // For turn_started events
  model_context_window?: number;
  // For thread_settings_applied events
  thread_settings?: {
    model?: string;
    model_provider_id?: string;
    service_tier?: string | null;
    reasoning_effort?: string;
    approval_policy?: unknown;
    sandbox_mode?: string;
    sandbox_policy?: {
      type?: string;
    };
    /** codex-cli 0.149 vocabulary; `disabled` means no restrictions. */
    permission_profile?: PermissionProfilePayload;
    collaboration_mode?: {
      settings?: {
        model?: string;
        reasoning_effort?: string;
      };
    };
  };
  // For mcp_tool_call_begin / mcp_tool_call_end events
  call_id?: string;
  invocation?: {
    server?: string;
    tool?: string;
    arguments?: Record<string, unknown>;
  };
  duration?: {
    secs?: number;
    nanos?: number;
  };
  result?: Record<string, unknown>;
}

export interface PermissionProfilePayload {
  type?: string;
  file_system?: unknown;
  network?: unknown;
}

export interface TurnContextPayload {
  cwd?: string;
  approval_policy?: unknown;
  sandbox_policy?: {
    type?: string;
  };
  /** codex-cli 0.149 vocabulary; `disabled` means no restrictions. */
  permission_profile?: PermissionProfilePayload;
  model?: string;
  reasoning_effort?: string;
  /** codex-cli 0.147 writes the effective effort under this top-level key. */
  effort?: string;
  collaboration_mode?: {
    settings?: {
      model?: string;
      reasoning_effort?: string;
    };
  };
}

/**
 * Represents an item that was compacted/summarized during /compact
 */
export interface CompactedItem {
  type: string;
  id?: string;
}

export interface PlanStep {
  step: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export interface TokenUsageInfo {
  total_token_usage?: TokenUsage;
  last_token_usage?: TokenUsage;
  model_context_window?: number;
}

export interface TokenUsage {
  input_tokens?: number;
  cached_input_tokens?: number;
  output_tokens?: number;
  reasoning_output_tokens?: number;
  total_tokens?: number;
}

export interface RateLimitSnapshot {
  limit_id?: string;
  limit_name?: string | null;
  plan_type?: string;
  primary?: RateLimitWindow | null;
  secondary?: RateLimitWindow | null;
  credits?: {
    has_credits?: boolean;
    unlimited?: boolean;
    balance?: string | null;
  } | null;
  rate_limit_reached_type?: string | null;
  spend_control_reached?: boolean | null;
  /**
   * HUD-side marker, never written by Codex: the newest raw snapshot carried
   * no window at all (the shape Codex writes the moment a limit is spent),
   * and the windows on this snapshot are retained from the last dated
   * reading so the reset time survives the exhaustion.
   */
  windowsRetained?: boolean;
  /** Original observation of a reached flag, including one without a reset. */
  reachedObservedAtMs?: number;
  /** A retained spending control or explicit release has its own observation time. */
  spendControlObservedAtMs?: number;
  // Older protocol compatibility.
  requests_remaining?: number;
  tokens_remaining?: number;
  reset_time?: string;
}

export interface RateLimitWindow {
  /** HUD-side observation time when this slot came from an earlier snapshot. */
  windowObservedAtMs?: number;
  used_percent?: number;
  window_minutes?: number;
  resets_at?: number;
}

// ============================================================================
// Turn and collector health
// ============================================================================

export type TurnPhase =
  | 'awaiting-approval'
  | 'thinking'
  | 'running-tool'
  | 'responding'
  | 'idle'
  | 'aborted'
  /**
   * The turn ended on an error Codex wrote into `task_complete.error`: a
   * usage-limit hit, a model at capacity, a stream that died before
   * completion. Terminal like `aborted`, but the provider's verdict rather
   * than the user's, and never a completion — measured 2026-08-31, four of
   * twelve turns across two live sessions ended this way (one after 35
   * minutes) and each read `✓ Idle · waiting for you`.
   */
  | 'failed'
  /**
   * Render-time overlay, never written by the parser: a stream error is drawn
   * only on the Codex TUI, not into the rollout, so a turn it kills stays
   * `thinking` forever. The stall detector sets this after confirming the
   * error banner on the main pane.
   */
  | 'interrupted'
  /**
   * Render-time overlay: the Codex process left the main pane (quit, crash,
   * or the trust prompt declined) and the wrapper resumed the user's shell.
   * Without it a dead pane reads as "Idle · waiting for you" — waiting for
   * input nothing will ever consume. Set by the liveness probe after
   * event silence, including working phases left behind by a crash.
   */
  | 'exited';

/** Why a turn failed, from Codex's `task_complete.error`. */
export interface TurnError {
  /** Codex's `codex_error_info`: `usage_limit_exceeded`, `server_overloaded`, … */
  code?: string;
  /** Sanitized, bounded provider message. */
  message?: string;
}

export interface TurnActivity {
  turnStartedAtMs?: number;
  phase: TurnPhase;
  turnId?: string;
  since: Date;
  lastActivityAt: Date;
  lastTurnDurationMs?: number;
  lastTimeToFirstTokenMs?: number;
  /** Set with the `failed` phase; cleared by the next completed turn. */
  lastTurnError?: TurnError;
}

export interface ProtocolHealth {
  unknownTopLevelTypes: Record<string, number>;
  unknownResponseTypes: Record<string, number>;
  unknownEventTypes: Record<string, number>;
  malformedLines: number;
}

/**
 * `pending` is "has not finished its first run yet", which is not a fault.
 * Folding it into `stale` made every HUD start report two broken collectors
 * for the ~0.6s before the first round completed, which is exactly the kind
 * of false alarm that teaches a user to ignore the health row.
 */
export type CollectorHealthStatus = 'pending' | 'fresh' | 'stale' | 'error';

export interface CollectorHealth {
  status: CollectorHealthStatus;
  lastAttemptAt: Date;
  lastSuccessAt?: Date;
  errorSummary?: string;
  /** Safe, fixed display categories; raw diagnostic text stays in the log. */
  errorKind?: 'missing-file' | 'access-denied' | 'invalid-log' | 'read-limit' | 'truncated';
}

export type CollectorHealthMap = Partial<
  Record<'environment' | 'config' | 'git' | 'project' | 'session' | 'publication' | 'rollout' | 'agents' | 'overview' | 'renderer', CollectorHealth>
>;

// ============================================================================
// Tool Activity Tracking
// ============================================================================

export type ToolStatus = 'running' | 'completed' | 'error';

export type ToolResultKind = 'completed' | 'exited' | 'yielded' | 'unknown';

export interface ToolResult {
  kind: ToolResultKind;
  exitCode?: number;
  sessionId?: string;
  cellId?: string;
  wallTimeMs?: number;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments?: Record<string, unknown>;
  timestamp: Date;
  status: ToolStatus;
  duration?: number;
  target?: string;
  /**
   * Sanitized, bounded display text derived from allow-listed arguments.
   * Raw commands, tool arguments, and stdout are intentionally not retained.
   */
  summary?: string;
  workdir?: string;
  result?: ToolResult;
}

export interface ToolActivity {
  /** Calls observed in this turn. A partial history is a lower bound. */
  turn?: {
    calls: number;
    partial: boolean;
    lastFailure?: ToolCall & { endedAtMs: number };
    /** Closed tool intervals are counted once, including overlapping calls. */
    timing?: { startedAtMs: number; endedAtMs?: number; toolMs: number; toolStartedAtMs?: number; partial: boolean };
  };
  recentFailures?: { endedAtMs: number; turnId?: string; name: string; summary?: string; exitCode?: number }[];
  recentCalls: ToolCall[];
  /** Live calls are independent of the bounded completed-call history. */
  runningCalls?: ToolCall[];
  totalCalls: number;
  callsByType: Record<string, number>;
  lastUpdateTime: Date;
}

// ============================================================================
// Agent Activity
// ============================================================================

export type AgentDisplayStatus = 'starting' | 'running' | 'tracking-error';

export interface AgentActivityRow {
  threadId: string;
  agentPath: string;
  label: string;
  status: AgentDisplayStatus;
  elapsedStartedAt?: Date;
  /** Latest valid activity in this visible subtree, including its initial spawn. */
  lastActivityAt?: Date;
  activeDescendantCount: number;
}

export interface AgentActivity {
  rows: AgentActivityRow[];
  tree?: {
    threadId: string;
    parentThreadId: string;
    depth: number;
    label: string;
    status: AgentDisplayStatus | 'idle';
    elapsedStartedAt?: Date;
    lastActivityAt?: Date;
    toolName?: string;
    lastAction?: 'started' | 'thinking' | 'responding' | 'tool-call' | 'tool-result' | 'completed';
  }[];
  /** Starting and running agents only, independent of visible tracking errors. */
  activeAgentCount: number;
  visibleAgentCount: number;
  rootTrackingError: boolean;
  updatedAt: Date;
}

// ============================================================================
// Todo/Plan Progress
// ============================================================================

export interface TodoItem {
  id: string;
  content: string;
  status: 'pending' | 'in_progress' | 'completed' | 'cancelled';
  priority: 'low' | 'medium' | 'high';
}

export interface PlanProgress {
  steps: PlanStep[];
  todos?: TodoItem[];
  completedSteps: number;
  totalSteps: number;
  completedTodos?: number;
  totalTodos?: number;
  // Backward compat aliases
  completed?: number;
  total?: number;
  lastUpdate: Date;
}

// ============================================================================
// Session Information
// ============================================================================

export interface SessionInfo {
  id: string;
  rolloutPath: string;
  startTime: Date;
  cwd: string;
  cliVersion: string;
  /**
   * The first substantive user prompt, sanitized and bounded. Greetings and
   * injected user-role messages (the
   * AGENTS.md wrapper, environment context, skill bodies) are skipped.
   */
  title?: string;
  model?: string;
  reasoningEffort?: string;
  approvalPolicy?: ApprovalPolicy;
  sandboxMode?: string;
  serviceTier?: string | null;
  modelProvider?: string;
  source?: SessionSource;
  auxiliary?: AuxiliaryThread;
  forkedFromId?: string;
  parentThreadId?: string;
  agentPath?: string;
  git?: {
    branch?: string;
    commitHash?: string;
  };
}

// ============================================================================
// Complete HUD Data
// ============================================================================

export interface BindingHistoryEntry {
  at: number;
  from: string;
  to: string;
  reason: string;
}

export interface HudData {
  focusMode?: boolean;
  sessionHistory?: {
    entries: { tmuxSession: string; tmuxPane: string; at: number }[];
    selected: number;
    loading?: boolean;
  };
  configSources?: readonly { key: string; source: string; value?: string }[];
  /** Observed locally from the bound pane. May overlap tool time. */
  approvalWaitMs?: number;
  pendingQuestionCount?: number;
  layoutPreset?: 'standard' | 'coexist';
  sessionLabel?: string;
  labelDraft?: string;
  labelCursor?: number;
  editorLimited?: boolean;
  helpVisible?: boolean;
  helpPage?: number;
  inspectionVisible?: boolean;
  windowHealth?: import('./panel/health.js').WindowHealth;
  inspectionPage?: number;
  /** Local HUD metrics, sampled only when inspecting the current session. */
  inspectionRuntime?: {
    cadence: Pick<CadencePlan, 'idleReason' | 'renderMs' | 'rolloutFallbackMs'>;
    rssBytes?: number;
    /** Last observed rollout size, including its uncommitted tail. */
    historyBytes?: number;
    backlogMs?: number;
  };
  /** Page of the active-agent list while its overlay is open. */
  agentPage?: number;
  /** Page of the full plan step list while its overlay is open. */
  planPage?: number;
  hudSession?: string;
  bindingInfo?: {
    history?: readonly BindingHistoryEntry[];
    source: string;
    evidence?: 'connect-line' | 'reconnect' | 'startup-timing' | 'unverified-start';
    reliability?: 'verified' | 'inferred' | 'pending';
    error: string | null;
    waitingReason?: string;
    lastCheckAt?: number | null;
    paneId?: string | null;
    tuiPid?: number;
    daemonConnectionId?: number;
  };
  uiNotice?: string;
  uiNoticeShort?: string;
  overviewFilter?: OverviewFilter;
  /** A temporary single-view shortcut. Never saved as the user's default. */
  overviewPeersOnly?: boolean;
  overviewGroup?: 'status' | 'project';
  peerSummary?: PeerSummary;
  overviewSearch?: string;
  overviewSearchCursor?: number;
  overviewSearching?: boolean;
  overviewSelectionId?: string;
  overviewInspection?: OverviewInspection;
  overviewSearchSelectionId?: string;
  pendingBytes?: number;
  rateLimitsSource?: string;
  rateLimitsObservedAt?: Date;
  // Core info
  config: CodexConfig;
  git: GitStatus;
  project: ProjectInfo;
  sessionStart: Date;
  
  // Session and rollout data
  session?: SessionInfo;
  
  // Context/token usage
  contextUsage?: ContextUsage;
  tokenUsage?: TokenUsageInfo;
  rateLimits?: RateLimitSnapshot;
  /**
   * Extrapolated exhaustion of the primary rate-limit window, from two
   * in-process observations of the same window (collectors/quota-trend.ts).
   * The quota row states it only while it precedes the reset.
   */
  /** Projected exhaustion per rate-limit window, keyed by `window_minutes`. */
  quotaProjections?: Record<number, { exhaustsAtMs: number; baselineMs?: number }>;
  
  // Activity tracking
  toolActivity?: ToolActivity;
  agentActivity?: AgentActivity;
  planProgress?: PlanProgress;
  turnActivity?: TurnActivity;
  protocolHealth?: ProtocolHealth;
  collectorHealth?: CollectorHealthMap;
  /**
   * dist/ changed after this HUD process loaded it: the pane is rendering
   * with a build that no longer matches the one on disk, and the fix is one
   * `codex-hud --reload`. Set by a slow mtime poll in the main loop.
   */
  hudBuildUpdated?: boolean;
  /**
   * The main pane's process tree no longer contains a Codex process: the
   * session's pane is back at the user's shell. Confirmed by the liveness
   * probe (collectors/codex-liveness.ts); absence means "alive or unknown".
   */
  codexExited?: boolean;
  /**
   * The pane's app-server confirmed a new session before its ID arrived,
   * or the conservative legacy footer probe confirmed a blank prompt.
   * Previous task data is hidden while awaiting the new binding.
   */
  paneFreshSession?: boolean;
  /** Current panel only. Native details own the model and tier when available.
   * Otherwise show only observed session values, never global defaults. */
  panelIdentity?: 'native' | 'session';
  /**
   * Approval/sandbox flags read off the pane's live Codex invocation
   * (collectors/runtime-hooks.ts extractCodexCliPolicy over the liveness
   * probe's command capture). CLI flags override the config file, so while a
   * session has no records these are the truth and the config is exactly
   * what they replaced.
   */
  paneCliPolicy?: {
    approvalPolicy?: ApprovalPolicy;
    sandboxMode?: string;
    /**
     * The argv walk reached the end of the command line with no bare
     * argument and no profile: with both fields unset, the config file is
     * provably what the process runs.
     */
    exhaustive?: boolean;
  };
  /**
   * A session is bound but no rollout content exists to read yet (codex
   * 0.149 defers the file to the first message). Runtime facts are then
   * unknown rather than "config is truth": the launch flags that override
   * config are invisible to every persisted source.
   */
  boundWithoutRollout?: boolean;
  /**
   * The rollout was large enough that its middle was skipped on the first
   * read, so cumulative counters (tool totals, compactions) are lower bounds
   * and must be rendered as such.
   */
  partialHistory?: boolean;
  /**
   * Every byte so far was examined for runtime-state records (the bounded
   * first read scans the skipped middle for their markers) and none were lost
   * to malformed lines. When true, a runtime fact the scan did not find is
   * genuinely absent from the file, so renderers may fall back to config
   * instead of hedging with "?" — a hedge that otherwise never resolves for a
   * session that stays idle. Counters stay lower bounds regardless.
   */
  runtimeStateComplete?: boolean;

  /**
   * Subprocess probes (tmux, ps, git) whose latest sample ran past the slow
   * threshold, slowest first (utils/probe-latency.ts). Rendered as a dim note
   * so a stale dashboard on a loaded machine is not mistaken for a dead one.
   */
  slowProbes?: { name: string; ms: number }[];

  // Display mode and overview data
  displayMode?: HudDisplayMode;
  overview?: SessionOverview;
  /** Session id this HUD is bound to, for marking the own row in overview. */
  overviewSelfSessionId?: string;
}

// ============================================================================
// Render Options
// ============================================================================

export interface RenderOptions {
  /** A popup supplies its own navigation and shortcuts. */
  panel?: boolean;
  /** Filled from the same prepared layout, without formatting a second frame. */
  measure?: {
    wantedRows: number;
    /** Zero-based row and starting terminal column of the peer action. */
    peerSummaryRow?: number;
    peerSummaryColumn?: number;
    peerSummaryWidth?: number;
    /** Lower-priority heading that can temporarily carry keyboard feedback. */
    overviewSummaryRow?: number;
    overviewNoticeHandled?: boolean;
    historyRows?: { line: number; index: number }[];
    overviewRows?: { session: Pick<SessionOverviewItem, 'id' | 'tmuxSession' | 'tmuxPane'>; line: number; selected: boolean }[];
  };
  width: number;
  showDetails: boolean;
  layout?: LayoutConfig;
  /**
   * Rows the pane can show. The expanded layout compresses low-signal rows to
   * fit instead of letting the viewport clip whatever happened to land last.
   */
  maxLines?: number;
  /**
   * Columns at the end of row 1 the caller will use (the hotkey hint while it
   * is on screen); the environment cells merge onto row 1 only when they fit
   * beside it.
   */
  reservedRow1Width?: number;
}

export const DEFAULT_LAYOUT: LayoutConfig = {
  mode: 'expanded',
  showSeparators: false,
  showDuration: true,
  showContextBreakdown: true,
  barWidth: 10,
};
