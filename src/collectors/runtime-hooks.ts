/**
 * Extract Codex hook config overrides from live process command lines.
 *
 * `ps` does not preserve argv boundaries, so extraction is deliberately
 * conservative: only Codex processes and `-c/--config hooks.<event>=...`
 * values are considered. TOML quote/bracket tracking keeps hook commands that
 * contain spaces or flag-like text inside one override.
 */

import * as TOML from '@iarna/toml';
import { readApprovalPolicy, type ApprovalPolicy } from '../protocol/approval-policy.js';

const CODEX_BINARY_PATTERN = String.raw`(?:[^"\s]*/)?codex(?:\.exe)?`;
const NODE_BINARY_PATTERN = String.raw`(?:[^"\s]*/)?node(?:\.exe)?`;
const CODEX_SCRIPT_PATTERN = String.raw`(?:[^"\s]*/)?codex(?:\.(?:js|mjs|cjs))?`;
const CODEX_COMMAND = new RegExp(`^\\s*${CODEX_BINARY_PATTERN}(?=\\s|$)`);
const CODEX_NODE_COMMAND = new RegExp(`^\\s*${NODE_BINARY_PATTERN}\\s+${CODEX_SCRIPT_PATTERN}(?=\\s|$)`);

function codexArgumentsStart(command: string): number | null {
  return (CODEX_COMMAND.exec(command) ?? CODEX_NODE_COMMAND.exec(command))?.[0].length ?? null;
}

function scanArgumentEnd(input: string, start: number): number {
  let braceDepth = 0;
  let bracketDepth = 0;
  let quote: "'" | '"' | null = null;
  let tripleQuoted = false;
  let escaped = false;
  let sawValue = false;

  for (let index = start; index < input.length; index++) {
    const character = input[index];

    if (quote) {
      if (quote === '"' && !tripleQuoted && escaped) {
        escaped = false;
        continue;
      }
      if (quote === '"' && character === '\\' && !tripleQuoted) {
        escaped = true;
        continue;
      }

      if (tripleQuoted) {
        if (input.startsWith(quote.repeat(3), index)) {
          quote = null;
          tripleQuoted = false;
          index += 2;
        }
      } else if (character === quote) {
        quote = null;
      }
      continue;
    }

    if (input.startsWith("'''", index) || input.startsWith('"""', index)) {
      quote = input[index] as "'" | '"';
      tripleQuoted = true;
      sawValue = true;
      index += 2;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      sawValue = true;
      continue;
    }

    if (character === '[') {
      bracketDepth++;
      sawValue = true;
      continue;
    }
    if (character === '{') {
      braceDepth++;
      sawValue = true;
      continue;
    }
    if (character === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      sawValue = true;
      continue;
    }
    if (character === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      sawValue = true;
      continue;
    }

    if (/\s/.test(character) && sawValue && bracketDepth === 0 && braceDepth === 0) {
      return index;
    }
    if (!/\s/.test(character)) {
      sawValue = true;
    }
  }

  return input.length;
}

interface CommandHookOverrides {
  overrides: string[];
  hooksEnabledDirective: boolean | null;
}

interface ProcessArgument {
  value: string;
  end: number;
}

function readProcessArgument(command: string, start: number): ProcessArgument | null {
  let argumentStart = start;
  while (argumentStart < command.length && /\s/.test(command[argumentStart])) {
    argumentStart++;
  }
  if (argumentStart >= command.length) {
    return null;
  }

  // ps prints a TOML override as one string without the shell's outer quotes.
  // Keep whitespace around its equals sign with the value.
  const assignment = /^(?:(?:-c|--config)=)?(?:approval_policy(?:\.[\w-]+)*|sandbox_mode)\s*=\s*/.exec(command.slice(argumentStart));
  const end = scanArgumentEnd(command, argumentStart + (assignment?.[0].length ?? 0));
  return {
    value: command.slice(argumentStart, end),
    end,
  };
}

const globalValueOptions = new Set([
  '-m', '--model', '-p', '--profile', '-C', '--cd', '--remote', '--remote-auth-token-env',
  '-i', '--image', '--local-provider', '--add-dir', '-a', '--ask-for-approval', '-s', '--sandbox',
  '--env', '--output-last-message', '-c', '--config', '--enable', '--disable',
]);
const appServerValueOptions = new Set([
  '--listen', '--startup-client-info', '--cloud-skills-snapshot', '--code-mode-host',
  '--ws-auth', '--ws-token-file', '--ws-token-sha256', '--ws-shared-secret-file',
  '--ws-issuer', '--ws-audience', '--ws-max-clock-skew-seconds',
]);

