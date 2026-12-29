import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { promises as fsp } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateConfig } from '../src/config.mjs';
import { createStateStore } from '../src/state.mjs';
import { createReportWatcher } from '../src/watcher.mjs';

const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url));
const name = '2026-04-12_01_runner_check.md';
const text = await fsp.readFile(path.join(fixtures, name), 'utf8');
const partial = await fsp.readFile(path.join(fixtures, '2026-04-12_03_runner_partial.md'), 'utf8');

async function until(predicate, label) {
  const deadline = Date.now() + 4000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'Timed out waiting for ' + label);
    await delay(10);
  }
}

async function setup(t, overrides = {}) {
  const root = await fsp.mkdtemp(path.join(fixtures, 'watch-'));
  const config = validateConfig({
    projects: ['alpha', 'beta', 'absent'].map(id => ({
      id, name: id, color: '#abcdef', defaultRelayMode: 'summary_path', reportsDir: id,
    })),
    watcher: {
      debounceMs: 25, quiescenceMs: 25, partialPollIntervalMs: 70, partialMaxWaitMs: 1000,
      ...overrides,
    },
  }, root);
  const store = createStateStore(config);
  const events = [];
  const watcher = createReportWatcher({
    config, stateStore: store, onEvent: (type, data) => events.push({ type, ...data }),
  });
  t.after(async () => {
    await watcher.stop();
    await fsp.rm(root, { recursive: true, force: true });
  });
  await fsp.mkdir(path.join(root, 'alpha'));
  await fsp.mkdir(path.join(root, 'beta'));
  await store.load();
  return {
    watcher, store, events,
    count: type => events.filter(e => e.type === type).length,
    file: (fileName, projectId = 'alpha') => path.join(root, projectId, fileName),
    task: (pattern = name, extra = {}) => store.createTask({
      projectId: 'alpha', title: 'Test', expectedPattern: pattern, dispatchImmediately: true, ...extra,
    }),
  };
}

// Replace only the event source. Keep real Windows stat, reads and atomic state writes.
async function controlledStart(watcher) {
  const callbacks = new Map();
  const original = fs.watch;
  let closed = 0;
  fs.watch = (dir, options, callback) => {
    assert.deepEqual(options, { persistent: true, recursive: false });
    callbacks.set(path.basename(dir), callback);
    const handle = new EventEmitter();
    handle.close = () => { ++closed; };
    return handle;
  };
  syncBuiltinESMExports();
  try {
    await watcher.start();
  } finally {
    fs.watch = original;
    syncBuiltinESMExports();
  }
  return {
    notify: fileName => callbacks.get('alpha')('change', fileName),
    closed: () => closed,
  };
}

test('real watch handles duplicate events and missing directories without touching reports', async t => {
  const { file, watcher, store, task, events, count } = await setup(t);
  const first = await task();
  const second = await task();
  const other = await task(name, { projectId: 'beta' });
  await watcher.start();
  assert.equal(watcher.getStatuses().find(p => p.projectId === 'absent').watcherStatus, 'MISSING_DIR');
  assert.ok(events.some(e => e.type === 'watcher:status' && e.watcherStatus === 'MISSING_DIR'));
  await assert.rejects(fsp.stat(file('', 'absent')), { code: 'ENOENT' });
  for (const ignored of ['README.md', 'readme.MD', 'demo.txt', 'work.md.tmp', 'work.md.part']) {
    await fsp.writeFile(file(ignored), text);
  }
  for (let i = 0; i < 4; ++i) await fsp.writeFile(file(name), text);
  const before = await fsp.stat(file(name));
  await until(() => count('task:ready'), 'real filesystem notifications');
  assert.equal(store.getTask(first.id).status, 'READY_TO_RELAY');
  assert.equal(store.getTask(first.id).source, 'watcher');
  assert.equal(store.getTask(first.id).report.filePath, file(name));
  assert.equal((await fsp.stat(file(name))).mtimeMs, before.mtimeMs);
  assert.equal(await fsp.readFile(file(name), 'utf8'), text);
  await fsp.writeFile(file(name), text + '\n');
  await until(() => store.getSeenFile('alpha::' + name)?.size === before.size + 1, 'second version');
  assert.equal(count('task:ready'), 1);
  assert.equal(count('report:unmatched'), 0);
  assert.equal(count('watcher:error'), 0);
  assert.equal(store.getTask(second.id).status, 'RUNNING');
  assert.equal(store.getTask(other.id).status, 'RUNNING');
  assert.deepEqual(Object.keys(store.getSnapshot().seenFiles), ['alpha::' + name]);
});

