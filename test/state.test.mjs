import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { promises } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStateStore, StateError, TASK_STATUSES } from '../src/state.mjs';

const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url));
const projects = ['alpha', 'beta'].map(id => ({ id, name: id, defaultRelayMode: 'summary_path' }));
const input = { projectId: 'alpha', title: 'Synthetic task', expectedPattern: 'demo*.md' };
const report = { projectId: 'alpha', fileName: 'demo.md', verdict: 'APPROVED', summary: 'All checks passed' };
const running = { ...input, dispatchImmediately: true };
const error = code => ({ name: 'StateError', code, message: code });

async function setup(t, configured = projects) {
  const root = await fs.mkdtemp(path.join(fixtures, 'state-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const stateFile = path.join(root, 'state.json');
  const store = createStateStore({ stateFile, projects: configured });
  await store.load();
  return { store, root, stateFile };
}

test('queued dispatch and immediate dispatch persist with isolated snapshots', async t => {
  const { store, stateFile, root } = await setup(t);
  const task = await store.createTask(input);
  assert.equal(task.status, TASK_STATUSES.QUEUED);
  assert.equal(task.dispatchedAt, null);
  await assert.rejects(store.completeTask(task.id, { report }), error('INVALID_TRANSITION'));
  await assert.rejects(store.relayTask(task.id), StateError);
  await store.dispatchTask(task.id);
  await assert.rejects(store.dispatchTask(task.id), error('INVALID_TRANSITION'));
  const other = await store.createTask({ ...running, projectId: 'beta' });
  assert.equal(other.status, 'RUNNING');
  assert.equal(other.createdAt, other.dispatchedAt);
  assert.deepEqual(store.getRunningTasksForProject('alpha').map(row => row.id), [task.id]);
  store.getSnapshot().tasks.length = 0;
  store.getTask(other.id).title = 'Mutated';
  assert.equal(store.getTask(other.id).title, input.title);
  assert.deepEqual(JSON.parse(await fs.readFile(stateFile, 'utf8')), store.getSnapshot());
  await store.save();
  const next = createStateStore({ stateFile, projects });
  await next.load();
  assert.deepEqual(next.getSnapshot(), store.getSnapshot());
  assert.deepEqual(await fs.readdir(root), ['state.json']);
});

test('editing whitelist, recomputation, double relay and explicit reopen', async t => {
  const { store } = await setup(t);
  const { id } = await store.createTask(running);
  const ready = await store.completeTask(id, { report, source: 'watcher', notes: 'test' });
  assert.equal(ready.source, 'watcher');
  assert.equal(ready.status, 'READY_TO_RELAY');
  assert.equal(ready.relayPayload.split('\n').length, 4);
  assert.match(ready.relayPayload, /APPROVED.*All checks passed/);
  const changed = await store.updateTask(id, {
    title: 'Updated', relayTarget: 'Planner', relayMode: 'ack_only', notes: 'changed',
    expectedPattern: 'demo.md', projectId: 'beta', status: 'QUEUED', relayCount: 100, id: 'other',
  });
  assert.equal(changed.relayPayload.split('\n').length, 1);
  assert.match(changed.relayPayload, /Updated/);
  assert.equal(changed.projectId, 'alpha');
  assert.equal(changed.status, 'READY_TO_RELAY');
  assert.equal(changed.relayCount, 0);
  assert.equal(changed.notes, 'changed');
  await assert.rejects(store.updateTask(id, { relayMode: 'wrong' }), error('INVALID_RELAY_MODE'));
  const [first, second] = await Promise.allSettled([store.relayTask(id), store.relayTask(id)]);
  assert.equal(first.value.relayCount, 1);
  assert.equal(second.reason.code, 'ALREADY_RELAYED');
  await assert.rejects(store.relayTask(id), error('ALREADY_RELAYED'));
  await assert.rejects(store.updateTask(id, { title: 'Locked' }), StateError);
  await assert.rejects(store.reopenTask(id), error('CONFIRM_REQUIRED'));
  await assert.rejects(store.reopenTask(id, { confirm: 1 }), error('CONFIRM_REQUIRED'));
  const reopened = await store.reopenTask(id, { confirm: true });
  assert.equal(reopened.relayCount, 1);
  assert.equal(reopened.status, 'READY_TO_RELAY');
  assert.equal((await store.relayTask(id)).relayCount, 2);
});

test('binding consumes unmatched report, is unique per project, and is released by deletion', async t => {
  const { store } = await setup(t);
  const a = await store.createTask(running);
  const b = await store.createTask(running);
  const c = await store.createTask({ ...running, projectId: 'beta' });
  await store.addUnmatchedReport(report);
  await store.completeTask(a.id, { report });
  assert.equal(store.getSnapshot().unmatchedReports.length, 0);
  await store.relayTask(a.id);
  await assert.rejects(store.completeTask(b.id, { report }), error('REPORT_ALREADY_BOUND'));
  await assert.rejects(store.completeTask(c.id, { report }), error('INVALID_REPORT'));
  await store.completeTask(c.id, { report: { ...report, projectId: 'beta' } });
  await store.deleteTask(a.id);
  assert.equal(store.getTask(a.id), null);
  await store.completeTask(b.id, { report });
  await assert.rejects(store.dispatchTask(a.id), error('TASK_NOT_FOUND'));
});

const shared = [
  { ...projects[0], reportsDir: './box' },
  { ...projects[1], reportsDir: 'demo/../box' },
  { ...projects[0], id: 'gamma', reportsDir: 'other' },
];

test('shared tray deduplicates and consumes across siblings, never across different inboxes', async t => {
  const { store } = await setup(t, shared);
  const a = await store.createTask(running);
  const b = await store.createTask({ ...running, projectId: 'beta' });
  const c = await store.createTask({ ...running, projectId: 'gamma' });
  const first = await store.addUnmatchedReport({ ...report, projectId: 'beta' });
  const second = await store.addUnmatchedReport(report);
  assert.equal(first.projectId, 'alpha');
  assert.equal(first.id, second.id);
  assert.deepEqual(second.groupProjectIds, ['alpha', 'beta']);
  assert.equal(store.getSnapshot().unmatchedReports.length, 1);
  await assert.rejects(store.completeTask(c.id, { report: second }), error('INVALID_REPORT'));
  const ready = await store.completeTask(b.id, { report: second });
  assert.equal(ready.report.projectId, 'beta');
  assert.deepEqual(store.getSnapshot().unmatchedReports, []);
  await store.relayTask(b.id);
  const alias = process.platform === 'win32' ? 'DEMO.MD' : report.fileName;
  await assert.rejects(store.completeTask(a.id, { report: { ...report, fileName: alias } }), error('REPORT_ALREADY_BOUND'));
  await store.completeTask(c.id, { report: { ...report, projectId: 'gamma' } });
  await store.deleteTask(b.id);
  await store.completeTask(a.id, { report });
});

test('opening an older store merges sibling tray copies and removes bound duplicates', async t => {
  const { store, stateFile } = await setup(t);
  const task = await store.createTask(running);
  await store.completeTask(task.id, { report });
  await store.addUnmatchedReport({ ...report, projectId: 'beta' });
  await store.addUnmatchedReport({ ...report, fileName: 'extra.md' });
  const newest = await store.addUnmatchedReport({ ...report, projectId: 'beta', fileName: 'extra.md' });
  const upgraded = createStateStore({ stateFile, projects: shared });
  const { unmatchedReports } = await upgraded.load();
  assert.equal(unmatchedReports.length, 1);
  assert.equal(unmatchedReports[0].id, newest.id);
  assert.equal(unmatchedReports[0].projectId, 'alpha');
});

test('setProjects serializes with writes, refreshes ready payloads and preserves removed projects and history', async t => {
  const { store, stateFile } = await setup(t, shared);
  const ready = await store.createTask(running);
  const removed = await store.createTask({ ...running, projectId: 'beta' });
  const active = await store.createTask(running);
  const history = await store.createTask(running);
  await store.completeTask(history.id);
  await store.relayTask(history.id);
  await store.addUnmatchedReport({ ...report, fileName: 'unbound.md' });
  await store.recordSeenFile('alpha::demo.md', { isComplete: true, size: 120, mtimeMs: 123 });
  const before = store.getSnapshot();
  const updated = [{ ...shared[0], name: 'New Alpha' }, { ...shared[2], reportsDir: './box' }];
  const [completed] = await Promise.all([
    store.completeTask(ready.id, { report }),
    store.setProjects(updated),
  ]);
  const snapshot = store.getSnapshot();
  assert.equal(snapshot.tasks.length, 4);
  assert.deepEqual(snapshot.unmatchedReports, before.unmatchedReports);
  assert.deepEqual(snapshot.seenFiles, before.seenFiles);
  assert.deepEqual(store.getTask(removed.id), removed);
  assert.deepEqual(store.getTask(active.id), active);
  assert.deepEqual(store.getTask(history.id), before.tasks[3]);
  const after = store.getTask(ready.id);
  assert.match(after.relayPayload, /^\[New Alpha\]/);
  assert.deepEqual({ ...after, relayPayload: completed.relayPayload }, completed);
  assert.deepEqual(JSON.parse(await fs.readFile(stateFile, 'utf8')), snapshot);
  await assert.rejects(store.createTask({ ...running, projectId: 'beta' }), error('UNKNOWN_PROJECT'));
  const gamma = await store.createTask({ ...running, projectId: 'gamma' });
  await store.completeTask(gamma.id, { report: snapshot.unmatchedReports[0] });
  assert.deepEqual(store.getSnapshot().unmatchedReports, []);
  await store.setProjects(shared);
  await store.completeTask(removed.id);
  assert.equal(store.getTask(removed.id).status, 'READY_TO_RELAY');
});

test('manual paste tasks can finish without files', async t => {
  const { store } = await setup(t);
  const { id } = await store.createTask({
    ...running, relayMode: 'full_paste', targetAgent: 'Runner', targetThread: 'alpha', relayTarget: 'Planner',
  });
  assert.match((await store.completeTask(id)).relayPayload, /Runner\/alpha.*Planner/);
});

test('concurrent writes keep seen metadata and 50 most recent distinct unmatched reports', async t => {
  const { store, stateFile } = await setup(t);
  const key = 'alpha::demo.md';
  await Promise.all([
    store.recordSeenFile(key, { size: 42, mtimeMs: 13, isComplete: true }),
    ...Array.from({ length: 51 }, (_, i) => store.addUnmatchedReport({ ...report, fileName: i + '.md' })),
  ]);
  store.getSeenFile(key).size = 0;
  assert.equal(store.getSeenFile(key).size, 42);
  const item = await store.addUnmatchedReport({ ...report, fileName: '1.md', summary: 'Revised' });
  const rows = store.getSnapshot().unmatchedReports;
  assert.equal(rows.length, 50);
  assert.equal(rows[0].summary, 'Revised');
  assert.equal(rows.filter(r => r.fileName === '1.md').length, 1);
  assert.ok(!rows.some(r => r.fileName === '0.md'));
  await store.dismissUnmatchedReport(item.id);
  assert.equal(store.getSnapshot().unmatchedReports.length, 49);
  assert.deepEqual(JSON.parse(await fs.readFile(stateFile, 'utf8')), store.getSnapshot());
});

test('invalid JSON is preserved verbatim next to a clean, usable state', async t => {
  const { store, stateFile, root } = await setup(t);
  await fs.writeFile(stateFile, '{"tasks":[');
  await store.load();
  const corrupt = (await fs.readdir(root)).filter(name => /^state\.json\.corrupt\.\d+$/.test(name));
  assert.equal(corrupt.length, 1);
  assert.equal(await fs.readFile(path.join(root, corrupt[0]), 'utf8'), '{"tasks":[');
  assert.deepEqual(JSON.parse(await fs.readFile(stateFile, 'utf8')).tasks, []);
  await store.createTask(input);
  assert.equal(store.getSnapshot().tasks.length, 1);
});

test('atomic rename retries transient Windows locks using the same synced temp file', async t => {
  const { store, stateFile } = await setup(t);
  const original = promises.rename;
  const attempts = [];
  promises.rename = async (from, to) => {
    attempts.push(from);
    assert.equal(to, stateFile);
    assert.ok(from.startsWith(stateFile + '.' + process.pid + '.'));
    assert.match(from, /\.\d+\.tmp$/);
    if (attempts.length <= 2) {
      throw Object.assign(new Error('locked'), { code: attempts.length === 1 ? 'EPERM' : 'EBUSY' });
    }
    return original(from, to);
  };
  syncBuiltinESMExports();
  try {
    const task = await store.createTask(input);
    assert.equal(attempts.length, 3);
    assert.equal(new Set(attempts).size, 1);
    assert.equal(JSON.parse(await fs.readFile(stateFile, 'utf8')).tasks[0].id, task.id);
  } finally {
    promises.rename = original;
    syncBuiltinESMExports();
  }
});

test('failed disk write leaves memory unchanged and queue usable', async t => {
  const { store, stateFile, root } = await setup(t);
  const backup = path.join(root, 'saved.json');
  await fs.rename(stateFile, backup);
  await fs.mkdir(stateFile);
  await assert.rejects(store.createTask(input));
  assert.equal(store.getSnapshot().tasks.length, 0);
  assert.ok(!(await fs.readdir(root)).some(name => name.endsWith('.tmp')));
  await fs.rmdir(stateFile);
  await fs.rename(backup, stateFile);
  await store.createTask(input);
  assert.equal(store.getSnapshot().tasks.length, 1);
});