function isHookOverride(value: string): boolean {
  return /^hooks\.[A-Za-z][A-Za-z0-9_-]*\s*=/.test(value);
}

function extractCommandHookOverrides(
  command: string,
  argumentsStart: number
): CommandHookOverrides {
  const overrides: string[] = [];
  let hooksEnabledDirective: boolean | null = null;
  let position = argumentsStart;

  while (position < command.length) {
    const argument = readProcessArgument(command, position);
    if (!argument) {
      break;
    }
    position = argument.end;

    if (argument.value === '--') {
      break;
    }

    if (argument.value === '-c' || argument.value === '--config') {
      const valueArgument = readProcessArgument(command, position);
      if (!valueArgument) {
        break;
      }
      position = valueArgument.end;
      if (isHookOverride(valueArgument.value)) {
        overrides.push(valueArgument.value);
      }
      continue;
    }

    const inlineConfig = /^(?:-c|--config)=(.*)$/.exec(argument.value);
    if (inlineConfig) {
      if (isHookOverride(inlineConfig[1])) {
        overrides.push(inlineConfig[1]);
      }
      continue;
    }

    if (argument.value === '--enable' || argument.value === '--disable') {
      const valueArgument = readProcessArgument(command, position);
      if (!valueArgument) {
        break;
      }
      position = valueArgument.end;
      if (valueArgument.value === 'hooks') {
        hooksEnabledDirective = argument.value === '--enable';
      }
      continue;
    }

    const inlineDirective = /^--(enable|disable)=hooks$/.exec(argument.value);
    if (inlineDirective) {
      hooksEnabledDirective = inlineDirective[1] === 'enable';
      continue;
    }

    if (globalValueOptions.has(argument.value)) {
      const valueArgument = readProcessArgument(command, position);
      if (!valueArgument) {
        break;
      }
      position = valueArgument.end;
      continue;
    }

    if (argument.value.startsWith('-')) {
      continue;
    }

    // First bare argument is a subcommand or interactive prompt. Global hook
    // config overrides are expected before it; prompt text must not be parsed.
    break;
  }

  return { overrides, hooksEnabledDirective };
}

/**
 * Whether a `ps` command line is a Codex invocation — either the binary or
 * the `node .../bin/codex` script form. Calibrated live: on this machine
 * Codex runs as `node /Users/.../bin/codex`, a grandchild of the pane shell,
 * so tmux's `pane_current_command` reads "zsh" for the whole session and only
 * a process-tree walk with this matcher can tell alive from exited.
 */
export function isCodexProcessCommand(command: string): boolean {
  return codexArgumentsStart(command) !== null;
}

/** Parse option positions before looking for a subcommand. ps also contains prompt text. */
export function readCodexInvocation(command: string): {
  subcommand: string | null; managedDaemon: boolean; resumeId?: string | null
} | null {
  const start = codexArgumentsStart(command);
  if (start === null) return null;
  let position = start;
  let subcommand: string | null = null;
  let managedDaemon = false;
  for (let arg; (arg = readProcessArgument(command, position));) {
    position = arg.end;
    if (arg.value === '--') break;
    if (subcommand === null && ['-h', '--help', '-V', '--version'].includes(arg.value)) {
      subcommand = 'help';
      break;
    }
    if (!arg.value.startsWith('-')) {
      if (subcommand !== null) break;
      subcommand = arg.value;
      if (subcommand === 'resume') {
        let next = readProcessArgument(command, position);
        const id = next?.value;
        if (id && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(id)) {
          return { subcommand, managedDaemon, resumeId: id };
        }
        // Only an unambiguous picker invocation can omit the target UUID.
        while (next && ['--last', '--all', '--include-non-interactive'].includes(next.value)) {
          next = readProcessArgument(command, next.end);
        }
        if (!next) return { subcommand, managedDaemon, resumeId: null };
      }
      if (subcommand !== 'app-server') break;
    } else if (globalValueOptions.has(arg.value) || (subcommand === 'app-server' && appServerValueOptions.has(arg.value))) {
      const value = readProcessArgument(command, position);
      if (!value) break;
      position = value.end;
    } else if (subcommand === 'app-server' && arg.value === '--managed-daemon') {
      managedDaemon = true;
    }
  }
  return { subcommand, managedDaemon };
}

