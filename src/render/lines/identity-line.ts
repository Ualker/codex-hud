/**
 * Identity Line Renderer
 * Renders: [Model] █████░░░░░ 45%
 * Model name with context usage bar
 */

import type { HudData, ContextUsage, LayoutConfig } from '../../types.js';
import { theme, colors, contextBar, usagePressure, getContextColor, icons, sanitizeTerminalText, truncate, truncateAnsi, visualLength } from '../colors.js';
import { getModelDisplayName } from '../../collectors/codex-config.js';
import { buildContextUsage } from '../../context-usage.js';
import { text } from '../locale.js';

export function renderContextUsed(percent: number, compact = false): string {
  const amount = Math.max(0, Math.min(100, Math.round(percent)));
  const label = compact ? text(`C${amount}%`, `用${amount}%`) : text(`${amount}% used`, `已用 ${amount}%`);
  return getContextColor(amount)(label);
}

/**
 * Format token count for display (e.g., 12500 -> "12.5K")
 */
function formatTokenCount(count: number): string {
  if (count >= 1000000) {
    return `${(count / 1000000).toFixed(1)}M`;
  }
  if (count >= 1000) {
    return `${(count / 1000).toFixed(1)}K`;
  }
  return count.toString();
}

/**
 * Render context breakdown (shown at high context pressure)
 * Format: (in: 135K, cache: 2K, ↻2)
 */
function renderContextBreakdown(context: ContextUsage): string {
  const parts: string[] = [];
  
  if (context.inputTokens > 0) {
    parts.push(text('in: ', '输入 ') + formatTokenCount(context.inputTokens));
  }
  if (context.cachedTokens > 0) {
    parts.push(text('cache: ', '缓存 ') + formatTokenCount(context.cachedTokens));
  }
  // Show compact count if any compactions occurred
  if (context.compactCount && context.compactCount > 0) {
    parts.push(`${icons.refresh}${context.compactCount}`);
  }
  
  return parts.length > 0 ? ` (${parts.join(', ')})` : '';
}

/**
 * Render the identity line
 * Format: [Model] █████░░░░░ 45%
 */
export function renderIdentityLine(
  data: HudData,
  layout: LayoutConfig,
  options: { maxWidth?: number; showContext?: boolean; framed?: boolean } = {}
): string {
  const parts: string[] = [];

  // Model name in brackets. "default" is a true statement only once the config
  // has been read and found to set no model; before the first collection it is
  // a guess that happens to look like a real model name. The provisional frame
  // painted at startup is on screen for ~200ms of every launch and every
  // --reload, and it used to assert "[default]" there.
  //
  // Keyed on "has ever loaded" rather than the status word: a collector that
  // errored before its first success has no config either, while one that
  // errors later still holds the last good snapshot.
  const configHealth = data.collectorHealth?.environment;
  const configKnown =
    configHealth === undefined || configHealth.lastSuccessAt !== undefined;
  // A clean state scan makes a bounded history complete for runtime facts;
  // see environment-line.ts for the reasoning.
  const partialRuntime =
    data.partialHistory === true && data.runtimeStateComplete !== true;
  const runtimeModel = data.session?.model;
  const modelUnknown = partialRuntime && runtimeModel === undefined;
  const modelName = modelUnknown
    ? '?'
    : runtimeModel ?? (data.config.model ? getModelDisplayName(data.config) : text('default', '默认'));
  const runtimeReasoningEffort = data.session?.reasoningEffort;
  const reasoningUnknown =
    partialRuntime && runtimeModel !== undefined && runtimeReasoningEffort === undefined;
  const reasoningEffort =
    runtimeReasoningEffort ??
    (partialRuntime || data.panelIdentity ? undefined : data.config.model_reasoning_effort);
  const showReasoningEffort = Boolean(
    !modelUnknown &&
    (runtimeModel ?? data.config.model) &&
    (reasoningEffort || reasoningUnknown)
  );
  // Same marker the truncation helpers use for "there is more than this".
  const identityName = modelUnknown
    ? '?'
    : data.session?.model === undefined && !configKnown
    ? '…'
    : sanitizeTerminalText(
        showReasoningEffort
          ? `${modelName} ${reasoningEffort ?? '?'}`
          : modelName
      ) || text('default', '默认');
  let contextDisplay = '';

  // Expanded mode has a separate token line. Keep the complete percentage
  // ahead of the gauge and the optional breakdown on a compact identity row.
  const maxWidth = options.maxWidth;
  const showContext = options.showContext !== false;
  const ctx = showContext ? data.contextUsage ?? buildContextUsage(data.tokenUsage, undefined, undefined) : undefined;
  if (ctx) {
    const room = maxWidth ?? Infinity;
    const percentStr = renderContextUsed(ctx.percent);
    const barWidth = Math.min(layout.barWidth ?? 10, room - visualLength(percentStr) - 1);
    contextDisplay = visualLength(percentStr) <= room ? percentStr : renderContextUsed(ctx.percent, true);
    if (barWidth >= 2) contextDisplay = contextBar(ctx.percent, barWidth) + ' ' + contextDisplay;
    if (layout.showContextBreakdown && usagePressure(ctx.percent) === 'danger') {
      const breakdown = renderContextBreakdown(ctx);
      if (visualLength(contextDisplay + breakdown) <= room) contextDisplay += colors.dim(breakdown);
    }
  } else if (showContext && data.tokenUsage?.total_token_usage) {
    // Older logs may have only cumulative spend, even when they name the window.
    const total = data.tokenUsage.total_token_usage.total_tokens;
    if (total != null) contextDisplay = colors.dim(text('Total: ', '合计 ') + formatTokenCount(total));
  }

  // A profile or a per-launch override may differ from config.toml. Never
  // repeat a prior rollout's model alongside the native thread snapshot.
  if (data.panelIdentity === 'native' || (data.panelIdentity === 'session' && !runtimeModel)) {
    return maxWidth ? truncateAnsi(contextDisplay, maxWidth) : contextDisplay;
  }
  const framed = options.framed !== false;
  const modelOverhead = framed ? 2 : 0;
  const formatModel = (name: string): string => framed
    ? theme.modelBracket('[') + theme.model(name) + theme.modelBracket(']')
    : theme.model(name);
  let modelDisplay = formatModel(identityName);
  if (maxWidth && maxWidth > 0) {
    const contextLen = contextDisplay ? visualLength(contextDisplay) + 1 : 0;
    const availableForModel = Math.max(0, maxWidth - contextLen);
    if (availableForModel <= modelOverhead && contextDisplay) {
      return truncateAnsi(contextDisplay, maxWidth);
    }
    if (availableForModel > modelOverhead) {
      const maxModelLen = Math.max(1, availableForModel - modelOverhead);
      const trimmedModel = truncate(identityName, maxModelLen, '…');
      modelDisplay = formatModel(trimmedModel);
    }
  }

  parts.push(modelDisplay);
  if (contextDisplay) {
    parts.push(contextDisplay);
  }
  
  const line = parts.join(' ');
  return maxWidth ? truncateAnsi(line, maxWidth) : line;
}
