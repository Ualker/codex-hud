import { apply, preferences } from '../observer/options.js';
import { decodeSettings, settings, settingsId, tmux, type startObserver } from '../observer/settings.js';
import { setAppearance, terminalStyle } from '../render/colors.js';
import { text } from '../render/locale.js';
import { FooterPreview } from '../render/preview.js';

type Owner = ReturnType<typeof startObserver>;

export function openPreview(owner: Owner) {
  let editable = false;
  // An embedded provider inherited its environment at launch. It does not
  // receive live style updates from the observer.
  if (terminalStyle.color) {
    try { editable = tmux('show-option', '-qv', '-t', owner.main, '@codex_hud_provider') === 'shared'; }
    catch { /* The preview still works without a writable tmux session. */ }
  }
  return new FooterPreview(terminalStyle, editable);
}

export function savePreview(view: FooterPreview, owner: Owner, channel: string): boolean {
  if (!view.editable) {
    view.notice = text('Preview only. Use these settings at launch.', '仅供预览，新窗口启动时可指定以下设置。');
    return false;
  }
  const { main } = owner;
  const { mode, theme, height } = view.choice;
  try {
    const previous = tmux('show-option', '-qv', '-t', main, '@codex_hud_settings');
    if (settingsId(previous) !== owner.settingsId) throw new Error('Settings changed');
    // Start with the entire saved environment, including root paths and
    // observer-only settings which must never be re-sourced from a client.
    const env = decodeSettings(previous);
    env.CODEX_HUD_ICONS = mode;
    delete env.CODEX_HUD_ASCII;
    env.CODEX_HUD_THEME = theme;
    env.CODEX_HUD_FOOTER_HEIGHT = height;
    const next = settings(env);
    apply(main, {
      pane_pid: String(owner.mainPid), pane_dead: '0', '@codex_hud_main_pane': main, '@codex_hud_layout': 'native',
      '@codex_hud_supervisor': String(owner.supervisor), '@codex_hud_job': owner.job?.token ?? '',
      '@codex_hud_channel': channel, '@codex_hud_reload': '', '@codex_hud_provider': 'shared',
      '@codex_hud_settings': previous, '@codex_hud_hide_titles': env.CODEX_HUD_HIDE_TITLES === '1' ? '1' : '0',
    }, preferences(main, next, env));
    owner.settingsId = settingsId(next);
  } catch {
    view.notice = text('Cannot verify this window. Check codex-hud --doctor.', '无法核验当前窗口，请运行 codex-hud --doctor。');
    return false;
  }
  process.env.CODEX_HUD_ICONS = mode;
  process.env.CODEX_HUD_THEME = theme;
  process.env.CODEX_HUD_FOOTER_HEIGHT = height;
  delete process.env.CODEX_HUD_ASCII;
  setAppearance(view.choice);
  return true;
}