export interface CodexRuntimeHookState {
  overrides: string[];
  enabled: boolean | null;
}

/**
 * Return the effective runtime feature state and unique
 * `hooks.<event>=...` overrides from the current Codex process tree. Hook
 * commands are never executed or rendered.
 */
export function extractCodexRuntimeHookState(
  commands: readonly string[]
): CodexRuntimeHookState {
  const overrides = new Set<string>();
  let sawEnabled = false;
  let sawDisabled = false;

  for (const command of commands) {
    const argumentsStart = codexArgumentsStart(command);
    if (argumentsStart === null) {
      continue;
    }

    const extracted = extractCommandHookOverrides(command, argumentsStart);
    if (extracted.hooksEnabledDirective === false) {
      sawDisabled = true;
      continue;
    }
    if (extracted.hooksEnabledDirective === true) {
      sawEnabled = true;
    }
    for (const override of extracted.overrides) {
      overrides.add(override);
    }
  }

  return {
    overrides: [...overrides].sort(),
    enabled: sawEnabled ? true : sawDisabled ? false : null,
  };
}

export function extractCodexRuntimeHookOverrides(commands: readonly string[]): string[] {
  return extractCodexRuntimeHookState(commands).overrides;
}

/**
 * Approval/sandbox stated on a Codex invocation itself. CLI flags override
 * the config file, and in the 0.149 lazy world a session can sit at the
 * prompt for hours with no rollout — measured live: a `--yolo` pane whose HUD
 * read `Approval: ask for approval | Sandbox: workspace-write` off config,
 * the exact opposite of what the process would do.
 */
export interface CodexCliPolicy {
  approvalPolicy?: ApprovalPolicy;
  sandboxMode?: string;
  /**
   * True when the walk consumed every argument to the end of the command
   * line without meeting a bare argument or a profile selection: the argv
   * then provably carries no policy override beyond the fields above, so
   * with both fields unset the config file is what the process actually
   * runs. `ps` loses argv boundaries, so any early stop — a prompt, a
   * subcommand, a half-typed pair — leaves this unset and the caller stays
   * uncertain. A profile clears it because a profile swaps in config values
   * this parser does not resolve.
   */
  exhaustive?: boolean;
}

// Only vocabulary Codex itself accepts may reach the security cells: a
// mis-parsed token must degrade to "unknown", never to a wrong claim.
const SANDBOX_MODE_VALUES = new Set([
  'read-only',
  'workspace-write',
  'danger-full-access',
]);

