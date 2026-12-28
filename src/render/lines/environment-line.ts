/**
 * Environment Line Renderer
 * Renders Codex-specific module status:
 * Format: 2 configs | 3 extensions | N skills | M hooks | Approval: policy | Fast: on
 */

import type { HudData } from '../../types.js';
import { runtimePermissions } from '../../utils/runtime-permissions.js';
import { text } from '../locale.js';
import {
  theme,
  colors,
  inlineSeparator,
  sanitizeTerminalText,
  visualLength,
} from '../colors.js';
import {
  getApprovalPolicyDisplay,
  getFastModeDisplay,
  getMcpServerCount,
} from '../../collectors/codex-config.js';

interface EnvironmentOptions {
  compact?: boolean;
  badgeInHeading?: boolean;
}

const approvalLabels = new Map([
  ['granular', '细粒度'], ['ask for approval', '请求审批'], ['ask', '询问'],
  ['on failure', '失败时询问'], ['approve for me', '自动审批'], ['unknown', '未知'],
]);

export function fullAccessBadge(): string {
  return theme.info(text('[FULL ACCESS]', '[完全访问]'));
}

/** Pack complete cells in priority order so wrapped details never start
 * with half a permission value. The heading uses just the first row. */
export function renderEnvironmentLine(
  data: HudData, width = Infinity, options: EnvironmentOptions = {}
): string | null {
  return packEnvironmentRows(environmentCells(data, options), width)[0] ?? null;
}

export function renderEnvironmentRows(
  data: HudData, width: number, options: EnvironmentOptions = {}
): string[] {
  // In the details panel an overlong policy name must not hide later
  // inventory rows. Use the short permission labels only if needed.
  return packEnvironmentRows(environmentCells(data, options, width), width);
}

function packEnvironmentRows(cells: string[], width: number): string[] {
  const separator = inlineSeparator();
  const rows: string[] = [];
  let line = '';
  for (const part of cells) {
    if (visualLength(part) > width) break;
    const candidate = line ? line + separator + part : part;
    if (visualLength(candidate) <= width) {
      line = candidate;
    } else {
      rows.push(line);
      line = part;
    }
  }
  if (line) rows.push(line);
  return rows;
}

