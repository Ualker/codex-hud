/**
 * Derive a short, privacy-preserving display head from a shell command.
 *
 * The head keeps only program names, one known subcommand or script
 * basename, and the operators joining pipeline segments — never flags,
 * paths, or argument values — so it is safe to show in the default
 * `targets` tool-details mode.
 */

import { redactedPrefix } from './display-text.js';

const WRAPPER_COMMANDS = new Set([
  'sudo',
  'doas',
  'env',
  'time',
  'nohup',
  'nice',
  'stdbuf',
  'command',
]);

const SUBCOMMAND_TOOLS = new Set([
  'git',
  'npm',
  'pnpm',
  'yarn',
  'bun',
  'deno',
  'cargo',
  'docker',
  'podman',
  'kubectl',
  'pip',
  'pip3',
  'uv',
  'uvx',
  'npx',
  'go',
  'gh',
  'brew',
  'apt',
  'apt-get',
  'yum',
  'dnf',
  'conda',
  'make',
  'tmux',
  'systemctl',
]);

const SCRIPT_INTERPRETERS = new Set([
  'node',
  'python',
  'python3',
  'python2',
  'ruby',
  'perl',
]);

const SHELL_NAMES = new Set(['bash', 'sh', 'zsh', 'dash', 'fish', 'ksh']);

// These tokens describe shell grammar rather than an executable. Prefix
// keywords can share a segment with the command they guard (`if grep ...`),
// while closing/compound keywords carry no command at all.
const CONTROL_FLOW_PREFIXES = new Set([
  'if',
  'then',
  'elif',
  'else',
  'do',
  'while',
  'until',
  '!',
]);
const CONTROL_FLOW_ONLY = new Set([
  'fi',
  'done',
  'esac',
  'for',
  'select',
  'case',
  'in',
]);
const SHELL_TEST_COMMANDS = new Set(['[', '[[', 'test']);
const MULTI_SEGMENT_NOISE = new Set(['cd', 'set', 'export']);
// Builtins that never describe what a command did: `ffmpeg … ; echo ; exit`
// spent two of the three visible head slots on them (measured live).
const BUILTIN_NOISE = new Set([
  'exit',
  'true',
  'false',
  ':',
  'shift',
  'return',
  'break',
  'continue',
  'unset',
  'wait',
]);
// Output-only builtins are the action when nothing else runs (`echo done`)
// but noise beside a real program (`grep … ; echo found`).
const TRACE_NOISE = new Set(['echo', 'printf']);

const MAX_SEGMENTS = 3;
const MAX_RECURSION = 2;
const SAFE_SUBCOMMAND_PATTERN = /^[\w@.:+-]+$/;

// Only skip global options with known arity. Guessing how many arguments
// an unrecognized flag takes could expose its value as the operation name.
const GLOBAL_OPTIONS: Record<string, { flag: RegExp; value: RegExp }> = {
  git: {
    flag: /^(?:--no-pager|--paginate|--no-optional-locks|--bare|-p)$/,
    value: /^(?:-C|-c|--git-dir|--work-tree|--config-env)$/,
  },
  npm: {
    flag: /^(?:--silent|-s|--offline|--ignore-scripts|--workspaces)$/,
    value: /^(?:--prefix|--workspace|-w|--registry|--loglevel)$/,
  },
  docker: {
    flag: /^(?:--debug|-D|--tls|--tlsverify)$/,
    value: /^(?:--config|--context|-c|--host|-H|--log-level|-l)$/,
  },
};

