import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
const script = `const {theme} = await import('./dist/render/colors.js'); console.log(JSON.stringify(['model','info','warning','error'].map(key=>theme[key](key))));`;
const render = overrides => {
  const env = { ...process.env, TERM: 'xterm-256color', NO_COLOR: '', CODEX_HUD_THEME: '', CODEX_HUD_TMUX_STYLE: '', ...overrides };
  if (env.CODEX_HUD_THEME === '') delete env.CODEX_HUD_THEME;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};
const themed = render({ CODEX_HUD_THEME: 'blue-purple' });
assert.match(themed[0], /38;2;185;163;227m/);
assert.match(themed[1], /38;2;146;180;255m/);
assert.match(themed[2], /\x1b\[33m/);
assert.match(themed[3], /\x1b\[31m/);
assert.deepEqual(render({ CODEX_HUD_TMUX_STYLE: 'blue-purple' }), themed);
const light = render({ CODEX_HUD_TMUX_STYLE: 'blue-purple-light' });
assert.deepEqual(light, render({ CODEX_HUD_THEME: 'blue-purple-light' }));
assert.deepEqual(light.slice(2), themed.slice(2), 'warnings and errors keep their semantic colors');
for (const text of light.slice(0, 2)) {
  const [, r, g, b] = text.match(/38;2;(\d+);(\d+);(\d+)m/);
  const rgb = [r, g, b].map(value => {
    const s = Number(value) / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  const luminance = 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
  assert.ok(1.05 / (luminance + 0.05) >= 4.5, 'light accents must remain legible on white');
}
assert.deepEqual(render({ CODEX_HUD_THEME: 'blue-purple', NO_COLOR: '1' }), ['model', 'info', 'warning', 'error']);
for (const TERM of ['linux', 'screen', 'tmux', 'xterm-color']) {
  const limited = render({ TERM, COLORTERM: '', CODEX_HUD_THEME: 'blue-purple' });
  assert.deepEqual(limited, render({ TERM, COLORTERM: '', CODEX_HUD_THEME: 'default' }));
  assert.deepEqual(limited.slice(2), themed.slice(2), 'semantic status colors survive on a basic terminal');
}
assert.deepEqual(render({ TERM: 'tmux', COLORTERM: 'truecolor', CODEX_HUD_THEME: 'blue-purple' }), themed);
const ascii = spawnSync(process.execPath, ['--input-type=module', '-e', `
  const { icons, progressChars } = await import('./dist/render/colors.js');
  console.log([icons.ahead, icons.behind, icons.deleted, icons.refresh, icons.multiply, icons.descendant,
    icons.atLeast, icons.plan, icons.check, icons.cross, ...Object.values(progressChars)].join(''));
`], { env: { ...process.env, CODEX_HUD_ASCII: '1' }, encoding: 'utf8' });
assert.equal(ascii.status, 0, ascii.stderr);
assert.match(ascii.stdout.trim(), /^[\x20-\x7e]+$/, 'the active status glyphs have ASCII fallbacks');
assert.match(render({ CODEX_HUD_THEME: 'default' })[0], /\x1b\[36m/);
console.log('test-theme: PASS');

const contrast = spawnSync(process.execPath, ['--input-type=module', '-e', `
  const {colors} = await import('./dist/render/colors.js');
  console.log(JSON.stringify([colors.dim('address'), colors.inverse(colors.bold('selection'))]));
`], { env: { ...process.env, TERM: 'xterm-256color', NO_COLOR: '', CODEX_HUD_HIGH_CONTRAST: '1' }, encoding: 'utf8' });
assert.equal(contrast.status, 0, contrast.stderr);
const [address, selected] = JSON.parse(contrast.stdout);
assert.equal(address, 'address', 'high contrast uses the terminal foreground for auxiliary text');
assert.match(selected, /\x1b\[7m/, 'selection uses reverse video without a theme-specific background');
const brightTheme = render({ CODEX_HUD_THEME: 'blue-purple', CODEX_HUD_HIGH_CONTRAST: '1' });
assert.deepEqual(brightTheme.slice(0, 2), ['model', 'info'], 'key text follows the terminal foreground on white or black');
