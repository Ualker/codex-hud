import assert from 'node:assert/strict';
import { PanelOverview } from '../../dist/observer/overview.js';
import { PanelProject } from '../../dist/observer/project.js';
import { PANEL_RETENTION_MS } from '../../dist/utils/idle-policy.js';

const row = { id: 'session', rolloutPath: 'bound.jsonl' };
const result = { sessions: [row], updatedAt: new Date() };
let visible = true, releases = 0, renders = 0;
const watches = [];
const overview = new PanelOverview({
  visible: () => visible, priority: () => [row.id],
  watch: paths => watches.push(paths),
  releaseRows: () => releases++, render: () => renders++,
});
const collector = {
  async refresh(priority) {
    assert.equal(priority[0], row.id);
    return result;
  },
  hasPendingChanges: () => false,
};
overview.collector = collector;
const plan = { deepIdle: false, overviewMs: 5000 };
await overview.cache.refresh(true);
assert.deepEqual(watches, [['bound.jsonl']]);
overview.schedule();
visible = false;
overview.hide();
assert.deepEqual(watches.at(-1), []);
overview.tick(Date.now() + PANEL_RETENTION_MS / 2, plan);
assert.equal(overview.cache.get(), result);
visible = true;
await overview.cache.refresh(true);
overview.tick(Date.now(), plan);
assert.equal(releases, 0);
assert.equal(watches.length, 3);

// A scan still running when the user closes the panel must not repopulate
// either the file watchers or the snapshot after the grace period.
let finish;
collector.refresh = () => new Promise(resolve => { finish = resolve; });
const pending = overview.cache.refresh(true);
visible = false;
overview.hide();
overview.tick(Date.now() + PANEL_RETENTION_MS, plan);
assert.equal(overview.collector, undefined);
assert.equal(releases, 1);
visible = true;
const fresh = { ...result, sessions: [{ id: 'new', rolloutPath: 'new.jsonl' }] };
overview.collector = { refresh: async () => fresh };
await overview.cache.refresh(true);
finish(result);
await pending;
assert.equal(overview.cache.get(), fresh);
assert.deepEqual(watches.at(-1), ['new.jsonl']);
assert.equal(renders, 0);

const project = new PanelProject('/demo', '/demo', {});
let scans = 0;
project.collect = async () => {
  scans++;
  project.dirty = false;
  return { ...project.snapshot, collectedAt: new Date(1) };
};
project.git.loader = async () => ({ isGitRepo: true, branch: 'main' });
await project.open();
project.close();
project.tick(Date.now() + PANEL_RETENTION_MS / 2, plan);
assert.equal(project.gitStatus.branch, 'main');
await project.open();
assert.equal(scans, 1);
project.close();
project.tick(Date.now() + PANEL_RETENTION_MS, plan);
assert.equal(project.gitStatus.isGitRepo, false);
assert.equal(project.snapshot.collectedAt.getTime(), 0);
await project.open();
assert.equal(scans, 2);
assert.equal(project.gitStatus.branch, 'main');
console.log('test-panel-retention: PASS (warm reopen, idle release, late scan, fresh reopen)');