test('partial write is deferred and a missing final event is recovered by polling', async t => {
  const { file, watcher, store, task, count } = await setup(t);
  const running = await task();
  const source = await controlledStart(watcher);
  await fsp.writeFile(file(name), partial);
  source.notify(name);
  await until(() => count('report:partial'), 'partial');
  assert.equal(store.getTask(running.id).status, 'RUNNING');
  assert.equal(store.getSeenFile('alpha::' + name), null);
  await fsp.appendFile(file(name), ' YELLOW\nRecommendation: ROTATE\n');
  await until(() => count('task:ready'), 'poll completion');
  assert.match(store.getTask(running.id).relayPayload, /建议轮换新线程/);
  assert.equal(count('report:partial'), 1);
  assert.equal(count('task:ready'), 1);
});

test('startup silently records old and idle files, recovers offline work, skips unchanged on restart', async t => {
  const { file, watcher, store, task, count } = await setup(t);
  const old = await task('old.md');
  const current = await task();
  await fsp.writeFile(file('old.md'), text);
  const earlier = new Date(Date.now() - 60000);
  await fsp.utimes(file('old.md'), earlier, earlier);
  await fsp.writeFile(file('idle.md', 'beta'), text);
  await fsp.writeFile(file(name), text);
  await watcher.start();
  await until(() => Object.keys(store.getSnapshot().seenFiles).length === 3, 'startup scan');
  assert.equal(store.getTask(old.id).status, 'RUNNING');
  assert.equal(store.getTask(current.id).status, 'READY_TO_RELAY');
  assert.equal(count('report:unmatched'), 0);
  await watcher.stop();
  await store.deleteTask(current.id);
  const next = await task();
  await watcher.start();
  await delay(180);
  assert.equal(store.getTask(next.id).status, 'RUNNING');
  assert.equal(count('task:ready'), 1);
  assert.equal(count('report:unmatched'), 0);
});

test('startup stays silent for unrelated reports inside a running task time window', async t => {
  const { file, watcher, store, task, count } = await setup(t);
  const running = await task('different-*.md');
  await fsp.writeFile(file(name), text);
  await watcher.start();
  await until(() => store.getSeenFile('alpha::' + name)?.isComplete, 'silent startup scan');
  await watcher.stop();
  assert.equal(store.getTask(running.id).status, 'RUNNING');
  assert.equal(count('report:unmatched'), 0);
  assert.deepEqual(store.getSnapshot().unmatchedReports, []);
});

test('live unmatched reports enter tray, while queued and stale tasks remain unchanged', async t => {
  const { file, watcher, store, task, count } = await setup(t, { scanExistingOnStart: false });
  const queued = await task(name, { dispatchImmediately: false });
  const running = await task('old.md');
  await fsp.writeFile(file('old.md'), text);
  const old = new Date(Date.now() - 30000);
  await fsp.utimes(file('old.md'), old, old);
  const source = await controlledStart(watcher);
  await delay(100);
  assert.equal(count('report:unmatched'), 0);
  await fsp.writeFile(file(name), text);
  for (let i = 0; i < 8; ++i) source.notify(null);
  await until(() => count('report:unmatched') === 2, 'null filename rescan');
  assert.equal(store.getSnapshot().unmatchedReports.length, 2);
  assert.equal(store.getTask(queued.id).status, 'QUEUED');
  assert.equal(store.getTask(running.id).status, 'RUNNING');
  source.notify(name);
  await delay(130);
  assert.equal(count('report:unmatched'), 2);
});

test('exact outranks glob, then session or agent bonus, then dispatch FIFO', async t => {
  const { file, watcher, store, task, count } = await setup(t);
  const oldest = await task('*.md');
  const session = await task('*.md', { targetThread: 'DEMO-RUN' });
  const agent = await task('*.md', { targetAgent: 'Runner' });
  const exact = await task(name.toUpperCase());
  const last = await task('*.md');
  await watcher.start();
  const winners = [exact, session, agent, oldest, last];
  for (const [i, winner] of winners.entries()) {
    const fileName = name.replace('_01_', '_0' + (i + 1) + '_');
    await fsp.writeFile(file(fileName), text);
    await until(() => count('task:ready') === i + 1, fileName);
    assert.equal(store.getTask(winner.id).report.fileName, fileName);
  }
});

test('simultaneous completions use distinct running tasks', async t => {
  const { file, watcher, task, count, store } = await setup(t);
  await task('*.md');
  await task('*.md');
  await watcher.start();
  await Promise.all(['one.md', 'two.md'].map(n => fsp.writeFile(file(n), text)));
  await until(() => count('task:ready') === 2, 'two bindings');
  assert.deepEqual(store.getSnapshot().tasks.map(t => t.report.fileName).sort(), ['one.md', 'two.md']);
  assert.equal(count('watcher:error'), 0);
});

