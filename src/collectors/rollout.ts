/**
 * Rollout file parser for extracting tool activity and plan updates
 * Parses ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl files
 */

import { PendingPlans, createPlanProgress, parsePlanSteps, planRequest, type PlanEvent } from './plan-updates.js';
import { PendingQuestions, questionEvent, type QuestionEvent } from './async-questions.js';
import { reconcilePendingQuestions } from './fleet-question-closures.js';
import * as fs from 'fs';
import * as path from 'node:path';
import {
  KNOWN_TOP_LEVEL_TYPES, KNOWN_RESPONSE_TYPES, KNOWN_EVENT_TYPES, isReplayedEnd, isTurnStart, messageTexts,
  auxiliaryThread, normalizeRolloutRecord, parseRfc3339Ms, responseTurnId, turnTimestampMs,
} from '../protocol/rollout-record.js';
import { readApprovalPolicy } from '../protocol/approval-policy.js';
import { readFileVersion, fileWasReplaced, sameFileVersion, type FileVersion } from '../utils/file-version.js';
import {
  type ResponseItemPayload, type EventMsgPayload, type SessionMetaPayload, type TurnContextPayload,
  type ToolCall, type ToolActivity, type PlanProgress, type ProtocolHealth, type RateLimitSnapshot,
  type SessionInfo, type TokenUsageInfo, type TurnActivity,
} from '../types.js';
import { runsShellCommand } from '../utils/tool-names.js';
import { sanitizeDisplayText } from '../utils/display-text.js';
import {
  MAX_TOOL_SUMMARY_LENGTH, MAX_TOOL_TARGET_LENGTH, type ToolDisplayDetails, isRecord, stringValue,
  analyzeToolCall, isToolCallPayload, isToolCallOutputPayload, parseToolCompletion,
} from '../protocol/tool-call.js';
import { retainRateLimitWindows } from './rate-limit-windows.js';
import {
  MAX_TOOL_CALL_ID_LENGTH, ToolTimeline, rememberFailure, type ExecutionState, emptyExecutionState, observeSkillRead,
  sessionTitleFromMessage, readSandboxMode, incrementCounter, mergeCounters, transitionTurn, parseTurnError,
  matchesActiveTurn, acceptsProgress, isStaleProgress, getMcpToolName, getMcpCallId, getMcpToolStatus,
  getMcpDurationMs, tokenUsageUpdate, mergeTokenUsage, commandEvidence, recordCommandExecution,
  canObserveCommand, resolveActiveCall, closeToolCall,
} from './rollout-events.js';
import {
  historyQuestion, historyPlan, historyCommand, historyTools, readRolloutBatch,
} from './rollout-history.js';

/**
 * Result of parsing a rollout file
 */
export interface RolloutParseResult {
  /** Optional native footer counters. Only observed activity, never installed inventory. */
  observed?: { mcps?: number; skills?: number; ttftMs?: number; hasPlan?: boolean };
  pendingQuestionCount: number;
  session: SessionInfo | null;
  toolActivity: ToolActivity;
  planProgress: PlanProgress | null;
  tokenUsage: TokenUsageInfo | null;
  rateLimits: RateLimitSnapshot | null;
  /**
   * When this session last observed the account's rate limits. Rate limits are
   * account state, so a snapshot from another session can be newer than this
   * one; comparing the two requires knowing when each was written.
   */
  rateLimitsAt: Date | null;
  turnActivity: TurnActivity | null;
  protocolHealth: ProtocolHealth;
  // Compact tracking. Codex writes each compaction BOTH as a top-level
  // `compacted` record and a `context_compacted` event (verified 1:1 across
  // 38 real rollouts), so the displayed count is the max of the two totals —
  // never their sum — which also stays correct for versions that write only
  // one of the record kinds.
  compactCount: number;
  compactTopLevelCount: number;
  compactEventCount: number;
  lastCompactTime: Date | null;
  // Activity timestamps
  lastToolActivityTime: Date | null;
  lastAssistantMessageTime: Date | null;
  lastEventTime: Date | null;
  /**
   * The first pass skipped the middle of a large rollout, so cumulative
   * counters (tool totals, compactions) are lower bounds. Sticky: once set it
   * survives every later incremental parse.
   */
  partialHistory: boolean;
  /** Bytes after the committed cursor; large backlogs are replayed in bounded passes. */
  pendingBytes?: number;
  hasMore?: boolean;
  /**
   * No runtime-state record can have been missed: the bounded first read
   * scans the skipped middle for state markers, so with zero malformed lines
   * and no forced truncation, "not found" means "not in the file". Lets a
   * bounded session stop hedging runtime facts (Fast/sandbox/model) that a
   * later turn may never arrive to confirm. False once any line failed to
   * parse — that line could have been the state record.
   */
  runtimeStateComplete: boolean;
}

export interface RolloutParseOutput {
  result: RolloutParseResult;
  newOffset: number;
  runningCalls: Map<string, ToolCall>;
  wasTruncated: boolean;
  executionState: ExecutionState;
}

export function computeNextOffset(
  startOffset: number,
  bytesRead: number,
  latestSize: number
): number {
  return Math.min(latestSize, startOffset + bytesRead);
}

/**
 * Parse a single rollout file incrementally
 * Supports reading from a specific byte offset for incremental updates
 */
