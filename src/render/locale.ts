/** Language is a renderer setting. Protocol fields and user text are never translated. */
export const isChinese = process.env.CODEX_HUD_LANG === 'zh';

export function text(en: string, zh: string): string {
  return isChinese ? zh : en;
}
