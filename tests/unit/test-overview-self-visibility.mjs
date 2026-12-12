import assert from 'node:assert/strict';

import { renderHud } from '../../dist/render/header.js';
import { fitLinesToViewport } from '../../dist/render/index.js';
import { stripAnsi } from '../../dist/render/colors.js';
import { compareOverviewSessions } from '../../dist/collectors/overview-order.js';

const WIDTH = 146;
const HEIGHT = 7;
const layout = {
  mode: 'expanded',
  showSeparators: false,
  showDuration: true,
  showContextBreakdown: true,
  barWidth: 12,
};

const now = Date.now();
const ago = (ms) => new Date(now - ms);

function session(index, { phase = 'idle', ageMinutes = index + 1 } = {}) {
  return {
    id: `019f${String(index).padStart(4, '0')}-aaaa-7aaa-8aaa-aaaaaaaaaaaa`,
    cwd: `/Users/admin/Desktop/proj-${index}`,
    projectName: `proj-${index}`,
    lastActivityAt: ago(ageMinutes * 60_000),
    turnActivity: {
      phase,
      since: ago(100_000),
      lastActivityAt: ago(ageMinutes * 60_000),
    },
    contextUsage: { used: 1, total: 2, percent: 50 },
  };
}

function view(sessions, selfSessionId, height = HEIGHT) {
  const data = {
    config: {},
    git: { isGitRepo: false },
    project: { cwd: '/x', projectName: 'x' },
    collectorHealth: {},
    displayMode: 'overview',
    overviewSelfSessionId: selfSessionId,
    overview: { sessions },
  };
  const rendered = renderHud(data, {
    width: WIDTH,
    showDetails: true,
    layout,
    maxLines: height,
  });
  return fitLinesToViewport(rendered, height, WIDTH).map(stripAnsi);
}

{
  const sessions = Array.from({ length: 6 }, (_, i) => session(i, { phase: 'thinking' }));
  const pending = { ...session(8), pendingQuestionCount: 1 };
  const self = session(9);
  const rows = view([...sessions, self, pending].sort(compareOverviewSessions), self.id, 5);
  assert.match(rows[1], /proj-8.*1 to answer/, 'an older question stays visible above busy peers');
  assert.ok(rows.some(row => row.includes('[me]') && row.includes('proj-9')));
  assert.match(rows[0], /\+4 hidden/, 'the heading carries the count without clipping a destination');
  assert.match(rows.at(-1), /^> \[me\]/, 'the pinned current HUD has the same aligned marker as every other row');
}

// The current HUD stays in its own footer when it falls outside the window.
// The hidden count lives in the heading so it cannot clip the selected peer.
{
  const sessions = Array.from({ length: 12 }, (_, index) => session(index));
  const self = sessions[11].id;
  const lines = view(sessions, self);

  assert.equal(lines.length, HEIGHT);
  const selfRow = lines.find((line) => line.includes('proj-11'));
  assert.ok(selfRow, 'the bound session is listed even when it sorts last');
  assert.ok(selfRow.includes('[me]'), 'and still carries its marker');
  assert.equal(
    selfRow.includes('hidden'),
    false,
    'the rescued row is not the one the indicator truncates'
  );
  assert.match(
    lines[0],
    /\+6 hidden/,
    'the count of what is still hidden stays honest'
  );
}

// Rows that already fit are left exactly as the sort produced them.
{
  const sessions = Array.from({ length: 4 }, (_, index) => session(index));
  const lines = view(sessions, sessions[3].id);
  assert.deepEqual(
    lines.map((line) => line.match(/proj-\d+/)[0]),
    ['proj-0', 'proj-1', 'proj-2', 'proj-3'],
    'no reordering happens when nothing would be hidden'
  );
}

// A session that is working still leads, rescue or not.
{
  const sessions = [
    session(0, { phase: 'running-tool', ageMinutes: 20 }),
    ...Array.from({ length: 11 }, (_, index) => session(index + 1)),
  ];
  const lines = view(sessions, sessions[11].id);
  assert.match(lines[1], /proj-0/, 'the working session keeps the first session row');
  assert.ok(
    lines.some((line) => line.includes('proj-11') && line.includes('[me]')),
    'and the bound session is still rescued below it'
  );
}

// Nothing to rescue when the HUD is not bound to any listed session.
{
  const sessions = Array.from({ length: 12 }, (_, index) => session(index));
  const lines = view(sessions, undefined);
  assert.match(lines[1], /proj-0/);
  assert.equal(
    lines.some((line) => line.includes('[me]')),
    false,
    'an unbound overview marks nothing'
  );
}

// The overview snapshot refreshes asynchronously, so the very first toggle
// paints before any scan has finished. Reporting "No active sessions" there
// states as fact something not yet known — the same mistake as calling a
// collector stale before its first run.
{
  const empty = (overview) =>
    stripAnsi(
      renderHud(
        {
          config: {},
          git: { isGitRepo: false },
          project: { cwd: '/x', projectName: 'x' },
          collectorHealth: {},
          displayMode: 'overview',
          overview,
        },
        { width: WIDTH, showDetails: true, layout, maxLines: HEIGHT }
      )[0]
    );

  assert.match(
    empty({ sessions: [], updatedAt: new Date(0) }),
    /Looking for sessions/,
    'before the first scan completes the HUD says it is still looking'
  );
  assert.match(
    empty({ sessions: [], updatedAt: new Date(now) }),
    /No active sessions/,
    'a completed scan that found nothing may say so'
  );
  assert.match(
    empty(undefined),
    /Looking for sessions/,
    'no snapshot at all is also not evidence of absence'
  );
}

console.log('test-overview-self-visibility: PASS');
