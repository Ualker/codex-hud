/** Bounded terminal-safe text with common credential forms redacted. */
function stripTerminalSequences(value: string): string {
  return value
    // 7-bit and 8-bit C1 OSC sequences terminated by BEL, 7-bit ST, or 8-bit ST.
    .replace(/(?:\u001B\]|\u009D)(?:[^\u0007\u001B\u009C]|\u001B(?!\\))*(?:\u0007|\u001B\\|\u009C)/g, '')
    // 7-bit and 8-bit C1 DCS / SOS / PM / APC strings terminated by ST.
    .replace(/(?:\u001B[PX^_]|[\u0090\u0098\u009E\u009F])(?:[^\u001B\u009C]|\u001B(?!\\))*(?:\u001B\\|\u009C|$)/g, '')
    // 7-bit and 8-bit C1 CSI sequences.
    .replace(/(?:\u001B\[|\u009B)[0-?]*[ -/]*[@-~]/g, '')
    // Remaining C0 and 8-bit C1 controls except whitespace normalized below.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, ' ')
    // Bidirectional override/isolate controls can visually reorder a command.
    .replace(/[\u202A-\u202E\u2066-\u2069]/g, '');
}

/** Spaces, commas and semicolons can all be part of the same credential. */
function redactHeaders(value: string): string {
  const header = /(["']?)(?:(?:proxy-)?authorization|(?:set-)?cookie|(?:x-)?api-key|x-auth-token)(["']?)[ \t]*:[ \t]*/gi;
  let result = '';
  let cursor = 0;
  for (let match; (match = header.exec(value));) {
    let start = header.lastIndex;
    // A curl argument quotes the whole header, JSON quotes its key and
    // value separately, and a plain HTTP header extends to the line end.
    const [, outerQuote, keyQuote] = match;
    const outerEscaped = Boolean(outerQuote && match.index > 0 && value[match.index - 1] === '\\');
    let quote = outerQuote;
    let escapedQuote = outerEscaped;
    if (keyQuote) {
      if (value[start] === '\\' && (value[start + 1] === '"' || value[start + 1] === "'")) {
        quote = value[start + 1];
        escapedQuote = true;
        start += 2;
      } else {
        quote = value[start] === '"' || value[start] === "'" ? value[start] : '';
        escapedQuote = false;
        if (quote) start++;
      }
    }
    let end = start;
    while (end < value.length) {
      if (quote) {
        if (escapedQuote) {
          if (value[end] === '\\' && value[end + 1] === quote) break;
          if (value[end] === '\\') end++;
        } else {
          if (value[end] === quote) break;
          if (value[end] === '\\') end++;
        }
      } else if (value[end] === '\r' || value[end] === '\n') {
        // A folded header continues on an indented line.
        const next = value[end + 1];
        if (next !== ' ' && next !== '\t' && next !== '\n') break;
      } else if ((value[end] === ' ' || value[end] === '\t') && end > start) {
        // Unquoted CLI header arguments stop before a following URL or CLI flag.
        const rest = value.slice(end).trimStart();
        if (/^(?:[a-z][a-z0-9+.-]*:\/\/|-{1,2}[A-Za-z])/.test(rest)) break;
      }
      end++;
    }
    result += value.slice(cursor, start) + '***';
    cursor = end;
    header.lastIndex = end;
  }
  return result + value.slice(cursor);
}

// Match keys independently of values. Skipping a whole non-secret assignment
// would hide URL query fields and nested assignments from the scanner.
function redactFields(value: string): string {
  const key = /\b([A-Za-z_][A-Za-z0-9_-]*)["']?\s*[:=]\s*/g;
  const sensitive = /token|secret|password|passwd|api[-_]?key|access[-_]?key|private[-_]?key|credential|authorization|cookie/i;
  const quoted = /\$'(?:\\.|[^'\\])*(?:'|$)|"(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)/y;
  const assignment = /[^\s;&|]+/y;
  const jsonValue = /[^\s,;}'"]+/y;
  let result = '';
  let cursor = 0;
  for (let match; (match = key.exec(value));) {
    if (!sensitive.test(match[1])) continue;
    const start = key.lastIndex;
    const isQuoted = value[start] === '"' || value[start] === "'" ||
      (value[start] === '$' && value[start + 1] === "'");
    const field = isQuoted ? quoted
      : match[0].includes('=') ? assignment : jsonValue;
    field.lastIndex = start;
    if (!field.test(value)) continue;
    result += value.slice(cursor, start) + '***';
    cursor = key.lastIndex = field.lastIndex;
  }
  return result + value.slice(cursor);
}

function redactSensitiveText(value: string): string {
  let redacted = redactHeaders(value);

  redacted = redacted.replace(
    /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#]+@/gi,
    '$1***:***@'
  );
  redacted = redacted.replace(
    /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi,
    '$1 ***'
  );
  redacted = redactFields(redacted);
  redacted = redacted.replace(
    /(--(?:[\w-]*?(?:api[-_]?key|access[-_]?key|private[-_]?key|token|password|passwd|secret|authorization|cookie|credential)|(?:proxy-)?user)(?:\s*=\s*|\s+))(?:\$'(?:\\.|[^'\\])*(?:'|$)|"(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|[^\s;&|]+)/gi,
    '$1***'
  );
  // -u also means unrelated things (e.g. python -u). Require user:pass.
  redacted = redacted.replace(
    /((?:^|\s)-[uU]\s*)(?:"(?=[^"]*:)(?:\\.|[^"\\])*(?:"|$)|'(?=[^']*:)(?:\\.|[^'\\])*(?:'|$)|[^\s:;&|]*:[^\s;&|]+)/g,
    '$1***'
  );
  // Redact well-known standalone secret prefixes even under arbitrary variable names.
  redacted = redacted.replace(
    /\b(?:sk-(?:proj|ant)-[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g,
    '***'
  );

  return redacted;
}

function sliceCodeUnitsSafely(value: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  if (value.length <= maxUnits) return value;
  const lastCode = value.charCodeAt(maxUnits - 1);
  // Never split a UTF-16 surrogate pair into a lone high surrogate.
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    return value.slice(0, maxUnits - 1);
  }
  return value.slice(0, maxUnits);
}

export function sanitizeDisplayText(value: string, maxLength: number): string | undefined {
  // Tool inputs can contain large heredocs. Only a bounded prefix can ever be
  // rendered, so bound the work before applying the redaction expressions.
  const inputLimit = Math.max(4096, maxLength * 4);
  const boundedInput = value.length > inputLimit
    ? `${sliceCodeUnitsSafely(value, inputLimit)}…`
    : value;
  const sanitized = redactSensitiveText(stripTerminalSequences(boundedInput))
    .replace(/[\r\n\t]+/g, ' ↵ ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!sanitized) {
    return undefined;
  }
  if (sanitized.length <= maxLength) {
    return sanitized;
  }
  return `${sliceCodeUnitsSafely(sanitized, Math.max(0, maxLength - 1))}…`;
}
