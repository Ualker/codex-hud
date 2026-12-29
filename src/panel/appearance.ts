import { bindingIssues, observerMatches, recentDiagnostic } from '../utils/diagnostics-contract.js';
import { publishedStyle } from '../statusline/panes.js';
import { colorSettings } from '../utils/terminal-style.js';
import type { SessionOverviewItem } from '../types.js';
import { apply, preferences } from '../observer/options.js';
import { decodeSettings, settings, settingsId, tmux, type startObserver } from '../observer/settings.js';
import { setAppearance, terminalStyle } from '../render/colors.js';
import { text } from '../render/locale.js';
import { FooterPreview } from '../render/preview.js';

type Owner = ReturnType<typeof startObserver>;

function mainPane(owner: Owner, channel: string) {
  const keys = ['session_id', 'pane_pid', 'pane_dead', '@codex_hud_main_pane', '@codex_hud_supervisor',
    '@codex_hud_channel', '@codex_hud_provider', 'pane_width', 'pane_height'];
  const [sid, pid, dead, pane, parent, claim, provider, width, height] =
    tmux('display-message', '-pt', owner.main, keys.map(k => '#{' + k + '}').join('\t')).split('\t');
  if (sid !== owner.sid || pid !== String(owner.mainPid) || pane !== owner.main || dead !== '0' ||
      parent !== String(owner.supervisor) || claim !== channel || ![width, height].every(n => /^[1-9]\d*$/.test(n))) {
    throw new Error('Window changed');
  }
  return { provider, size: { width: Number(width), height: Number(height) } };
}

// Read only public rendering fields from a confirmed live peer. Never
// import its saved environment, paths, notifications, locale or privacy.
function sourceStyle(owner: Owner, row: SessionOverviewItem) {
  const { tmuxPane: main, tmuxSession: session } = row;
  if (!main || !/^%\d+$/.test(main) || main === owner.main || !session) return;
  const keys = ['session_name', 'session_id', 'pane_pid', 'pane_dead', '@codex_hud_main_pane', '@codex_hud_supervisor',
    '@codex_hud_namespace', '@codex_hud_layout', '@codex_hud_diagnostics', '@codex_hud_bound', '@codex_hud_unmanaged'];
  const [name, sid, pid, dead, pane, parent, namespace, layout, diag, value, retired] =
    tmux('display-message', '-pt', main, keys.map(k => '#{' + k + '}').join('\t')).split('\t');
  if (retired || name !== session || main !== pane || dead !== '0' || namespace !== owner.namespace || layout !== 'native') return;
  const runtime = JSON.parse(Buffer.from(diag, 'base64').toString());
  const bound = JSON.parse(Buffer.from(value, 'base64').toString());
  if (runtime.namespace !== namespace || !recentDiagnostic(Date.parse(runtime.updatedAt)) ||
      !observerMatches(runtime, pid, parent) || bindingIssues({ session, sid, main, namespace }, runtime, bound).length ||
      (bound.sessionId ?? 'hud:' + name) !== row.id || (bound.sessionId && runtime.binding.reliability !== 'verified')) return;
  const style = publishedStyle(runtime.terminalStyle);
  if (style) return { style, main };
}

export function openPreview(owner: Owner, channel: string, from?: SessionOverviewItem) {
  try {
    const { provider, size } = mainPane(owner, channel);
    const source = from && sourceStyle(owner, from);
    if (from && !source) return;
    // An embedded provider inherits settings at launch.
    return new FooterPreview(terminalStyle, terminalStyle.color && provider === 'shared', size, source);
  } catch {
    if (!from) return new FooterPreview(terminalStyle);
  }
}

export function resizePreview(view: FooterPreview, owner: Owner, channel: string) {
  try { view.pane = mainPane(owner, channel).size; }
  catch { view.pane = undefined; }
}

export function savePreview(view: FooterPreview, owner: Owner, channel: string): boolean {
  if (!view.editable) {
    view.notice = text('Preview only. Use these settings at launch.', '仅供预览，新窗口启动时可指定以下设置。');
    return false;
  }
  const { main } = owner;
  const { mode, theme, height, highContrast, colors } = view.choice;
  try {
    const previous = tmux('show-option', '-qv', '-t', main, '@codex_hud_settings');
    if (settingsId(previous) !== owner.settingsId) throw new Error('Settings changed');
    // Start with the entire saved environment, including root paths and
    // observer-only settings which must never be re-sourced from a client.
    const env = decodeSettings(previous);
    env.CODEX_HUD_ICONS = mode;
    delete env.CODEX_HUD_ASCII;
    env.CODEX_HUD_THEME = theme;
    env.CODEX_HUD_COLORS = colorSettings(colors);
    env.CODEX_HUD_FOOTER_HEIGHT = height;
    if (highContrast || env.CODEX_HUD_HIGH_CONTRAST !== undefined) env.CODEX_HUD_HIGH_CONTRAST = highContrast ? '1' : '0';
    const next = settings(env);
    apply(main, {
      session_id: owner.sid, '@codex_hud_namespace': owner.namespace, '@codex_hud_unmanaged': '',
      pane_pid: String(owner.mainPid), pane_dead: '0', '@codex_hud_main_pane': main, '@codex_hud_layout': 'native',
      '@codex_hud_supervisor': String(owner.supervisor),
      '@codex_hud_channel': channel, '@codex_hud_reload': '', '@codex_hud_provider': 'shared',
      '@codex_hud_settings': previous, '@codex_hud_hide_titles': env.CODEX_HUD_HIDE_TITLES === '1' ? '1' : '0',
    }, preferences(main, next, env));
    owner.settingsId = settingsId(next);
  } catch {
    view.notice = text('Cannot verify this window. Check codex-hud --doctor.', '无法核验当前窗口，请运行 codex-hud --doctor。');
    return false;
  }
  process.env.CODEX_HUD_HIGH_CONTRAST = highContrast ? '1' : '0';
  process.env.CODEX_HUD_ICONS = mode;
  process.env.CODEX_HUD_THEME = theme;
  if (colors) process.env.CODEX_HUD_COLORS = colorSettings(colors);
  else delete process.env.CODEX_HUD_COLORS;
  process.env.CODEX_HUD_FOOTER_HEIGHT = height;
  delete process.env.CODEX_HUD_ASCII;
  setAppearance(view.choice);
  return true;
}
