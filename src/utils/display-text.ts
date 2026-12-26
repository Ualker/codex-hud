/** Bounded terminal-safe text with common credential forms redacted. */
function stripTerminalSequences(value: string): string {
  return value
    // 7-bit and 8-bit C1 OSC sequences terminated by BEL, 7-bit ST, or 8-bit ST.
    .replace(/(?:\u001B\]|\u009D)(?:[^\u0007\u001B\u009C]|\u001B(?!\\))*(?:\u0007|\u001B\\|\u009C|$)/g, '')
    // 7-bit and 8-bit C1 DCS / SOS / PM / APC strings terminated by ST.
    .replace(/(?:\u001B[PX^_]|[\u0090\u0098\u009E\u009F])(?:[^\u001B\u009C]|\u001B(?!\\))*(?:\u001B\\|\u009C|$)/g, '')
    // 7-bit and 8-bit C1 CSI sequences.
    .replace(/(?:\u001B\[|\u009B)[0-?]*[ -/]*[@-~]/g, '')
    // Remaining C0 and 8-bit C1 controls except whitespace normalized below.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, ' ')
    // Bidirectional override/isolate controls can visually reorder a command.
    .replace(/[\u202A-\u202E\u2066-\u2069]/g, '');
}

/** A JSON string nested inside a shell word can use \" or \\\" delimiters.
 * A more deeply escaped quote is content. If the closer was clipped, conceal
 * everything remaining in the bounded input. */
function quotedEnd(value: string, opening: number, depth = 0): number {
  const quote = value[opening];
  const literal = quote === "'" && !depth && value[opening - 1] !== '$';
  let slashes = 0;
  for (let i = opening + 1; i < value.length; i++) {
    if (value[i] === quote && (literal || slashes === depth || (!depth && slashes % 2 === 0))) return i + 1;
    slashes = value[i] === '\\' ? slashes + 1 : 0;
  }
  return value.length;
}

/** Shell quotes group fragments of one argument. A closing quote need not end
 * the secret: adjacent fragments and backslash-escaped spaces belong to it. */
function wordEnd(value: string, start: number): number {
  let i = start;
  while (i < value.length && !/[\s;&|]/.test(value[i])) {
    if (value[i] === '"' || value[i] === "'") {
      i = quotedEnd(value, i);
    } else if (value[i] === '\\') {
      let next = i + 1;
      while (value[next] === '\\') next++;
      const escapes = next - i;
      // In the POSIX idiom 'a'\''b', the escaped apostrophe is literal and
      // the next apostrophe opens a new fragment.
      const apostrophe = value[next] === "'" && value[next + 1] === "'";
      if (escapes % 2 === 0) i = next;
      else if (!apostrophe && (value[next] === '"' || value[next] === "'")) i = quotedEnd(value, next, escapes);
      else i = next + 1;
    } else if (value[i] === '`' || (value[i] === '$' && value[i + 1] === '(')) {
      // A command substitution can contain arbitrary whitespace and nesting.
      return value.length;
    } else i++;
  }
  return i;
}

function jsonValueEnd(value: string, start: number): number {
  let i = start;
  while (value[i] === '\\') i++;
  if (value[i] === '"' || value[i] === "'") {
    const end = quotedEnd(value, i, i - start);
    // A shell may assemble the value out of several adjacent fragments.
    return end < value.length && !/[\s,;}\]]/.test(value[end]) ? wordEnd(value, end) : end;
  }
  if (value[i] === '{' || value[i] === '[') return value.length;
  while (i < value.length && !/[\s,;}\]"']/.test(value[i])) i++;
  return i;
}

/** Plain HTTP headers include spaces, semicolons and folded continuation lines.
 * A quoted curl header starts its shell argument before the header name. */
function headerEnd(value: string, name: number, start: number): [number, string] {
  const quote = name - 1;
  if (value[quote] === '"' || value[quote] === "'") {
    let depth = 0;
    while (value[quote - depth - 1] === '\\') depth++;
    const end = quotedEnd(value, quote, depth);
    return [wordEnd(value, end), value.slice(quote - depth, name)];
  }
  const stop = /(?:\r?\n|\r)(?![ \t\n])|[ \t](?=[a-z][a-z0-9+.-]*:\/\/|-{1,2}[A-Za-z])/gi;
  stop.lastIndex = start;
  return [stop.exec(value)?.index ?? value.length, ''];
}

// Match keys independently of values. Skipping a whole non-secret assignment
// would hide URL query fields and nested assignments from the scanner.
function redactFields(value: string): string {
  // Start at a true field boundary. Otherwise a long run of hyphens or
  // kebab-case text retries the same suffix at every possible position.
  const key = /(?<![\w-])(?:--([\w-]+)(?:\s*=\s*|\s+)|([\w-]+)(\\*["'])?\s*([:=])\s*|(Bearer|Basic)\s+)|(?<!\S)-u\s*/gi;
  const sensitive = /token|secret|password|passwd|api[-_]?key|access[-_]?key|private[-_]?key|credential|authorization|cookie|^(?:x-(?:amz|goog|oss)-)?sig(?:nature)?$/i;
  const header = /authorization$|cookie$|api-key$|x-auth-token$/i;
  let result = '';
  let cursor = 0;
  for (let match; (match = key.exec(value));) {
    const [, flag, field, keyQuote, separator, scheme] = match;
    const start = key.lastIndex;
    const name = flag ?? field;
    if (name && !sensitive.test(name) && !(flag && /^(?:proxy-)?user$/i.test(flag))) continue;
    let end: number;
    let closing = '';
    if (separator === ':' && keyQuote) end = jsonValueEnd(value, start);
    else if (separator === ':' && header.test(field)) [end, closing] = headerEnd(value, match.index, start);
    else end = wordEnd(value, start);

    // -u also means unrelated things (e.g. python -u). Require user:pass.
    if (!name && !scheme && !value.slice(start, end).includes(':')) continue;
    if (end <= start) continue;
    result += value.slice(cursor, start) + '***' + closing;
    cursor = key.lastIndex = end;
  }
  return result + value.slice(cursor);
}

function redactSensitiveText(value: string): string {
  // Anchor at the fixed authority delimiter. Scanning for a variable-length
  // scheme would retry every word boundary in long, hyphenated commands.
  let redacted = value.replace(/:\/\/[^\s/?#]+@/g, '://***:***@');
  redacted = redactFields(redacted);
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

/** Keep shell syntax (especially line breaks) until command-head extraction. */
export function redactedPrefix(value: string, maxLength = 0): string {
  // Tool inputs can contain large heredocs. Only a bounded prefix can ever be
  // rendered, so bound the work before applying the redaction expressions.
  const inputLimit = Math.max(4096, maxLength * 4);
  const boundedInput = value.length > inputLimit
    ? `${sliceCodeUnitsSafely(value, inputLimit)}…`
    : value;
  return redactSensitiveText(stripTerminalSequences(boundedInput));
}

export function sanitizeDisplayText(value: string, maxLength: number): string | undefined {
  const sanitized = redactedPrefix(value, maxLength)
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