export async function parseRolloutFile(
  rolloutPath: string,
  fromOffset: number = 0,
  maxRecentCalls: number = 10,
  runningCalls: Map<string, ToolCall> = new Map(),
  previous: RolloutParseResult | null = null,
  executionState: ExecutionState = emptyExecutionState()
): Promise<RolloutParseOutput> {
  const toolActivity: ToolActivity = {
    recentCalls: [],
    totalCalls: 0,
    callsByType: {},
    lastUpdateTime: new Date(0),
  };

  const existingSession = previous?.session;
  let session: SessionInfo | null = existingSession ? { ...existingSession } : null;
  let sessionModel: string | undefined = existingSession?.model;
  let sessionReasoningEffort: string | undefined = existingSession?.reasoningEffort;
  let sessionApprovalPolicy = existingSession?.approvalPolicy;
  let sessionSandboxMode: string | undefined = existingSession?.sandboxMode;
  let sessionServiceTier: string | null | undefined = existingSession?.serviceTier;
  let planProgress: PlanProgress | null = null;
  let tokenUsage: TokenUsageInfo | null = null;
  let rateLimits: RateLimitSnapshot | null = null;
  let rateLimitsAt: Date | null = null;
  let turnActivity: TurnActivity | null = previous?.turnActivity ? { ...previous.turnActivity } : null;
  let compactTopLevelCount = 0;
  let compactEventCount = 0;
  let lastCompactTime: Date | null = null;
  let lastToolActivityTime: Date | null = null;
  let lastAssistantMessageTime: Date | null = null;
  let lastEventTime: Date | null = null;
  let partialHistory = false;
  let pendingBytes = 0;
  let hasMore = false;
  let batchWasTruncated = false;
  const protocolHealth: ProtocolHealth = {
    unknownTopLevelTypes: {},
    unknownResponseTypes: {},
    unknownEventTypes: {},
    malformedLines: 0,
  };

  const buildResult = (): RolloutParseResult => ({
    ...(executionState.observed && { observed: {
      mcps: executionState.observed.servers.size || undefined,
      skills: executionState.observed.skills.size || undefined,
      ttftMs: executionState.observed.ttftMs,
      hasPlan: executionState.observed.hasPlan,
    } }),
    pendingQuestionCount: reconcilePendingQuestions(executionState.questions, session),
    session,
    toolActivity: {
      ...toolActivity,
      turn: executionState.turn && {
        ...executionState.turn,
        timing: executionState.timeline?.snapshot(runningCalls.values()),
      },
      runningCalls: [...runningCalls.values()],
      recentFailures: executionState.failures.map(entry => ({ ...entry.value })),
    },
    planProgress,
    tokenUsage,
    rateLimits,
    rateLimitsAt,
    turnActivity,
    protocolHealth,
    compactCount: Math.max(compactTopLevelCount, compactEventCount),
    compactTopLevelCount,
    compactEventCount,
    lastCompactTime,
    lastToolActivityTime,
    lastAssistantMessageTime,
    lastEventTime,
    partialHistory,
    pendingBytes,
    hasMore,
    runtimeStateComplete:
      protocolHealth.malformedLines === 0 && !batchWasTruncated,
  });

  if (!fs.existsSync(rolloutPath)) {
    runningCalls.clear();
    executionState = emptyExecutionState(!!executionState.observed);
    return {
      result: buildResult(),
      newOffset: 0,
      runningCalls,
      wasTruncated: false,
      executionState,
    };
  }

  // Commit only bytes through the final newline. A JSON object that is still
  // being written remains unread until a later pass, instead of being skipped
  // permanently by advancing the cursor to EOF.
  const batch = await readRolloutBatch(rolloutPath, fromOffset, maxRecentCalls);
  partialHistory = batch.partialHistory;
  pendingBytes = batch.pendingBytes ?? 0;
  hasMore = batch.hasMore ?? false;
  batchWasTruncated = batch.truncated;
  protocolHealth.malformedLines += batch.malformedLines;
  if (batch.truncated) {
    runningCalls.clear();
    executionState = emptyExecutionState(!!executionState.observed);
    previous = null;
    session = null;
    sessionModel = undefined;
    sessionReasoningEffort = undefined;
    sessionApprovalPolicy = undefined;
    sessionSandboxMode = undefined;
    sessionServiceTier = undefined;
    turnActivity = null;
  } else if (previous) {
    // Stage the same ordered list and counters a cold replay would have at
    // this offset. MCP renames and parallel outputs update the original slot.
    const prior = previous.toolActivity;
    toolActivity.totalCalls = prior.totalCalls;
    toolActivity.callsByType = { ...prior.callsByType };
    toolActivity.recentCalls = prior.recentCalls.map(call =>
      call.status === 'running' ? runningCalls.get(call.id) ?? { ...call } : { ...call });
    toolActivity.lastUpdateTime = prior.lastUpdateTime;
  }

  // Within a turn Codex emits a CommandExecution between the script call
  // and its output. This can be the only evidence of a nonzero exit when
  // the wrapper reports "Script completed". Track each script separately.
  const { commandFailures, observed } = executionState;
  if (executionState.turn && batch.malformedLines) executionState.turn.partial = true;
  if (executionState.timeline && batch.malformedLines) executionState.timeline.partial = true;

  const recordWebSearch = (item: Record<string, unknown>, call: ToolCall): void => {
    const action = isRecord(item.action) ? item.action : undefined;
    const actionQueries = Array.isArray(action?.queries)
      ? action.queries
      : [];
    const query =
      stringValue(item.query) ??
      stringValue(action?.query) ??
      actionQueries.find((candidate): candidate is string =>
        typeof candidate === 'string'
      );
    if (!query) {
      return;
    }

    call.summary = sanitizeDisplayText(query, MAX_TOOL_SUMMARY_LENGTH);
    call.target = sanitizeDisplayText(query, MAX_TOOL_TARGET_LENGTH);
  };

  const rememberCall = (call: ToolCall, event: 'new' | 'output' | 'update' | 'turn-end', at = call.timestamp): void => {
    const isNew = event === 'new';
    if (isNew) {
      toolActivity.totalCalls++;
      incrementCounter(toolActivity.callsByType, call.name);
      if (executionState.turn) executionState.turn.calls++;
    }
    if (event === 'output') executionState.timeline?.add(call.timestamp.getTime(), at.getTime());
    if (event === 'turn-end' && executionState.timeline) executionState.timeline.partial = true;
    // A failed/aborted turn closes outstanding calls, but alone cannot
    // prove that a particular command failed.
    if (call.status === 'error' &&
        (event !== 'turn-end' || call.result?.exitCode !== undefined)) {
      rememberFailure(executionState, turnActivity?.turnId, call, at.getTime());
    }
    if (call.status !== 'running' && call.id.length <= MAX_TOOL_CALL_ID_LENGTH) {
      executionState.receipts?.set(call.id, { timestamp: call.timestamp, name: call.name, failed: call.status === 'error' });
    }
    const index = isNew ? -1 : toolActivity.recentCalls.findIndex(previous =>
      previous.id === call.id && previous.timestamp === call.timestamp);
    if (index >= 0) {
      toolActivity.recentCalls[index] = call;
    } else if (event !== 'update') {
      toolActivity.recentCalls.push(call);
      if (toolActivity.recentCalls.length > maxRecentCalls) toolActivity.recentCalls.shift();
    }
  };

  const addToolCall = (
    toolName: string,
    callId: string,
    timestamp: Date,
    details: ToolDisplayDetails = {}
  ): ToolCall => {
    const toolCall: ToolCall = {
      id: callId,
      name: toolName,
      timestamp,
      status: 'running',
      target: details.target,
      summary: details.summary,
      workdir: details.workdir,
    };
    runningCalls.set(callId, toolCall);
    rememberCall(toolCall, 'new');
    return toolCall;
  };

  const applyPlan = (event: PlanEvent, timestamp: Date): void => {
    const steps = executionState.plans.apply(event);
    if (steps) {
      planProgress = createPlanProgress(steps, timestamp);
      if (observed) observed.hasPlan = true;
    }
  };

  const completeToolCall = (
    callId: string,
    timestamp: Date,
    payload: ResponseItemPayload
  ): void => {
    const runningCall = runningCalls.get(callId);
    const confirmsPlan = executionState.plans.hasCall(callId);
    const name = confirmsPlan ? 'update_plan' : runningCall?.name;
    if (!name) return;
    const completion = parseToolCompletion(name, payload.output, payload.status);
    // A command that exited non-zero inside the script is a failure even
    // though the script itself succeeded; the envelope cannot see it.
    const execExitCode = commandFailures.get(callId);
    commandFailures.delete(callId);
    const failed = completion.failed || execExitCode !== undefined;
    if (confirmsPlan) applyPlan({ kind: 'output', call: callId, failed, result: completion.result }, timestamp);
    if (!runningCall) return;
    closeToolCall(runningCall, timestamp.getTime(), completion, execExitCode);
    if (observed && executionState.turn && !failed && runsShellCommand(runningCall.name) &&
        completion.result?.exitCode === 0) observeSkillRead(observed.skills, runningCall.summary);
    runningCalls.delete(callId);

    rememberCall(runningCall, 'output', timestamp);
  };

  const finishRunningCalls = (timestamp: Date, status: 'completed' | 'error'): void => {
    if (executionState.timeline) executionState.timeline.endedAtMs = timestamp.getTime();
    executionState.receipts = undefined;
    executionState.plans.clear();
    for (const [callId, runningCall] of runningCalls) {
      const exitCode = commandFailures.get(callId);
      runningCall.status = exitCode === undefined ? status : 'error';
      // A terminal turn proves the call is no longer live, but cannot supply
      // an exit code when its output was missing or malformed.
      runningCall.result ??= exitCode === undefined ? { kind: 'unknown' } : { kind: 'exited', exitCode };
      commandFailures.delete(callId);
      runningCall.duration = Math.max(
        0,
        timestamp.getTime() - runningCall.timestamp.getTime()
      );
      runningCalls.delete(callId);

      rememberCall(runningCall, 'turn-end', timestamp);
    }
  };

  const applyQuestion = (event: QuestionEvent): void => {
    // Historical requests and receipts bypass the normal response-item branch.
    if ((event.kind === 'request' || event.kind === 'receipt') && !acceptsProgress(turnActivity, event.turn)) return;
    // Only closures already effective when the user replied can disambiguate identical titles.
    if (event.kind === 'quotedReply') reconcilePendingQuestions(executionState.questions, session, event.repliedAtMs);
    executionState.questions.apply(event);
  };
  for (const [recordIndex, raw] of batch.records.entries()) {
    if (historyQuestion in raw) { applyQuestion(raw[historyQuestion]); continue; }
    if (historyCommand in raw) {
      const call = runningCalls.get(raw.id);
      if (call && canObserveCommand(call.name)) recordCommandExecution(commandFailures, raw[historyCommand], call);
      continue;
    }
    if (historyTools in raw) {
      const recovered = raw[historyTools];
      executionState.receipts = recovered.receipts;
      const last = recovered.turn?.lastFailure;
      if (last && executionState.turn) {
        const { endedAtMs, ...call } = last;
        rememberCall(call, 'new', new Date(endedAtMs));
      }
      executionState.failures = recovered.failures;
      executionState.timeline = recovered.timeline;
      if (executionState.timeline && batch.malformedLines) executionState.timeline.partial = true;
      continue;
    }
    if (historyPlan in raw) {
      if (acceptsProgress(turnActivity, raw.turnId)) applyPlan(raw[historyPlan], new Date(raw.timestamp));
      continue;
    }
    const entry = normalizeRolloutRecord(raw);
    if (!entry) { protocolHealth.malformedLines++; continue; }
    const timestamp = new Date(entry.timestamp);
    if (!Number.isFinite(timestamp.getTime())) {
      continue;
    }

    const event = entry.type === 'event_msg' ? entry.payload as EventMsgPayload : undefined;
    if ((event?.type === 'task_complete' || event?.type === 'turn_aborted') &&
        matchesActiveTurn(turnActivity, event.turn_id, event.type === 'turn_aborted') &&
        isReplayedEnd(turnActivity?.turnStartedAtMs, event.completed_at, timestamp.getTime())) continue;
    if (event?.type === 'turn_aborted') {
      // A delayed abort still settles its own questions. An untagged one can
      // only refer to the currently active turn, never a completed turn.
      const activeId = turnActivity?.turnId;
      const abortedId = event.turn_id ?? (acceptsProgress(turnActivity, activeId) ? activeId : undefined);
      if (abortedId) executionState.questions.abort(abortedId);
    }
    if (isStaleProgress(entry, turnActivity)) continue;
    const question = questionEvent(entry, call => executionState.questions.has(call));
    if (question) applyQuestion(question);
    lastEventTime = timestamp;
    if (timestamp > toolActivity.lastUpdateTime) toolActivity.lastUpdateTime = timestamp;
    if (!KNOWN_TOP_LEVEL_TYPES.has(entry.type)) {
      incrementCounter(protocolHealth.unknownTopLevelTypes, entry.type);
      continue;
    }

    if (entry.type === 'session_meta' && !session) {
      const meta = entry.payload as SessionMetaPayload;
      session = {
        id: meta.id,
        rolloutPath,
        startTime: new Date(parseRfc3339Ms(meta.timestamp) ?? timestamp.getTime()),
        cwd: meta.cwd,
        cliVersion: meta.cli_version,
        model: sessionModel,
        reasoningEffort: sessionReasoningEffort,
        approvalPolicy: sessionApprovalPolicy,
        sandboxMode: sessionSandboxMode,
        serviceTier: sessionServiceTier,
        modelProvider: meta.model_provider,
        source: meta.source,
        auxiliary: auxiliaryThread(meta.thread_source, meta.source),
        forkedFromId: meta.forked_from_id,
        parentThreadId: meta.parent_thread_id,
        agentPath: meta.agent_path,
        git: meta.git
          ? {
              branch: meta.git.branch,
              commitHash: meta.git.commit_hash,
            }
          : undefined,
      };
      continue;
    }

    if (entry.type === 'turn_context') {
      const payload = entry.payload as TurnContextPayload;
      if (session && typeof payload.cwd === 'string' && path.isAbsolute(payload.cwd)) session.cwd = payload.cwd;
      const contextModel =
        payload.model ?? payload.collaboration_mode?.settings?.model;
      const reasoningEffort =
        payload.effort ??
        payload.reasoning_effort ??
        payload.collaboration_mode?.settings?.reasoning_effort;

      const approvalPolicy = readApprovalPolicy(payload.approval_policy);
      if (approvalPolicy !== undefined) {
        sessionApprovalPolicy = approvalPolicy;
        if (session) {
          session.approvalPolicy = approvalPolicy;
        }
      }
      const sandboxMode = readSandboxMode(executionState, payload.sandbox_policy?.type, payload.permission_profile);
      if (sandboxMode !== undefined) {
        sessionSandboxMode = sandboxMode;
        if (session) {
          session.sandboxMode = sandboxMode;
        }
      }
      if (contextModel) {
        sessionModel = contextModel;
        if (session) {
          session.model = contextModel;
        }
      }
      if (reasoningEffort) {
        sessionReasoningEffort = reasoningEffort;
        if (session) {
          session.reasoningEffort = reasoningEffort;
        }
      }
      continue;
    }

    if (entry.type === 'compacted') {
      compactTopLevelCount++;
      lastCompactTime = timestamp;
      continue;
    }
    if (entry.type === 'world_state') {
      continue;
    }

    if (entry.type === 'response_item') {
      const payload = entry.payload as ResponseItemPayload;
      if (!KNOWN_RESPONSE_TYPES.has(payload.type)) {
        incrementCounter(protocolHealth.unknownResponseTypes, payload.type);
        continue;
      }

      if (payload.type === 'configuration_update') {
        const effort = stringValue(payload.reasoning?.effort);
        // Codex 0.180 emits response effort "disabled" immediately after
        // selecting persistent. The HUD shows the selected thread mode.
        // A later turn_context or thread_settings_applied can still leave it.
        if (effort && !(sessionReasoningEffort === 'persistent' && effort === 'disabled')) {
          sessionReasoningEffort = effort;
          if (session) session.reasoningEffort = effort;
        }
        continue;
      }

      if (observed && executionState.turn && payload.type === 'message' && payload.role === 'user' &&
          acceptsProgress(turnActivity, responseTurnId(payload))) {
        for (const text of messageTexts(payload)) {
          const name = /^\s*<skill>\s*<name>([\w.:-]{1,80})<\/name>/.exec(text)?.[1];
          if (name) observed.skills.add(name);
        }
      }

      if (
        isToolCallPayload(payload) &&
        (payload.name || payload.type === 'tool_search_call')
      ) {
        lastToolActivityTime = timestamp;
        const { name: toolName, details, parsedArguments } =
          analyzeToolCall(payload);
        const callId =
          payload.call_id ?? payload.id ?? `call_${timestamp.getTime()}`;
        if (runningCalls.has(callId)) continue;
        addToolCall(toolName, callId, timestamp, details);
        if (observed && executionState.turn) {
          const server = /^mcp__([\w.-]+?)__[\w.-]+$/.exec(toolName)?.[1];
          if (server) observed.servers.add(server);
        }
        const itemTurnId = responseTurnId(payload);
        turnActivity = transitionTurn(
          turnActivity,
          'running-tool',
          timestamp,
          itemTurnId ? { turnId: itemTurnId } : undefined
        );

        const request = planRequest(callId, toolName, parsedArguments);
        if (request) applyPlan(request, timestamp);
      } else if (isToolCallOutputPayload(payload) && payload.call_id) {
        lastToolActivityTime = timestamp;
        completeToolCall(payload.call_id, timestamp, payload);
        const itemTurnId = responseTurnId(payload);
        if (
          turnActivity?.phase === 'running-tool' &&
          runningCalls.size === 0
        ) {
          turnActivity = transitionTurn(
            turnActivity,
            'thinking',
            timestamp,
            itemTurnId ? { turnId: itemTurnId } : undefined
          );
        }
      } else if (
        payload.type === 'message' &&
        payload.role === 'assistant'
      ) {
        lastAssistantMessageTime = timestamp;
        const itemTurnId = responseTurnId(payload);
        turnActivity = transitionTurn(
          turnActivity,
          'responding',
          timestamp,
          itemTurnId ? { turnId: itemTurnId } : undefined
        );
      } else if (session && !session.title) {
        const title = sessionTitleFromMessage(payload);
        if (title) {
          session.title = title;
        }
      }
      continue;
    }

    if (entry.type !== 'event_msg') {
      continue;
    }

    const payload = entry.payload as EventMsgPayload;
    if (!KNOWN_EVENT_TYPES.has(payload.type)) {
      incrementCounter(protocolHealth.unknownEventTypes, payload.type);
      continue;
    }

    tokenUsage = mergeTokenUsage(tokenUsage, tokenUsageUpdate(payload, turnActivity?.turnId));
    if (payload.type === 'plan_update' && payload.plan) {
      const plan = parsePlanSteps({ plan: payload.plan });
      if (plan) {
        executionState.plans.clear();
        planProgress = createPlanProgress(plan, timestamp);
        if (observed) observed.hasPlan = true;
      }
    } else if (payload.type === 'item_completed') {
      // Unified items enrich the still-open call but never create another
      // call: counting them would duplicate the response_item stream.
      const item = (payload as { item?: unknown }).item;
      if (isRecord(item)) {
        const callId = item.call_id ?? payload.call_id;
        if (item.type === 'CommandExecution') {
          const call = resolveActiveCall(runningCalls, toolActivity.recentCalls, callId, item.id,
            candidate => canObserveCommand(candidate.name));
          if (call) {
            const evidence = commandEvidence(item);
            if (observed && executionState.turn && evidence.exitCode === 0) observeSkillRead(observed.skills, evidence.command);
            recordCommandExecution(commandFailures, evidence, call);
          }
        } else if (item.type === 'Extension' && item.kind === 'web.search') {
          const call = resolveActiveCall(runningCalls, toolActivity.recentCalls, callId, item.id,
            candidate => candidate.name.toLowerCase() === 'web__run');
          if (call) recordWebSearch(item, call);
        }
      }
    } else if ((payload.type === 'token_count' || payload.type === 'rate_limit') && payload.rate_limits) {
      rateLimits = retainRateLimitWindows(
        rateLimits ?? previous?.rateLimits,
        payload.rate_limits,
        timestamp.getTime(),
        (rateLimitsAt ?? previous?.rateLimitsAt)?.getTime()
      );
      rateLimitsAt = timestamp;
    } else if (payload.type === 'context_compacted') {
      compactEventCount++;
      lastCompactTime = timestamp;
    } else if (isTurnStart(payload.type)) {
      const startedAt = new Date(turnTimestampMs(payload.started_at) ?? timestamp.getTime());
      if (!payload.turn_id || payload.turn_id !== turnActivity?.turnId ||
          !acceptsProgress(turnActivity, payload.turn_id) || !executionState.turn) {
        executionState.plans.clear();
        if (observed) {
          observed.servers.clear();
          observed.skills.clear();
          observed.hasPlan = false;
        }
        executionState.turn = {
          calls: 0,
          partial: recordIndex < (batch.historyRecords ?? 0) || batch.malformedLines > 0,
        };
        executionState.timeline = new ToolTimeline(startedAt.getTime());
        executionState.receipts = new Map();
        executionState.timeline.partial = batch.malformedLines > 0;
      }
      if (runningCalls.size > 0) {
        if (payload.turn_id && payload.turn_id === turnActivity?.turnId) continue;
        // A restart can leave the preceding turn without a terminal event.
        // Keep its call totals, without inventing an outcome for orphaned tools.
        runningCalls.clear();
        commandFailures.clear();
        toolActivity.recentCalls = toolActivity.recentCalls.filter(call => call.status !== 'running');
      }
      turnActivity = transitionTurn(
        turnActivity,
        'thinking',
        startedAt,
        { turnId: payload.turn_id, starting: true }
      );
    } else if (payload.type === 'task_complete') {
      const completedAt = new Date(turnTimestampMs(payload.completed_at) ?? timestamp.getTime());
      // A task_complete carrying `error` is the provider ending the turn, not
      // the turn finishing: it must not read (or notify) as a completion.
      const turnError = parseTurnError(payload.error);
      turnActivity = transitionTurn(
        turnActivity,
        turnError ? 'failed' : 'idle',
        completedAt,
        {
          turnId: payload.turn_id,
          durationMs:
            typeof payload.duration_ms === 'number'
              ? payload.duration_ms
              : undefined,
          timeToFirstTokenMs:
            typeof payload.time_to_first_token_ms === 'number'
              ? payload.time_to_first_token_ms
              : undefined,
          error: turnError,
        }
      );
      if (observed) {
        // TurnActivity resets on the next task_started. Keep the most recent
        // completion measurement for the footer until that task finishes.
        const ms = turnActivity.lastTimeToFirstTokenMs;
        observed.ttftMs = ms != null && Number.isFinite(ms) && ms >= 0 ? ms : undefined;
      }
      finishRunningCalls(completedAt, turnError ? 'error' : 'completed');
    } else if (payload.type === 'turn_aborted') {
      const abortedAt = new Date(turnTimestampMs(payload.completed_at) ?? timestamp.getTime());
      turnActivity = transitionTurn(
        turnActivity,
        'aborted',
        abortedAt,
        { turnId: payload.turn_id }
      );
      // Tools do not survive an aborted turn: without this, interrupted
      // calls would spin as "running" forever and hold the current-tool slot.
      finishRunningCalls(abortedAt, 'error');
    } else if (payload.type === 'agent_reasoning' || payload.type === 'agent_message') {
      const responding = payload.type === 'agent_message';
      if (responding) lastAssistantMessageTime = timestamp;
      turnActivity = transitionTurn(
        turnActivity,
        responding ? 'responding' : 'thinking',
        timestamp,
        { turnId: payload.turn_id }
      );
    } else if (payload.type === 'thread_settings_applied') {
      const threadSettings = payload.thread_settings;
      const settingsModel =
        stringValue(threadSettings?.model) ??
        stringValue(threadSettings?.collaboration_mode?.settings?.model);
      const settingsEffort =
        stringValue(threadSettings?.reasoning_effort) ??
        stringValue(
          threadSettings?.collaboration_mode?.settings?.reasoning_effort
        );
      const settingsApprovalPolicy = readApprovalPolicy(threadSettings?.approval_policy);
      const settingsSandboxMode = readSandboxMode(executionState,
        stringValue(threadSettings?.sandbox_mode) ?? stringValue(threadSettings?.sandbox_policy?.type),
        threadSettings?.permission_profile);

      if (settingsModel) {
        sessionModel = settingsModel;
        if (session) {
          session.model = settingsModel;
        }
      }
      if (settingsEffort) {
        sessionReasoningEffort = settingsEffort;
        if (session) {
          session.reasoningEffort = settingsEffort;
        }
      }
      if (settingsApprovalPolicy) {
        sessionApprovalPolicy = settingsApprovalPolicy;
        if (session) {
          session.approvalPolicy = settingsApprovalPolicy;
        }
      }
      if (settingsSandboxMode) {
        sessionSandboxMode = settingsSandboxMode;
        if (session) {
          session.sandboxMode = settingsSandboxMode;
        }
      }
      const serviceTier = threadSettings?.service_tier;
      if (serviceTier !== undefined) {
        sessionServiceTier = serviceTier;
        if (session) {
          session.serviceTier = serviceTier;
        }
      }
    } else if (
      payload.type === 'mcp_tool_call_begin' ||
      payload.type === 'mcp_tool_call_end'
    ) {
      const mcpName = getMcpToolName(payload);
      const callId = getMcpCallId(payload);
      if (!mcpName || !callId) {
        continue;
      }

      if (observed && executionState.turn) observed.servers.add(mcpName.split('/')[0]);
      lastToolActivityTime = timestamp;
      // A generic output can arrive long before the MCP verdict. Even if
      // it left the display, amend its count without replaying the interval.
      const receipt = executionState.receipts?.get(callId);
      const existingCall: ToolCall | undefined = runningCalls.get(callId) ??
        toolActivity.recentCalls.find(call => call.id === callId &&
          (!executionState.receipts || call.timestamp === receipt?.timestamp)) ??
        (receipt?.name ? { id: callId, name: receipt.name, timestamp: receipt.timestamp,
          status: receipt.failed ? 'error' : 'completed' } : undefined);
      if (payload.type === 'mcp_tool_call_begin') {
        if (receipt || (existingCall && existingCall.status !== 'running')) continue;
        if (!existingCall) {
          addToolCall(mcpName, callId, timestamp);
        }
        turnActivity = transitionTurn(
          turnActivity,
          'running-tool',
          timestamp,
          payload.turn_id ? { turnId: payload.turn_id } : undefined
        );
        continue;
      }

      const status = getMcpToolStatus(payload);
      const duration = getMcpDurationMs(payload);
      if (existingCall) {
        const previousName = existingCall.name;
        const wasOpen = existingCall.status === 'running';
        existingCall.name = mcpName;
        if (previousName !== mcpName) {
          const previousCount =
            toolActivity.callsByType[previousName] ?? 0;
          if (previousCount <= 1) {
            delete toolActivity.callsByType[previousName];
          } else {
            toolActivity.callsByType[previousName] = previousCount - 1;
          }
          toolActivity.callsByType[mcpName] =
            (toolActivity.callsByType[mcpName] ?? 0) + 1;
        }
        if (existingCall.status !== 'error') existingCall.status = status;
        existingCall.duration = duration ?? existingCall.duration;
        runningCalls.delete(callId);
        commandFailures.delete(callId);
        rememberCall(existingCall, wasOpen ? 'output' : 'update', timestamp);
      } else {
        const toolCall: ToolCall = {
          id: callId,
          name: mcpName,
          timestamp: receipt?.timestamp ?? timestamp,
          status,
          duration,
        };
        if (!receipt && executionState.timeline) {
          if (duration !== undefined) executionState.timeline.add(timestamp.getTime() - duration, timestamp.getTime());
          else executionState.timeline.partial = true;
        }
        rememberCall(toolCall, 'new', timestamp);
      }
      if (
        turnActivity?.phase === 'running-tool' &&
        runningCalls.size === 0
      ) {
        turnActivity = transitionTurn(
          turnActivity,
          'thinking',
          timestamp,
          payload.turn_id ? { turnId: payload.turn_id } : undefined
        );
      }
    }
  }

  return {
    result: buildResult(),
    newOffset: batch.nextOffset,
    runningCalls,
    wasTruncated: batch.truncated,
    executionState,
  };
}