test('bounded head and tail read supports large reports, rejects more than 512 KiB', async t => {
  const { file, watcher, store, task, count, events } = await setup(t);
  const running = await task();
  await watcher.start();
  const header = 'Session: wide\n';
  const build = size => header + 'x'.repeat(size - Buffer.byteLength(header + '\n' + text)) + '\n' + text;
  await fsp.writeFile(file('oversize.md'), build(512 * 1024 + 1));
  await fsp.writeFile(file(name), build(512 * 1024));
  await until(() => count('task:ready') && count('watcher:error'), 'size guard');
  assert.equal(store.getTask(running.id).report.size, 512 * 1024);
  assert.equal(store.getTask(running.id).report.session, 'wide');
  assert.equal(events.find(e => e.type === 'watcher:error').error, 'REPORT_TOO_LARGE');
  assert.equal(count('report:unmatched'), 0);
});

test('polling expires and stop cancels handles, debounces, rescans and long quiescence timers', async t => {
  const { file, watcher, count } = await setup(t, { partialMaxWaitMs: 180 });
  const source = await controlledStart(watcher);
  await fsp.writeFile(file(name), '');
  source.notify(name);
  await until(() => count('report:partial'), 'empty file');
  await delay(260);
  await fsp.writeFile(file(name), text);
  await delay(180);
  assert.equal(count('report:unmatched'), 0);
  source.notify(name);
  source.notify(null);
  await watcher.stop();
  assert.equal(source.closed(), 2);
  await delay(120);
  assert.equal(count('report:unmatched'), 0);

  const slow = await setup(t, { quiescenceMs: 60000 });
  await fsp.writeFile(slow.file(name), text);
  await slow.watcher.start();
  await delay(100);
  const start = Date.now();
  await slow.watcher.stop();
  assert.ok(Date.now() - start < 1000);
});

test('transient EBUSY and EACCES recover, persistent locks stop after five retries', async t => {
  const { file, watcher, count, events, store, task } = await setup(t);
  const running = await task();
  const source = await controlledStart(watcher);
  const locked = 'locked.md';
  await fsp.writeFile(file(name), text);
  await fsp.writeFile(file(locked), text);
  const allowedSkew = new Date(Date.parse(running.dispatchedAt) - 4000);
  await fsp.utimes(file(name), allowedSkew, allowedSkew);
  const original = fsp.open;
  let attempts = 0;
  let persistent = 0;
  fsp.open = async (target, mode, ...args) => {
    if (target === file(name) || target === file(locked)) {
      assert.equal(mode, 'r');
      if (target === file(locked)) {
        persistent++;
        throw Object.assign(new Error('locked'), { code: 'EACCES' });
      }
      if (++attempts <= 2) {
        throw Object.assign(new Error('busy'), { code: attempts === 1 ? 'EBUSY' : 'EACCES' });
      }
    }
    return original(target, mode, ...args);
  };
  try {
    source.notify(name);
    source.notify(locked);
    await until(() => count('watcher:error') && count('task:ready'), 'bounded read retries');
    assert.equal(store.getTask(running.id).status, 'READY_TO_RELAY');
    assert.equal(attempts, 3);
    assert.equal(persistent, 6);
    assert.equal(events.find(e => e.type === 'watcher:error').error, 'EACCES');
  } finally {
    fsp.open = original;
  }
});

test('a file changing during quiescence cannot bind from a single stat', async t => {
  const { file, watcher, count, task, store } = await setup(t, { quiescenceMs: 70 });
  const source = await controlledStart(watcher);
  const running = await task();
  await fsp.writeFile(file(name), text);
  const original = fsp.stat;
  let reads = 0;
  fsp.stat = async (target, ...args) => {
    const info = await original(target, ...args);
    if (target === file(name) && ++reads === 1) await fsp.appendFile(target, '\n');
    return info;
  };
  try {
    source.notify(name);
    await until(() => count('report:partial'), 'changed size');
    assert.equal(store.getTask(running.id).status, 'RUNNING');
    await until(() => count('task:ready'), 'stable file');
    assert.ok(reads >= 4);
  } finally {
    fsp.stat = original;
  }
});

test('watcher source restricts directory operations to read-only APIs', async () => {
  const source = await fsp.readFile(new URL('../src/watcher.mjs', import.meta.url), 'utf8');
  const methods = [...source.matchAll(/\bfs\.(\w+)\(/g)].map(match => match[1]);
  assert.deepEqual([...new Set(methods)].sort(), ['open', 'readdir', 'stat']);
  assert.equal(methods.filter(m => m === 'open').length, 1);
  assert.match(source, /fs\.open\(filePath, 'r'\)/);
  assert.doesNotMatch(source, /\bhandle\.(?:write|writeFile|truncate|chmod|chown|utimes)/);
});