function environmentCells(data: HudData, options: EnvironmentOptions, width = Infinity): string[] {
  // Only rollout state or explicit launch flags establish effective permissions.
  // A complete argv with no overrides says nothing about project trust,
  // profiles, managed defaults or system config. Global config is inventory.
  const partialRuntime = data.partialHistory === true && data.runtimeStateComplete !== true;
  const { sandboxMode: sandbox, approvalPolicy } = runtimePermissions(data);
  const fullAccess = sandbox === 'danger-full-access';
  const badgePart = fullAccess && !options.badgeInHeading ? fullAccessBadge() : null;

  // Approval and sandbox are security state, so they must survive before
  // inventory counts on narrow panes. The badge already states the whole
  // permission mode, though: repeating it as "Approval: full access |
  // Sandbox: off" was three spellings of one fact, so cells whose value the
  // badge implies are dropped and only a diverging approval policy remains
  // visible.
  const approvalUncertain =
    approvalPolicy === undefined || (approvalPolicy === 'never' && sandbox === undefined);
  const shortApproval = options.compact || width < visualLength(text('Approval: ask for approval', '审批 请求审批'));
  const approvalDisplay = approvalUncertain
    ? '?'
    : shortApproval && (approvalPolicy === 'on-request' || approvalPolicy === 'untrusted') ? 'ask'
    : shortApproval && approvalPolicy === 'on-failure' ? 'on failure'
    : getApprovalPolicyDisplay({}, {
        approvalPolicy,
        sandboxMode: sandbox,
      });
  const approvalPart =
    !fullAccess || approvalDisplay !== 'full access'
      ? colors.dim(text('Approval: ', '审批 ')) + theme.value(text(approvalDisplay, approvalLabels.get(approvalDisplay) ?? approvalDisplay))
      : null;

  const sandboxLabel = text('Sandbox: ', '沙箱 ');
  const sandboxPart = !fullAccess && !options.badgeInHeading
    ? sandbox !== undefined && (options.compact || visualLength(sandboxLabel + sandbox) > width)
      ? theme.info(`[${sanitizeTerminalText(sandbox)}]`)
      : colors.dim(sandboxLabel) + (sandbox === undefined ? colors.dim('?') : theme.value(sanitizeTerminalText(sandbox)))
    : null;

  // The default state carries no signal, and since 0.149 the Codex footer two
  // rows above already states `Fast off`; the cell is omitted rather than
  // dimmed. `Fast: on` and the hedged `Fast: ?` still render.
  const runtimeServiceTier = data.session?.serviceTier;
  const fastUnknown = partialRuntime && runtimeServiceTier === undefined;
  const fastDisplay = fastUnknown
    ? 'Fast: ?'
    : getFastModeDisplay(data.config, {
        serviceTier: runtimeServiceTier,
      });
  const fastPart = fastUnknown
    ? colors.dim(text(fastDisplay, '快速模式 ?'))
    : fastDisplay === 'Fast: off'
      ? null
      : theme.value(text(fastDisplay, '快速模式已开启'));

  // A native snapshot already names the effective tier and permissions.
  // Keep explicit permission evidence (especially FULL ACCESS), omit guesses.
  const native = data.panelIdentity === 'native';
  const details = [badgePart, native && approvalUncertain ? null : approvalPart,
    native && sandbox === undefined ? null : sandboxPart,
    native || (data.panelIdentity && runtimeServiceTier === undefined) ? null : fastPart]
    .filter((part): part is string => Boolean(part));
  if (options.compact) return details;

  const mcpCount =
    data.project.mcpCount || getMcpServerCount(data.config);
  if (mcpCount > 0) {
    details.push(
      colors.dim(text('MCP configured: ', '已配置 MCP ')) + theme.value(`${mcpCount}`)
    );
  }
  if (data.project.skillsCount > 0 || (data.project.installedSkillsCount ?? 0) > 0) {
    details.push(
      colors.dim(text('Skills enabled: ', '已启用技能 ')) +
        theme.value(data.project.installedSkillsCount === undefined ? `${data.project.skillsCount}` : `${data.project.skillsCount}/${data.project.installedSkillsCount}`)
    );
  }
  if (
    process.env.CODEX_HUD_SHOW_OTHER_AGENT_SKILLS === '1' &&
    (data.project.otherAgentSkillsCount ?? 0) > 0
  ) {
    details.push(
      colors.dim(text('Other-agent skills: ', '其他代理的技能 ')) +
        theme.info(`${data.project.otherAgentSkillsCount}`)
    );
  }
  if (data.project.hooksCount > 0) {
    details.push(
      colors.dim(text('Hooks: ', '钩子 ')) + theme.value(`${data.project.hooksCount}`)
    );
  }
  if (data.project.agentsMdCount > 0) {
    details.push(
      colors.dim('AGENTS.md: ') +
        theme.success(`${data.project.agentsMdCount}`)
    );
  }

  const configSources =
    (data.project.globalConfigActive ? 1 : 0) +
    data.project.configsCount;
  if (configSources > 0) {
    const sourceLabel = [
      data.project.globalConfigActive ? text('global', '全局') : '',
      data.project.configsCount > 0
        ? text(`${data.project.configsCount} project`, `${data.project.configsCount} 个项目配置`)
        : '',
    ].filter(Boolean).join('+');
    details.push(colors.dim(text('Config: ', '配置 ') + sourceLabel));
  }
  if (data.project.rulesCount > 0) {
    details.push(
      colors.dim(text('Rules: ', '规则 ')) + theme.info(`${data.project.rulesCount}`)
    );
  }

  return details;
}