/** Discovery must re-check the binding before this file can be shown. */
export class RolloutIdentityError extends Error {
  constructor(message = 'Rollout session does not match its binding.') {
    super(message);
    this.name = 'RolloutIdentityError';
  }
}

/** Rollout parser with state tracking for incremental updates. */
export class RolloutParser {
  private generation = 0;
  private rolloutPath: string | null = null;
  private expectedId?: string;
  private lastOffset: number = 0;
  private cachedResult: RolloutParseResult | null = null;
  private backlogSince: number | undefined;
  private runningCalls: Map<string, ToolCall> = new Map();
  private executionState = emptyExecutionState();
  private fileVersion: FileVersion | null = null;
  private parseInFlight: Promise<RolloutParseResult | null> | null = null;

  constructor(private maxRecentCalls: number = 10, private readonly observeExtensions = false) {}

  /**
   * Set the rollout file to parse
   */
  setRolloutPath(path: string | null, expectedId?: string): void {
    if (this.rolloutPath === path && this.expectedId === expectedId) {
      return;
    }

    this.generation++;
    this.rolloutPath = path;
    this.expectedId = expectedId;
    this.resetCursor();
  }

  private resetCursor(): void {
    this.backlogSince = undefined;
    this.lastOffset = 0;
    this.cachedResult = null;
    this.runningCalls = new Map();
    this.executionState = emptyExecutionState(this.observeExtensions);
    this.fileVersion = null;
  }