const WRAPPER_OPTIONS: Record<string, { flag: RegExp; value: RegExp }> = {
  sudo: {
    flag: /^(?:-[A-Za-z]*[AbEHiKknPSsv]|--(?:background|bell|non-interactive|preserve-env|reset-timestamp|stdin|set-home|login|shell|validate))$/,
    value: /^(?:-u|-g|-p|-C|-D|-h|-r|-t|-T|-U|--user|--group|--prompt|--chdir|--host|--role|--type|--other-user)$/,
  },
  doas: {
    flag: /^(?:-[Lns]+)$/,
    value: /^(?:-C|-u)$/,
  },
  env: {
    flag: /^(?:-i|-0|--ignore-environment|--null|-v|--debug)$/,
    value: /^(?:-u|-C|-S|-P|--unset|--chdir|--split-string)$/,
  },
  time: {
    flag: /^(?:-p|-v|-l|--portability|--verbose)$/,
    value: /^(?:-f|-o|--format|--output)$/,
  },
  nohup: { flag: /^$/, value: /^$/ },
  nice: {
    flag: /^-\d+$/,
    value: /^(?:-n|--adjustment)$/,
  },
  stdbuf: {
    flag: /^$/,
    value: /^(?:-i|-o|-e|--input|--output|--error)$/,
  },
  command: {
    flag: /^(?:-[pvV]+)$/,
    value: /^$/,
  },
};

const TIMEOUT_OPTIONS = {
  flag: /^(?:--preserve-status|--foreground|-v|--verbose)$/,
  value: /^(?:-k|-s|--kill-after|--signal)$/,
};

const SHELL_OPTIONS = {
  flag: /^(?:-[abefhiklmnpuvxBCH]+|--(?:login|noprofile|norc|posix|restricted|verbose|interactive|noediting))$/,
  value: /^(?:-o|-O|--rcfile|--init-file)$/,
};

const PYTHON_OPTIONS = {
  flag: /^(?:-[BEIOPSUbdhiqsuv]+|--check-hash-based-pycs)$/,
  value: /^(?:-W|-X|-Q)$/,
};

const NODE_OPTIONS = {
  flag: /^(?:--(?:experimental-[\w-]+|no-[\w-]+|enable-source-maps|watch|test|trace-[\w-]+|preserve-symlinks|preserve-symlinks-main|warnings|throw-deprecation|pending-deprecation|expose-gc|frozen-intrinsics|check|-c)|-[c]+)$/,
  value: /^(?:-r|-C|--require|--import|--loader|--conditions|--env-file|--env-file-if-exists|--input-type|--max-old-space-size|--title|--redirect-warnings|--test-name-pattern)$/,
};

const RUBY_PERL_OPTIONS = {
  flag: /^(?:-[SWTcdlnsuvw]+)$/,
  value: /^(?:-I|-r|-M|-m|-F|-E|-C)$/,
};

function skipKnownOptions(
  tokens: string[],
  startIndex: number,
  options: { flag: RegExp; value: RegExp }
): { index: number; unknown: boolean } {
  let index = startIndex;
  while (index < tokens.length && tokens[index].startsWith('-')) {
    const option = tokens[index];
    if (option === '--') {
      index++;
      break;
    }
    if (options.flag.test(option)) {
      index++;
      continue;
    }
    const name = option.split('=', 1)[0];
    if (options.value.test(name)) {
      index += option.includes('=') ? 1 : 2;
      continue;
    }
    return { index, unknown: true };
  }
  return { index, unknown: false };
}

function subcommandIndex(name: string, tokens: string[], index: number): number {
  const options = GLOBAL_OPTIONS[name];
  while (options && tokens[index]?.startsWith('-')) {
    const option = tokens[index];
    if (options.flag.test(option)) index++;
    else if (options.value.test(option.split('=', 1)[0])) index += option.includes('=') ? 1 : 2;
    else break;
  }
  return index;
}

/** Split into whitespace-delimited tokens, honoring quotes and backslashes. */
function tokenize(text: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;

  for (let index = 0; index < text.length; index++) {
    const char = text[index];

    if (quote) {
      if (char === quote) {
        quote = null;
      } else if (char === '\\' && quote === '"' && index + 1 < text.length) {
        current += text[++index];
      } else {
        current += char;
      }
      continue;
    }

    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === '\\' && index + 1 < text.length) {
      current += text[++index];
      continue;
    }
    if (/\s/.test(char)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += char;
  }

  if (current) {
    tokens.push(current);
  }
  return tokens;
}

interface TopLevelSplit {
  segments: string[];
  /** separators[i] joins segments[i] and segments[i + 1]. */
  separators: string[];
}

