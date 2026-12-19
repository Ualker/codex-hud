/** Bounded terminal-safe text with common credential forms redacted. */
function stripTerminalSequences(value: string): string {
  return value
    // OSC sequences terminated by BEL or ST.
    .replace(/\u001B\][^\u0007]*(?:\u0007|\u001B\\)/g, '')
    // CSI sequences.
    .replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, '')
    // Remaining C0 controls except whitespace normalized below.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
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
    let quote = outerQuote;
    if (keyQuote) {
      quote = value[start] === '"' || value[start] === "'" ? value[start] : '';
      if (quote) start++;
    }
    let end = start;
    while (end < value.length) {
      if (quote) {
        if (value[end] === quote) break;
        if (value[end] === '\\') end++;
      } else if (value[end] === '\r' || value[end] === '\n') {
        // A folded header continues on an indented line.
        const next = value[end + 1];
        if (next !== ' ' && next !== '\t' && next !== '\n') break;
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
  const quoted = /"(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)/y;
  const assignment = /[^\s;&|]+/y;
  const jsonValue = /[^\s,;}'"]+/y;
  let result = '';
  let cursor = 0;
  for (let match; (match = key.exec(value));) {
    if (!sensitive.test(match[1])) continue;
    const start = key.lastIndex;
    const field = value[start] === '"' || value[start] === "'" ? quoted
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
    /\b([a-z][a-z0-9+.-]*:\/\/)[^/?#\s@]+@/gi,
    '$1***:***@'
  );
  redacted = redacted.replace(
    /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi,
    '$1 ***'
  );
  redacted = redactFields(redacted);
  redacted = redacted.replace(
    /(--(?:api[-_]?key|token|access[-_]?token|password|passwd|secret|client[-_]?secret|authorization|cookie|credential|(?:proxy-)?user)(?:\s*=\s*|\s+))(?:"(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|[^\s;&|]+)/gi,
    '$1***'
  );
  // -u also means unrelated things (e.g. python -u). Require user:pass.
  redacted = redacted.replace(
    /((?:^|\s)-[uU]\s*)(?:"(?=[^"]*:)(?:\\.|[^"\\])*(?:"|$)|'(?=[^']*:)(?:\\.|[^'\\])*(?:'|$)|[^\s:;&|]*:[^\s;&|]+)/g,
    '$1***'
  );

  return redacted;
}

export function sanitizeDisplayText(value: string, maxLength: number): string | undefined {
  // Tool inputs can contain large heredocs. Only a bounded prefix can ever be
  // rendered, so bound the work before applying the redaction expressions.
  const inputLimit = Math.max(4096, maxLength * 4);
  const boundedInput = value.length > inputLimit
    ? `${value.slice(0, inputLimit)}…`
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
  return `${sanitized.slice(0, Math.max(0, maxLength - 1))}…`;
}