  /**
   * Parse the rollout file, reading only new content since last parse
   */
  async parse(): Promise<RolloutParseResult | null> {
    if (!this.rolloutPath) {
      return null;
    }
    // Several callers can be waiting on the same first batch. Recheck the
    // lock after waking so only one can advance the next committed cursor.
    while (this.parseInFlight) {
      await this.parseInFlight.catch(() => undefined);
    }
    const task = this.parseOnce();
    this.parseInFlight = task;
    try {
      return await task;
    } finally {
      if (this.parseInFlight === task) {
        this.parseInFlight = null;
      }
    }
  }

  private async parseOnce(): Promise<RolloutParseResult | null> {
    if (!this.rolloutPath) {
      return null;
    }

    const generation = this.generation;
    const rolloutPath = this.rolloutPath;

    const version = readFileVersion(rolloutPath, this.fileVersion);
    if (generation !== this.generation) return this.cachedResult;
    if (this.fileVersion && fileWasReplaced(this.fileVersion, version)) {
      this.resetCursor();
    } else if (this.cachedResult && this.fileVersion &&
      sameFileVersion(this.fileVersion, version) && !this.cachedResult.hasMore) {
      // Fleet can close a question without appending anything to the rollout.
      if (this.cachedResult.pendingQuestionCount) {
        const count = reconcilePendingQuestions(this.executionState.questions, this.cachedResult.session);
        if (count !== this.cachedResult.pendingQuestionCount) {
          this.cachedResult = { ...this.cachedResult, pendingQuestionCount: count };
        }
      }
      return this.cachedResult;
    }

    if (generation !== this.generation) return this.cachedResult;
    const stagedCalls = new Map(Array.from(this.runningCalls, ([id,call]) => [id,{...call}]));
    const { result, newOffset, runningCalls, wasTruncated, executionState } = await parseRolloutFile(
      rolloutPath,
      this.lastOffset,
      this.maxRecentCalls,
      stagedCalls,
      this.cachedResult,
      { ...this.executionState, commandFailures: new Map(this.executionState.commandFailures),
        receipts: this.executionState.receipts && new Map(this.executionState.receipts),
        observed: this.executionState.observed && {
          ...this.executionState.observed,
          servers: new Set(this.executionState.observed.servers),
          skills: new Set(this.executionState.observed.skills),
        },
        turn: this.executionState.turn && { ...this.executionState.turn },
        timeline: this.executionState.timeline && new ToolTimeline(this.executionState.timeline.startedAtMs, this.executionState.timeline),
        failures: [...this.executionState.failures],
        plans: new PendingPlans(this.executionState.plans),
        questions: new PendingQuestions(this.executionState.questions) }
    );

    if (generation !== this.generation) return this.cachedResult;

    const afterRead = readFileVersion(rolloutPath, version);
    if (generation !== this.generation) return this.cachedResult;
    if (fileWasReplaced(version, afterRead)) {
      // A rotation during an asynchronous read must never publish mixed state.
      this.generation++;
      this.resetCursor();
      throw new RolloutIdentityError('Rollout changed identity while being read; retrying.');
    }
    // A new or truncated file has no identity until its first committed
    // line. Publish an empty, pending result; never reuse the old session.
    if (this.expectedId !== undefined && newOffset > 0 && result.session?.id !== this.expectedId) {
      this.generation++;
      this.resetCursor();
      throw new RolloutIdentityError();
    }
    this.fileVersion = version;

    this.lastOffset = newOffset;
    this.runningCalls = runningCalls;
    this.executionState = executionState;

    if (wasTruncated) {
      this.cachedResult = null;
    }

    if (this.cachedResult) {
      // Merge compact tracking: accumulate each record kind separately, then
      // derive the displayed count as their max (paired records would double
      // the count if summed).
      result.compactTopLevelCount += this.cachedResult.compactTopLevelCount;
      result.compactEventCount += this.cachedResult.compactEventCount;
      result.compactCount = Math.max(
        result.compactTopLevelCount,
        result.compactEventCount
      );
      if (!result.lastCompactTime && this.cachedResult.lastCompactTime) {
        result.lastCompactTime = this.cachedResult.lastCompactTime;
      }

      result.tokenUsage = mergeTokenUsage(this.cachedResult.tokenUsage, result.tokenUsage);

      // Plans, limits and lifecycle snapshots are state, not per-batch events.
      // Preserve the previous value until a later record explicitly supersedes it.
      result.planProgress ??= this.cachedResult.planProgress;
      if (!result.rateLimits && this.cachedResult.rateLimits) {
        // Carry the observation time with the snapshot; a limits value whose
        // timestamp came from a different record cannot be compared for
        // freshness against another session's.
        result.rateLimits = this.cachedResult.rateLimits;
        result.rateLimitsAt = this.cachedResult.rateLimitsAt;
      }
      result.turnActivity ??= this.cachedResult.turnActivity;

      // Sticky: a bounded first read keeps every later incremental result
      // honest about its lower-bound counters.
      result.partialHistory ||= this.cachedResult.partialHistory;
      // Completeness only survives if every earlier pass was also complete: a
      // malformed line seen an hour ago could have been the state record this
      // pass did not find.
      result.runtimeStateComplete &&= this.cachedResult.runtimeStateComplete;

      result.lastToolActivityTime ??=
        this.cachedResult.lastToolActivityTime;
      result.lastAssistantMessageTime ??=
        this.cachedResult.lastAssistantMessageTime;
      result.lastEventTime ??= this.cachedResult.lastEventTime;

      mergeCounters(
        result.protocolHealth.unknownTopLevelTypes,
        this.cachedResult.protocolHealth.unknownTopLevelTypes
      );
      mergeCounters(
        result.protocolHealth.unknownResponseTypes,
        this.cachedResult.protocolHealth.unknownResponseTypes
      );
      mergeCounters(
        result.protocolHealth.unknownEventTypes,
        this.cachedResult.protocolHealth.unknownEventTypes
      );
      result.protocolHealth.malformedLines +=
        this.cachedResult.protocolHealth.malformedLines;
    }

    this.backlogSince = result.pendingBytes
      ? (this.cachedResult?.pendingBytes && this.backlogSince !== undefined ? this.backlogSince : Date.now())
      : undefined;
    this.cachedResult = result;
    return result;
  }

  /**
   * Force a full re-parse from the beginning
   */
  async fullParse(): Promise<RolloutParseResult | null> {
    this.generation++;
    this.resetCursor();
    return this.parse();
  }

  /**
   * Get the current cached result without re-parsing
   */
  getDiagnostics() {
    const pendingBytes = this.cachedResult?.pendingBytes ?? 0;
    const backlogMs = pendingBytes && this.backlogSince !== undefined ? Math.max(0, Date.now() - this.backlogSince) : 0;
    return { path: this.rolloutPath, offset: this.lastOffset, pendingBytes, backlogMs, generation: this.generation };
  }

  getCached(): RolloutParseResult | null {
    return this.cachedResult;
  }
}