/** Return the closing brace of a shell `name() { ... }` definition. */
function shellFunctionEnd(command: string, start: number): number | undefined {
  const match = /^(?:function\s+)?[A-Za-z_][A-Za-z0-9_]*\s*\(\s*\)\s*\{/
    .exec(command.slice(start));
  if (!match) {
    return undefined;
  }

  const openBrace = start + match[0].lastIndexOf('{');
  let depth = 1;
  let quote: "'" | '"' | '`' | null = null;
  let inComment = false;
  for (let index = openBrace + 1; index < command.length; index++) {
    const char = command[index];

    if (inComment) {
      if (char === '\n') {
        inComment = false;
      }
      continue;
    }
    if (quote) {
      if (char === '\\' && quote !== "'" && index + 1 < command.length) {
        index++;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      continue;
    }
    if (char === '#') {
      const prev = index > 0 ? command[index - 1] : '';
      if (!prev || /[\s;&|(\n]/.test(prev)) {
        inComment = true;
        continue;
      }
    }
    if (char === '\\' && index + 1 < command.length) {
      index++;
      continue;
    }
    if (char === '{') {
      depth++;
    } else if (char === '}') {
      depth--;
      if (depth === 0) {
        return index;
      }
    }
  }
  return undefined;
}

interface PendingHeredoc {
  delimiter: string;
  stripTabs: boolean;
}

/** Split on top-level `&&`, `||`, `|`, `;` while honoring quotes. */
function splitTopLevel(command: string): TopLevelSplit {
  const segments: string[] = [];
  const separators: string[] = [];
  let current = '';
  let quote: "'" | '"' | '`' | null = null;
  // Depth of `$(...)` command substitutions. Operators inside one join that
  // segment's data flow, not the top level: splitting there turned
  // `x=$(shasum … | awk …)` into segments whose "programs" were the flags
  // after the assignment prefix, and the pane showed `-a | awk ; -f`.
  let substitutionDepth = 0;
  let substitutionParenDepth = 0;
  // Heredocs announced on the current line; their bodies start at the next
  // top-level newline. Body lines are data, not commands — splitting them on
  // newlines minted fake heads (`cat <<EOF …` showed `cat ; hello ; EOF`)
  // and spent the segment budget that later real commands needed.
  const pendingHeredocs: PendingHeredoc[] = [];
  let heredoc: PendingHeredoc | null = null;
  let heredocLine = '';

  for (let index = 0; index < command.length; index++) {
    const char = command[index];
    const next = command[index + 1];

    if (heredoc) {
      if (char === '\n') {
        const line = heredoc.stripTabs
          ? heredocLine.replace(/^\t+/, '')
          : heredocLine;
        if (line === heredoc.delimiter) {
          heredoc = pendingHeredocs.shift() ?? null;
        }
        heredocLine = '';
      } else {
        heredocLine += char;
      }
      continue;
    }

    if (quote) {
      current += char;
      if (char === '\\' && quote !== "'" && index + 1 < command.length) {
        current += command[++index];
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }

    // A function definition declares a later command; it is not itself the
    // command being run. Skip the whole body so its first internal command
    // cannot leak into the display head either.
    if (current.trim().length === 0) {
      const functionEnd = shellFunctionEnd(command, index);
      if (functionEnd !== undefined) {
        current = '';
        index = functionEnd;
        continue;
      }
    }

    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      current += char;
      continue;
    }
    // A backslash before a newline is a line continuation: it joins the lines
    // and contributes no token of its own. Keeping the pair left a segment
    // whose first token was the newline itself, which reached the pane as a
    // `↵` cell where a program name belonged.
    if (char === '\\' && next === '\n') {
      index++;
      continue;
    }
    if (char === '\\' && index + 1 < command.length) {
      current += char + command[++index];
      continue;
    }
    if (char === '#' && substitutionDepth === 0) {
      const prev = index > 0 ? command[index - 1] : '';
      if (!prev || /[\s;&|(\n]/.test(prev)) {
        while (index + 1 < command.length && command[index + 1] !== '\n') {
          index++;
        }
        continue;
      }
    }
    if (char === '$' && next === '(') {
      substitutionDepth++;
      current += char + next;
      index++;
      continue;
    }
    if (char === '(' && substitutionDepth > 0) {
      substitutionParenDepth++;
      current += char;
      continue;
    }
    // `<<WORD` announces a heredoc whose body runs until a line reading WORD.
    // `<<<` here-strings stay inline and need no handling.
    if (
      substitutionDepth === 0 &&
      char === '<' &&
      next === '<' &&
      command[index + 2] !== '<'
    ) {
      let cursor = index + 2;
      let stripTabs = false;
      if (command[cursor] === '-') {
        stripTabs = true;
        cursor++;
      }
      while (command[cursor] === ' ' || command[cursor] === '\t') {
        cursor++;
      }
      let delimiter = '';
      const quoteChar = command[cursor];
      if (quoteChar === "'" || quoteChar === '"') {
        const close = command.indexOf(quoteChar, cursor + 1);
        if (close > cursor) {
          delimiter = command.slice(cursor + 1, close);
          cursor = close + 1;
        }
      } else {
        while (
          cursor < command.length &&
          /[^\s<>|&;()]/.test(command[cursor])
        ) {
          delimiter += command[cursor++];
        }
        // `<<\EOF` quotes the delimiter; the closing line still reads EOF.
        delimiter = delimiter.replace(/^\\/, '');
      }
      if (delimiter) {
        pendingHeredocs.push({ delimiter, stripTabs });
        current += command.slice(index, cursor);
        index = cursor - 1;
        continue;
      }
    }
    if (char === ')' && substitutionDepth > 0) {
      if (substitutionParenDepth > 0) {
        substitutionParenDepth--;
      } else {
        substitutionDepth--;
      }
      current += char;
      continue;
    }
    if (
      substitutionDepth === 0 &&
      ((char === '&' && next === '&') || (char === '|' && next === '|'))
    ) {
      segments.push(current);
      separators.push(char + next);
      current = '';
      index++;
      continue;
    }
    // Single `&` stays inside the segment so redirections like 2>&1 survive.
    if (substitutionDepth === 0 && (char === '|' || char === ';')) {
      segments.push(current);
      separators.push(char);
      current = '';
      continue;
    }
    // An unquoted newline separates commands just like `;` — unless heredocs
    // are pending, in which case the following lines are their bodies.
    if (substitutionDepth === 0 && char === '\n') {
      segments.push(current);
      separators.push(';');
      current = '';
      if (pendingHeredocs.length > 0) {
        heredoc = pendingHeredocs.shift() ?? null;
        heredocLine = '';
      }
      continue;
    }
    current += char;
  }

  segments.push(current);
  return { segments, separators };
}

function baseName(token: string): string {
  const normalized = token.replace(/\/+$/, '');
  const slashIndex = normalized.lastIndexOf('/');
  return slashIndex >= 0 ? normalized.slice(slashIndex + 1) : normalized;
}

/** Normalize a candidate program token; empty result means "skip token". */
function programName(token: string): string {
  const cleaned = token
    .replace(/\(\)$/, '')
    .replace(/^[\\(]+/, '')
    .replace(/\)+$/, '');
  // Whatever survives the stripping is printed as a program name, so a token
  // made only of whitespace is not one. A line continuation used to leave the
  // newline itself here, and it reached the pane as a `↵` cell where a
  // command belonged.
  if (!cleaned.trim() || cleaned.startsWith('<') || cleaned.startsWith('>')) {
    return '';
  }
  return baseName(cleaned);
}

/**
 * Number of tokens a redirection occupies starting at `index`; 0 when the
 * token is not a redirection. A bare operator (`>`, `2>`, `<<`) carries its
 * target in the following token; a fused one (`>out`, `<<EOF`, `2>&1`) is
 * self-contained. Script scans need this so `python3 <<PY` reads as the
 * interpreter alone instead of adopting `<<PY` — or a redirect target — as
 * its script name.
 */
function redirectionSpan(tokens: string[], index: number): number {
  const token = tokens[index];
  if (!token || !/^[\d&]*[<>]/.test(token)) {
    return 0;
  }
  return /^[\d&]*(?:<{1,3}|>{1,2}|<>|>\|)[|&]?$/.test(token) ? 2 : 1;
}

function segmentHead(segment: string, depth: number): string | undefined {
  // Once the assignment is split off, a fragment of its value can look
  // like a program or script name and has lost the key that marked it private.
  const tokens = tokenize(redactedPrefix(segment));
  let index = 0;

  while (index < tokens.length) {
    const token = tokens[index];
    if (!token || /^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      // An assignment that wraps a command substitution names the real
      // program right after `$(`: `db_hash=$(shasum …)` runs shasum.
      // `$((…))` arithmetic is excluded; plain assignments contribute nothing.
      const wrapped = /^[A-Za-z_][A-Za-z0-9_]*=\$\((?!\()(.+)$/.exec(
        token ?? ''
      );
      if (wrapped) {
        // The remainder can carry spaces when the substitution was quoted
        // (`x="$(mktemp -d …)"` tokenizes as one word); re-tokenize it so the
        // program name stands alone.
        tokens.splice(index, 1, ...tokenize(wrapped[1]));
        continue;
      }
      index++;
      continue;
    }

    const name = programName(token);
    if (!name) {
      index++;
      continue;
    }
    // A flag is never a program name. Skipping it either reaches the real
    // command later in the segment or leaves the segment headless — both
    // beat printing `-a` where a program belongs.
    if (name.startsWith('-')) {
      index++;
      continue;
    }
    const lowerName = name.toLowerCase();

    if (CONTROL_FLOW_PREFIXES.has(lowerName)) {
      index++;
      continue;
    }
    if (
      CONTROL_FLOW_ONLY.has(lowerName) ||
      SHELL_TEST_COMMANDS.has(lowerName)
    ) {
      return undefined;
    }

    if (WRAPPER_COMMANDS.has(lowerName)) {
      const { index: nextIndex, unknown } = skipKnownOptions(
        tokens,
        index + 1,
        WRAPPER_OPTIONS[lowerName] ?? { flag: /^$/, value: /^$/ }
      );
      if (unknown) {
        return name;
      }
      index = nextIndex;
      continue;
    }

    if (lowerName === 'timeout') {
      const { index: nextIndex, unknown } = skipKnownOptions(tokens, index + 1, TIMEOUT_OPTIONS);
      if (unknown) {
        return name;
      }
      index = nextIndex;
      if (
        index < tokens.length &&
        /^\d+(?:\.\d+)?[smhd]?$/.test(tokens[index])
      ) {
        index++;
      }
      continue;
    }

    if (SHELL_NAMES.has(lowerName)) {
      let optionEnd = index + 1;
      let hasCommandFlag = false;
      let unknownOption = false;
      while (optionEnd < tokens.length) {
        const option = tokens[optionEnd];
        if (option === '--') {
          optionEnd++;
          break;
        }
        if (option.startsWith('-')) {
          if (/^-[A-Za-z]*c[A-Za-z]*$/.test(option)) {
            hasCommandFlag = true;
            optionEnd++;
            continue;
          }
          if (SHELL_OPTIONS.flag.test(option)) {
            optionEnd++;
            continue;
          }
          const optName = option.split('=', 1)[0];
          if (SHELL_OPTIONS.value.test(optName)) {
            optionEnd += option.includes('=') ? 1 : 2;
            continue;
          }
          unknownOption = true;
          break;
        }
        const span = redirectionSpan(tokens, optionEnd);
        if (span > 0) {
          optionEnd += span;
          continue;
        }
        break;
      }
      if (unknownOption) {
        return name;
      }
      const nextToken = tokens[optionEnd];
      if (nextToken === undefined) {
        return name;
      }
      if (hasCommandFlag) {
        if (depth < MAX_RECURSION) {
          const inner = commandHead(nextToken, depth + 1);
          if (inner) {
            return inner;
          }
        }
        return name;
      }
      return `${name} ${baseName(nextToken)}`;
    }

    if (SUBCOMMAND_TOOLS.has(lowerName)) {
      const operation = subcommandIndex(lowerName, tokens, index + 1);
      const subcommand = tokens[operation];
      if (
        subcommand &&
        !subcommand.startsWith('-') &&
        SAFE_SUBCOMMAND_PATTERN.test(subcommand)
      ) {
        // `npm run build` is only informative with the script name attached.
        const runTarget = tokens[operation + 1];
        if (
          subcommand === 'run' &&
          runTarget &&
          !runTarget.startsWith('-') &&
          SAFE_SUBCOMMAND_PATTERN.test(runTarget)
        ) {
          return `${name} run ${runTarget}`;
        }
        return `${name} ${subcommand}`;
      }
      return name;
    }

    if (SCRIPT_INTERPRETERS.has(lowerName)) {
      const interpreterOptions = lowerName.startsWith('python')
        ? PYTHON_OPTIONS
        : lowerName === 'node'
          ? NODE_OPTIONS
          : RUBY_PERL_OPTIONS;
      let scriptIndex = index + 1;
      let unknownOption = false;
      while (scriptIndex < tokens.length) {
        const candidate = tokens[scriptIndex];
        if (candidate === '--') {
          scriptIndex++;
          break;
        }
        if (candidate.startsWith('-')) {
          // Inline source and stdin arguments are never a script basename.
          if (candidate === '-' || /^--(?:eval|print)(?:=|$)/.test(candidate) ||
              (lowerName.startsWith('python') ? /^-[A-Za-z]*c/.test(candidate) : /^-[A-Za-z]*[epE]/.test(candidate))) {
            return name;
          }
          // `python3 -m pytest` names the module directly as the script target.
          if (lowerName.startsWith('python') && candidate === '-m') {
            scriptIndex++;
            break;
          }
          if (interpreterOptions.flag.test(candidate)) {
            scriptIndex++;
            continue;
          }
          const optName = candidate.split('=', 1)[0];
          if (interpreterOptions.value.test(optName)) {
            scriptIndex += candidate.includes('=') ? 1 : 2;
            continue;
          }
          unknownOption = true;
          break;
        }
        const span = redirectionSpan(tokens, scriptIndex);
        if (span > 0) {
          scriptIndex += span;
          continue;
        }
        break;
      }
      if (unknownOption) {
        return name;
      }
      const script = tokens[scriptIndex];
      return script ? `${name} ${baseName(script)}` : name;
    }

    return name;
  }

  return undefined;
}

function commandHead(command: string, depth: number): string | undefined {
  const trimmed = command.trim();
  if (!trimmed) {
    return undefined;
  }

  const { segments, separators } = splitTopLevel(trimmed);
  const heads: {
    head: string;
    separatorBefore?: string;
    count: number;
  }[] = [];

  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index].trim();
    if (!segment) {
      continue;
    }
    const head = segmentHead(segment, depth);
    if (!head) {
      continue;
    }
    // Navigation and shell setup before the real command are not the action.
    if (
      MULTI_SEGMENT_NOISE.has(head.toLowerCase()) &&
      segments.length > 1
    ) {
      continue;
    }
    if (BUILTIN_NOISE.has(head.toLowerCase())) {
      continue;
    }

    const separatorBefore = index > 0 ? separators[index - 1] : undefined;
    const previous = heads[heads.length - 1];
    // Repeated sequential commands are common in generated shell snippets.
    // Keep the count, but do not collapse pipelines or fallbacks where the
    // repeated program names describe distinct data-flow stages.
    if (
      previous?.head === head &&
      separatorBefore !== '|' &&
      separatorBefore !== '||'
    ) {
      previous.count++;
      continue;
    }
    heads.push({
      head,
      separatorBefore,
      count: 1,
    });
  }

  if (heads.length === 0) {
    return undefined;
  }

  // Keep `echo`/`printf` only when they are all there is.
  const informative = heads.filter(
    (entry) => !TRACE_NOISE.has(entry.head.toLowerCase())
  );
  const shown = informative.length > 0 ? informative : heads;

  const visible = shown.slice(0, MAX_SEGMENTS);
  let output = '';
  visible.forEach((entry, position) => {
    if (position > 0) {
      output += ` ${entry.separatorBefore ?? '&&'} `;
    }
    output += entry.head;
    if (entry.count > 1) {
      output += ` ×${entry.count}`;
    }
  });
  if (shown.length > MAX_SEGMENTS) {
    output += ' …';
  }
  return output;
}

export function extractCommandHead(command: string): string | undefined {
  return commandHead(command, 0);
}
