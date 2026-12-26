import assert from 'node:assert/strict';

import { HeightFitPolicy } from '../../dist/utils/height-fit.js';
import { parsePaneHeightSettings } from '../../dist/collectors/pane-height.js';

// The wrapper sizes the pane to a sixth of the window; at the live 46-row
// terminal that is seven rows, two of them blank on an idle session and one
// too few the moment agents or a plan appear. The policy asks for the rows
// the content wants, promptly on the way up and reluctantly on the way down.

const t0 = Date.parse('2026-09-05T10:00:00Z');
const policy = () =>
  new HeightFitPolicy({ minRows: 5, maxRows: 12, shrinkAfterMs: 120_000 });

// ---- growth is prompt, monotonic, and clamped ---------------------------------
{
  const fit = policy();
  assert.equal(fit.observe(7, 7, t0), null, 'a pane that fits is left alone');
  assert.equal(fit.observe(9, 7, t0 + 1000), 9, 'more content grows the pane at once');
  fit.resizeCompleted(9, true, t0 + 1010);
  assert.equal(fit.observe(11, 9, t0 + 1100), 11, 'another task is visible without ten seconds of clipping');
  fit.resizeCompleted(11, true, t0 + 1110);
  assert.equal(fit.observe(11, 11, t0 + 1200), null, 'no repeat resize for the same content');
  assert.equal(fit.observe(9, 11, t0 + 1300), null, 'a brief dip does not shrink the pane');
  assert.equal(fit.observe(11, 11, t0 + 1400), null, 'a rebound needs no extra resize');
  assert.equal(fit.observe(20, 11, t0 + 30_000), 12, 'never above the maximum');
}

// Short windows retain the original goal without starting tmux on every frame.
{
  const fit = policy();
  assert.equal(fit.observe(12, 4, t0), 12);
  fit.resizeCompleted(12, true, t0 + 5, 4);
  for (const offset of [500, 1000, 3000, 130000]) assert.equal(fit.observe(12, 4, t0 + offset), null);
  assert.equal(fit.observe(12, 12, t0 + 140000), null, 'the window hook restored the desired height');
  assert.equal(fit.observe(7, 12, t0 + 141000), null);
  assert.equal(fit.observe(7, 12, t0 + 261000), 7, 'a restored height is not a manual override');
}

// ---- shrinking waits for the content to stay small ----------------------------
{
  const fit = policy();
  assert.equal(fit.observe(9, 7, t0), 9);
  fit.resizeCompleted(9, true, t0);
  assert.equal(fit.observe(6, 9, t0 + 20_000), null, 'a smaller frame starts the clock');
  assert.equal(fit.observe(6, 9, t0 + 100_000), null, 'and is not acted on early');
  assert.equal(fit.observe(8, 9, t0 + 110_000), null, 'content coming back resets it');
  assert.equal(fit.observe(6, 9, t0 + 120_000), null);
  assert.equal(fit.observe(6, 9, t0 + 141_000), null, 'the previous, interrupted shrink deadline no longer applies');
  assert.equal(fit.observe(6, 9, t0 + 245_000), 6, 'two quiet minutes later the pane shrinks');
  fit.resizeCompleted(6, true, t0 + 245_000);
  assert.equal(fit.observe(2, 6, t0 + 400_000), null, 'never below the minimum: 5 wanted, 6 shown');
  assert.equal(fit.observe(2, 6, t0 + 530_000), 5);
  fit.resizeCompleted(5, true, t0 + 530_000);
  assert.equal(fit.observe(8, 5, t0 + 530_001), 8, 'a fresh task immediately reverses a completed shrink');
}

// ---- a height set by hand is respected until the content changes -------------
{
  const fit = policy();
  assert.equal(fit.observe(9, 7, t0), 9);
  fit.resizeCompleted(9, true, t0);
  // The pane reads 11, not the 9 requested: the user dragged it.
  assert.equal(fit.observe(9, 11, t0 + 20_000), null, 'a manual height is not fought');
  assert.equal(fit.observe(9, 11, t0 + 200_000), null, 'not even after the shrink delay');
  assert.equal(fit.observe(12, 11, t0 + 210_000), 12, 'different content resumes fitting');
}

// ---- manual size before the first automatic request or after reload ---------
{
  const fit = policy();
  assert.equal(fit.observe(5, 5, t0), null);
  assert.equal(fit.observe(5, 9, t0 + 1000), null);
  assert.equal(fit.observe(5, 9, t0 + 200_000), null,
    'a drag is respected before the first automatic resize');
  assert.equal(fit.observe(10, 9, t0 + 210_000), 10);

  const beforeFirstFrame = new HeightFitPolicy({ minRows: 5, maxRows: 12, initialRows: 5 });
  assert.equal(beforeFirstFrame.observe(5, 9, t0), null);
  assert.equal(beforeFirstFrame.observe(5, 9, t0 + 200_000), null,
    'the wrapper height detects a drag before the initial frame');
  const reloaded = new HeightFitPolicy({ minRows: 5, maxRows: 12, initialRows: 9, manualRows: 9 });
  assert.equal(reloaded.observe(5, 9, t0), null);
  assert.equal(reloaded.observe(5, 9, t0 + 200_000), null);
  assert.equal(reloaded.observe(10, 9, t0 + 210_000), 10,
    'a preserved manual override resumes fitting on changed content');

  const settling = policy();
  assert.equal(settling.observe(5, 7, t0), null);
  assert.equal(settling.observe(5, 9, t0 + 115_000), null);
  assert.equal(settling.observe(6, 9, t0 + 121_000), null, 'a drag cancels the previous shrink timer');
  assert.equal(settling.observe(6, 9, t0 + 241_000), 6);

  const returned = policy();
  assert.equal(returned.observe(5, 7, t0), null);
  assert.equal(returned.observe(5, 9, t0 + 1000), null);
  assert.equal(returned.observe(5, 7, t0 + 2000), null);
  assert.equal(returned.observe(5, 7, t0 + 200_000), null, 'a second drag back to the initial height remains manual');
  assert.equal(returned.observe(9, 7, t0 + 201_000), 9, 'subsequent changes still grow promptly');
}

