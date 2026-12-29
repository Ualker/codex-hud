import assert from 'node:assert/strict';
import { historyKey, readHistory, recordVisit } from '../../dist/ui/session-history.js';
import { OverlayStack } from '../../dist/ui/overlays.js';

const now = Date.now();
const address = index => ({
  id: 'thread-' + index, tmuxSession: 'hud-' + index, tmuxPane: '%' + (2 * index), main: '%' + (2 * index + 1),
});
const target = address(12);
const first = historyKey('ns1', '123:456', target);
const second = historyKey('ns1', '987:654', target);
const value = recordVisit('', first, target.tmuxSession, address(1), [], now);
assert.equal(readHistory(value, first, now).length, 1);
for (const other of [
  second, historyKey('ns2', '123:456', target), historyKey('ns1', '123:457', target),
  historyKey('ns1', '123:456', { ...target, tmuxPane: '%888' }),
  historyKey('ns1', '123:456', { ...target, id: 'changed' }),
]) assert.deepEqual(readHistory(value, other, now), []);
assert.deepEqual(readHistory(value, first, now + 86_400_000), []);
assert.deepEqual(readHistory(value, first, now - 1), []);
assert.deepEqual(readHistory('bad-option', first, now), []);
const both = recordVisit(value, second, target.tmuxSession, address(2), [], now);
assert.equal(readHistory(both, first, now)[0].id, 'thread-1');
assert.equal(readHistory(both, second, now)[0].id, 'thread-2');
const next = recordVisit(both, second, target.tmuxSession, undefined, [], now);
assert.equal(readHistory(next, first, now)[0].id, 'thread-1');
assert.deepEqual(readHistory(next, second, now), []);
const older = Array.from({ length: 20 }, (_, i) => ({ ...address(i), origin: second, at: now - i }));
const full = recordVisit(both, second, target.tmuxSession, address(3), older, now);
const items = readHistory(full, second, now);
assert.equal(items.length, 8);
assert.equal(new Set(items.map(s => s.tmuxSession)).size, 8);
assert.equal(items[0].id, 'thread-3');
assert.ok(!items.some(item => item.tmuxSession === target.tmuxSession));
assert.ok(full.length <= 16384);
const pages = new OverlayStack();
const pending = pages.openHistory();
pages.open('help');
assert.equal(pages.history, pending, 'a history read can finish underneath help');
pending.entries = items;
pending.loading = false;
pages.back();
pending.selected = 1;
pages.open('inspection');
pages.page = 2;
pages.open('help');
pages.page = 4;
pages.back();
assert.equal(pages.name, 'inspection');
assert.equal(pages.page, 2);
pages.back();
assert.equal(pages.name, 'history');
assert.equal(pages.history.entries[pages.history.selected], items[1]);
pages.reset();
assert.equal(pages.history, undefined, 'closing the tab invalidates outstanding results');
for (const page of ['agents', 'plan']) {
  pages.open(page);
  pages.page = 3;
  pages.open('help');
  pages.open('inspection');
  pages.back();
  assert.equal(pages.name, page);
  assert.equal(pages.page, 3);
  pages.reset();
}
console.log('test-session-history: PASS');