/** `-c key="value"` carries TOML quoting inside the argument. */
function tomlStringValue(raw: string): string {
  const trimmed = raw.trim();
  const quoted = /^(['"])(.*)\1$/.exec(trimmed);
  return quoted ? quoted[2] : trimmed;
}

/** Returns whether the value was recognized and assigned. */
function assignPolicyValue(
  policy: CodexCliPolicy,
  kind: 'approval' | 'sandbox',
  value: unknown
): boolean {
  if (typeof value === 'string') value = tomlStringValue(value);
  if (kind === 'approval') {
    const approval = readApprovalPolicy(value);
    if (approval !== undefined && approval !== 'unknown') {
      policy.approvalPolicy = approval;
      return true;
    }
    delete policy.approvalPolicy;
    return false;
  }
  if (typeof value === 'string' && SANDBOX_MODE_VALUES.has(value)) {
    policy.sandboxMode = value;
    return true;
  }
  delete policy.sandboxMode;
  return false;
}

/**
 * Returns false only when the override names a policy key whose value was
 * not recognized — a policy override stood in the argv that this parser
 * could not interpret, which forfeits any claim about the effective policy.
 */
function assignConfigOverride(
  policy: CodexCliPolicy,
  override: string
): boolean {
  const match = /^(approval_policy(?:\.[\w-]+)*|sandbox_mode)\s*=\s*([\s\S]*)$/.exec(override);
  if (!match) {
    return true;
  }
  if (match[1] === 'sandbox_mode') return assignPolicyValue(policy, 'sandbox', match[2]);
  let value: unknown = match[2];
  if (match[1] !== 'approval_policy' || match[2].trimStart().startsWith('{')) {
    try { value = TOML.parse(override).approval_policy; }
    catch { value = undefined; }
  }
  return assignPolicyValue(policy, 'approval', value);
}

/**
 * Extract the approval/sandbox flags from one Codex process command line.
 * Later flags override earlier ones, matching the CLI. The walk stops at the
 * first bare argument for the same reason the hook walk does: `ps` loses argv
 * boundaries, and prompt text mentioning a flag must never be read as one —
 * a resume invocation with flags after the subcommand therefore reads as
 * "unknown" rather than risking a wrong security claim.
 */
export function extractCodexCliPolicy(command: string): CodexCliPolicy {
  const policy: CodexCliPolicy = {};
  const argumentsStart = codexArgumentsStart(command);
  if (argumentsStart === null) {
    return policy;
  }

  let position = argumentsStart;
  let stoppedEarly = false;
  let sawProfile = false;
  let sawUnparsedPolicy = false;
  while (position < command.length) {
    const argument = readProcessArgument(command, position);
    if (!argument) {
      break;
    }
    position = argument.end;
    const value = argument.value;

    if (value === '--') {
      stoppedEarly = true;
      break;
    }

    if (
      value === '--yolo' ||
      value === '--dangerously-bypass-approvals-and-sandbox'
    ) {
      policy.approvalPolicy = 'never';
      policy.sandboxMode = 'danger-full-access';
      continue;
    }
    if (value === '--full-auto') {
      policy.approvalPolicy = 'on-failure';
      policy.sandboxMode = 'workspace-write';
      continue;
    }

    if (value === '-a' || value === '--ask-for-approval') {
      const valueArgument = readProcessArgument(command, position);
      if (!valueArgument) {
        stoppedEarly = true;
        break;
      }
      position = valueArgument.end;
      if (!assignPolicyValue(policy, 'approval', valueArgument.value)) {
        sawUnparsedPolicy = true;
      }
      continue;
    }
    if (value === '-s' || value === '--sandbox') {
      const valueArgument = readProcessArgument(command, position);
      if (!valueArgument) {
        stoppedEarly = true;
        break;
      }
      position = valueArgument.end;
      if (!assignPolicyValue(policy, 'sandbox', valueArgument.value)) {
        sawUnparsedPolicy = true;
      }
      continue;
    }
    const inlineFlag = /^(--ask-for-approval|--sandbox)=(.*)$/.exec(value);
    if (inlineFlag) {
      if (
        !assignPolicyValue(
          policy,
          inlineFlag[1] === '--ask-for-approval' ? 'approval' : 'sandbox',
          inlineFlag[2]
        )
      ) {
        sawUnparsedPolicy = true;
      }
      continue;
    }

    if (value === '-c' || value === '--config') {
      const valueArgument = readProcessArgument(command, position);
      if (!valueArgument) {
        stoppedEarly = true;
        break;
      }
      position = valueArgument.end;
      if (/^profile\s*=/.test(valueArgument.value)) {
        sawProfile = true;
      }
      if (!assignConfigOverride(policy, valueArgument.value)) {
        sawUnparsedPolicy = true;
      }
      continue;
    }
    const inlineConfig = /^(?:-c|--config)=(.*)$/.exec(value);
    if (inlineConfig) {
      if (/^profile\s*=/.test(inlineConfig[1])) {
        sawProfile = true;
      }
      if (!assignConfigOverride(policy, inlineConfig[1])) {
        sawUnparsedPolicy = true;
      }
      continue;
    }

    // A profile swaps in config values this parser does not resolve, so a
    // selected profile forfeits the exhaustive claim while the flags around
    // it still parse.
    if (value === '-p' || value === '--profile') {
      sawProfile = true;
      const valueArgument = readProcessArgument(command, position);
      if (!valueArgument) {
        stoppedEarly = true;
        break;
      }
      position = valueArgument.end;
      continue;
    }
    if (/^(?:-p|--profile)=/.test(value)) {
      sawProfile = true;
      continue;
    }

    if (globalValueOptions.has(value)) {
      const valueArgument = readProcessArgument(command, position);
      if (!valueArgument) {
        stoppedEarly = true;
        break;
      }
      position = valueArgument.end;
      continue;
    }
    if (value.startsWith('-')) {
      continue;
    }
    stoppedEarly = true;
    break;
  }

  if (!stoppedEarly && !sawProfile && !sawUnparsedPolicy) {
    policy.exhaustive = true;
  }
  return policy;
}