// ---- a configured minimum replaces the defaults across layout switches --------
{
  const settings = parsePaneHeightSettings('@codex_hud_height_adaptive 1\n@codex_hud_height_min auto\n');
  assert.deepEqual(settings, { adaptive: true, maxRows: 12 });
  const fit = new HeightFitPolicy(settings);
  assert.equal(fit.observe(1, 7, t0, 'standard'), null);
  assert.equal(fit.observe(1, 7, t0 + 120_000, 'standard'), 4);
  fit.resizeCompleted(4, true, t0 + 120_000);
  assert.equal(fit.observe(2, 4, t0 + 130_000, 'coexist'), null);
  assert.equal(fit.observe(2, 4, t0 + 250_000, 'coexist'), 2);
  fit.resizeCompleted(2, true, t0 + 250_000);
  assert.equal(fit.observe(2, 2, t0 + 260_000, 'overview'), 5);
  assert.equal(policy().observe(1, 2, t0, 'coexist'), 5, 'explicit minimum applies in coexist mode');
  const small = new HeightFitPolicy({ minRows: 1, maxRows: 3 });
  assert.equal(small.observe(1, 1, t0, 'overview'), null, 'explicit lower minimum also wins');
  assert.equal(new HeightFitPolicy({ maxRows: 3 }).observe(1, 1, t0, 'overview'), 3);
  const switched = new HeightFitPolicy({ maxRows: 12 });
  assert.equal(switched.observe(5, 7, t0, 'standard'), null);
  assert.equal(switched.observe(5, 7, t0 + 110_000, 'overview'), null);
  assert.equal(switched.observe(5, 7, t0 + 120_000, 'overview'), null, 'layout switches restart the quiet period');
  assert.equal(switched.observe(5, 7, t0 + 230_000, 'overview'), 5);
}

// A transient failure must neither impersonate a drag nor restart two minutes
// of waiting. A real drag between the attempted resize and the retry still wins.
{
  const fit = policy();
  assert.equal(fit.observe(5, 8, t0), null);
  assert.equal(fit.observe(5, 8, t0 + 120_000), 5);
  fit.resizeCompleted(5, false, t0 + 120_000);
  assert.equal(fit.observe(5, 8, t0 + 121_000), null);
  assert.equal(fit.observe(5, 8, t0 + 122_000), 5);
  fit.resizeCompleted(5, true, t0 + 122_000);
  assert.equal(fit.observe(8, 5, t0 + 123_000), 8);
  fit.resizeCompleted(8, false, t0 + 123_000);
  assert.equal(fit.observe(8, 5, t0 + 125_000), 8);
  fit.resizeCompleted(8, false, t0 + 125_000);
  assert.equal(fit.observe(8, 7, t0 + 128_000), null);
  assert.equal(fit.observe(9, 7, t0 + 129_000), 9);
}

// ---- nonsense input is ignored -------------------------------------------------
{
  const fit = policy();
  assert.equal(fit.observe(Number.NaN, 7, t0), null);
  assert.equal(fit.observe(7, 0, t0), null);
}

// ---- the tmux option dump is what the fitter reads its bounds from ------------
{
  const settings = parsePaneHeightSettings(
    [
      '@codex_hud_auto 1',
      '@codex_hud_base_height 7',
      '@codex_hud_height_adaptive 1',
      '@codex_hud_height_max 12',
      '@codex_hud_height_min 5',
      '@codex_hud_main_pane "%47"',
      'mouse on',
    ].join('\n')
  );
  assert.deepEqual(settings, { adaptive: true, minRows: 5, maxRows: 12 });
  assert.equal(
    parsePaneHeightSettings('mouse on\n'),
    null,
    'a session without the wrapper options gets no fitter'
  );
  assert.deepEqual(
    parsePaneHeightSettings('@codex_hud_height_adaptive 0\n'),
    { adaptive: false, minRows: 5, maxRows: 12 },
    'an explicit CODEX_HUD_HEIGHT reads as non-adaptive'
  );
  assert.equal(parsePaneHeightSettings('@codex_hud_height_adaptive 1\n@codex_hud_height_min 9\n@codex_hud_height_max 3\n'), null);
  assert.deepEqual(parsePaneHeightSettings('@codex_hud_height_adaptive 0\n@codex_hud_height_min 15\n@codex_hud_collapsed 15\n'),
    { adaptive: false, minRows: 15, maxRows: 12, collapsedFrom: 15 },
    'a fixed height above the adaptive ceiling must still be restorable');
}

console.log('test-height-fit: PASS');
