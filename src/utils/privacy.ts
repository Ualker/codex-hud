import { sanitizeDisplayText } from './display-text.js';

/** Explicit labels remain useful when prompt-derived session titles are hidden. */
export function sessionTitle(title?: string, label?: string): string | undefined {
  return label || (process.env.CODEX_HUD_HIDE_TITLES === '1' ? undefined : title);
}

/** A branch can name the user's task just as precisely as the first prompt. */
export function sessionBranch(raw?: string): string | undefined {
  return raw && process.env.CODEX_HUD_HIDE_TITLES !== '1' ? sanitizeDisplayText(raw, 160) : undefined;
}

/** Keep only the public error fields in cached turns and outbound notifications.
 * The absence of a usable message must never turn a failed turn into success. */
export function sanitizeTurnError(rawCode: unknown, rawMessage: unknown): { code?: string; message?: string } {
  const code = typeof rawCode === 'string' ? sanitizeDisplayText(rawCode, 64) : undefined;
  const message = typeof rawMessage === 'string' ? sanitizeDisplayText(rawMessage, 200) : undefined;
  if (!code && !message) return { code: 'unknown' };
  return { ...(code ? { code } : {}), ...(message ? { message } : {}) };
}
