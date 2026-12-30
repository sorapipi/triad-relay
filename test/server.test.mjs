import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { promises } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { setTimeout as delay } from 'node:timers/promises';
import { validateConfig } from '../src/config.mjs';
import { parseRoutingCard } from '../src/parser.mjs';
import { createStateStore } from '../src/state.mjs';
import { createReportWatcher } from '../src/watcher.mjs';
import { createRelayServer } from '../src/server.mjs';
import { createNotifier } from '../src/notify.mjs';

const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url));
const csp = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; manifest-src 'self'; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const input = {
  projectId: 'alpha', title: 'Check', targetAgent: 'Runner', targetThread: 'demo-run',
  relayTarget: 'Planner', expectedPattern: '*_runner_*.md', instructionText: 'Check example',
};
const fileName = '2026-04-12_01_runner_check.md';

function secure(res) {
  assert.equal(res.headers['content-security-policy'], csp);
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.equal(res.headers['x-frame-options'], 'DENY');
  assert.equal(res.headers['referrer-policy'], 'no-referrer');
  assert.equal(res.headers['cache-control'], 'no-store');
}

function request(port, route, method = 'GET', body, headers = {}, chunked = false) {
  return new Promise((resolve, reject) => {
    const payload = typeof body === 'string' ? body : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port, method, path: route, agent: false,
      headers: {
        ...(payload !== undefined && { 'Content-Type': 'application/json' }),
        ...(payload !== undefined && !chunked && { 'Content-Length': Buffer.byteLength(payload) }),
        ...headers,
      },
    }, res => {
      const parts = [];
      res.on('data', part => parts.push(part));
      res.on('end', () => {
        const bytes = Buffer.concat(parts);
        resolve({ res, bytes, get text() { return bytes.toString('utf8'); } });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    if (chunked) {
      req.write(payload.slice(0, 100));
      req.write(payload.slice(100));
      req.end();
    } else req.end(payload);
  });
}

async function setup(t, notifier, enabled = true, shared = false, hot = false) {
  const root = await fs.mkdtemp(path.join(fixtures, 'server-'));
  const alpha = {
    id: 'alpha', name: 'Alpha', color: '#aabbcc', reportsDir: 'inbox', defaultRelayMode: 'summary_path',
  };
  const projects = [alpha];
  if (shared) {
    projects.push({
      ...alpha, id: 'beta', name: 'Beta', reportsDir: './inbox', workspace: 'hidden-folder',
      threads: { codex: 'demo-run', orchestratorHub: 'demo-hub', reportsDir: 'hidden-folder' },
    }, { ...alpha, id: 'gamma', reportsDir: 'other' });
  }
  const rawConfig = {
    server: { port: 0 }, notifications: { enabled },
    watcher: { debounceMs: 20, quiescenceMs: 20, partialPollIntervalMs: 50 },
    projects,
  };
  const config = validateConfig(rawConfig, root);
  const configPath = hot ? path.join(root, 'config.json') : undefined;
  if (hot) await fs.writeFile(configPath, JSON.stringify(rawConfig));
  const stateStore = createStateStore(config);
  const watcher = createReportWatcher({
    config, stateStore, onEvent: (event, data) => server.broadcast(event, data),
  });
  const server = createRelayServer({ config, configPath, stateStore, watcher, notifier, version: 'test' });
  t.after(async () => {
    await server.stop();
    await watcher.stop();
    await fs.rm(root, { recursive: true, force: true });
  });
  const inbox = config.projects[0].reportsDir;
  await fs.mkdir(inbox);
  await stateStore.load();
  const { port, url, host } = await server.start();
  assert.equal(host, '127.0.0.1');
  assert.equal(url, 'http://127.0.0.1:' + port);
  assert.equal(server.getUrl(), url);
  await watcher.start();

  async function api(status, route, method, body, headers, chunked) {
    const { res, text } = await request(port, '/api/' + route, method, body, headers, chunked);
    secure(res);
    assert.equal(res.statusCode, status, route + ' ' + text.slice(0, 200));
    assert.match(res.headers['content-type'], /^application\/json/);
    const data = JSON.parse(text);
    if (status >= 400) {
      assert.deepEqual(Object.keys(data), ['error']);
      assert.ok(data.error.message);
      return data.error.code;
    }
    return data;
  }
  return { api, stateStore, server, watcher, config, inbox, port, url, root, rawConfig, configPath };
}

async function atomicSave(file, data) {
  await fs.writeFile(file + '.tmp', JSON.stringify(data));
  await fs.rename(file + '.tmp', file);
}

async function stream(port) {
  const req = http.get({ host: '127.0.0.1', port, path: '/api/events', agent: false });
  const [res] = await once(req, 'response');
  secure(res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'text/event-stream; charset=utf-8');
  res.setEncoding('utf8');
  res.setTimeout(5000, () => res.destroy(new Error('SSE timeout')));
  const chunks = res[Symbol.asyncIterator]();
  let buffer = '';
  let last = 0;
  async function next(event) {
    while (!buffer.includes('\n\n')) {
      const chunk = await chunks.next();
      assert.equal(chunk.done, false);
      buffer += chunk.value;
    }
    const end = buffer.indexOf('\n\n');
    const [id, type, data] = buffer.slice(0, end).split('\n');
    buffer = buffer.slice(end + 2);
    assert.match(id, /^id: \d+$/);
    assert.ok(Number(id.slice(4)) > last);
    last = Number(id.slice(4));
    assert.equal(type, 'event: ' + event);
    assert.match(data, /^data: /);
    return JSON.parse(data.slice(6));
  }
  return { res, next, end: () => chunks.next() };
}

test('thread registration preserves the raw file, broadcasts once and serializes concurrent edits', async t => {
  const { api, port, configPath, root, rawConfig, watcher } = await setup(t, undefined, true, true, true);
  const route = 'projects/beta/threads';
  const beta = rawConfig.projects[1];
  beta.category = 'example';
  rawConfig.extra = { nested: true };
  await fs.writeFile(configPath, '\uFEFF' + JSON.stringify(rawConfig, null, 2).replaceAll('\n', '\r\n'));
  await api(200, 'config/reload', 'POST');
  const { next } = await stream(port);
  await next('snapshot');
  const before = await fs.stat(configPath);
  const original = watcher.reload;
  let reloads = 0;
  watcher.reload = async config => { ++reloads; await original(config); };
  const result = await api(200, route, 'PATCH', { agent: 'claude', thread: ' CI/CD ' });
  assert.equal(result.ok, true);
  assert.deepEqual(result.project.threads, { codex: 'demo-run', orchestratorHub: 'demo-hub', claude: 'CI/CD' });
  assert.doesNotMatch(JSON.stringify(result), /workspace|reportsDir|hidden-folder|category|stateFile|dirKey/);
  assert.deepEqual((await next('snapshot')).projects[1], result.project);
  assert.notEqual((await fs.stat(configPath)).ino, before.ino);
  await delay(480);
  assert.equal(reloads, 0);
  // A duplicate snapshot or a config:reloaded echo would precede this frame.
  await api(200, route, 'PATCH', { agent: 'codex', thread: '' });
  assert.equal((await next('snapshot')).projects[1].threads.codex, '');
  await Promise.all(['antigravity', 'orchestratorHub'].map(agent =>
    api(200, route, 'PATCH', { agent, thread: agent + '-new' })));
  await next('snapshot');
  const current = (await next('snapshot')).projects[1];
  Object.assign(beta.threads, { claude: 'CI/CD', codex: '', antigravity: 'antigravity-new', orchestratorHub: 'orchestratorHub-new' });
  const saved = await fs.readFile(configPath, 'utf8');
  assert.match(saved, /^\uFEFF\{\r\n/);
  assert.deepEqual(JSON.parse(saved.slice(1)), rawConfig);
  assert.deepEqual((await api(200, 'state')).projects[1], current);
  assert.equal((await fs.readdir(root)).some(f => f.endsWith('.tmp')), false);
  beta.name = 'Renamed';
  await atomicSave(configPath, rawConfig);
  assert.equal((await next('snapshot')).projects[1].name, 'Renamed');
  await next('config:reloaded');
  assert.equal(reloads, 1);
});

test('registration retries transient rename locks and preserves competing editor changes', async t => {
  const { api, configPath, root, rawConfig } = await setup(t, undefined, true, false, true);
  const route = 'projects/alpha/threads';
  const body = { agent: 'codex', thread: 'work' };
  const rename = promises.rename;
  const attempts = [];
  const editor = JSON.stringify({ ...rawConfig, category: 'edited' });
  promises.rename = async (from, to) => {
    if (to !== configPath) return rename(from, to);
    attempts.push(from);
    if (attempts.length === 4) await fs.writeFile(configPath, editor);
    if ([1, 2, 4].includes(attempts.length)) {
      throw Object.assign(new Error('locked'), { code: attempts.length === 1 ? 'EPERM' : 'EBUSY' });
    }
    return rename(from, to);
  };
  syncBuiltinESMExports();
  try {
    await api(200, route, 'PATCH', body);
    assert.equal(attempts.length, 3);
    assert.equal(new Set(attempts).size, 1);
    assert.equal(await api(400, route, 'PATCH', { ...body, thread: 'next' }), 'CONFIG_RELOAD_FAILED');
    assert.equal(await fs.readFile(configPath, 'utf8'), editor);
    assert.equal((await fs.readdir(root)).some(f => f.endsWith('.tmp')), false);
    await api(200, route, 'PATCH', body);
    assert.equal(JSON.parse(await fs.readFile(configPath, 'utf8')).category, 'edited');
  } finally {
    promises.rename = rename;
    syncBuiltinESMExports();
  }
});

test('registration rejects unsafe inputs and protected settings without touching disk', async t => {
  const { api, configPath, rawConfig } = await setup(t, undefined, true, false, true);
  const route = 'projects/alpha/threads';
  const body = { agent: 'codex', thread: 'work' };
  const original = await fs.readFile(configPath, 'utf8');
  for (const agent of ['Codex', 'Claude Code', 'AGY', 'constructor', '__proto__', 'workspace', null, 0]) {
    assert.equal(await api(400, route, 'PATCH', { ...body, agent }), 'INVALID_AGENT');
  }
  for (const thread of [1, {}, false, null, '\0', '\t', 'x\n', 'a\u0080', 'a\\b', '/box', ' ~/box',
    'd:/box', 'Z:/', 'x'.repeat(161)]) {
    assert.equal(await api(400, route, 'PATCH', { ...body, thread }), 'INVALID_THREAD');
  }
  for (const key of ['reportsDir', 'workspace', 'stateFile', 'server', 'threads', 'category']) {
    assert.equal(await api(400, route, 'PATCH', { ...body, [key]: 'forbidden' }), 'INVALID_BODY');
  }
  assert.equal(await api(404, 'projects/unknown/threads', 'PATCH', body), 'PROJECT_NOT_FOUND');
  assert.equal(await api(403, route, 'PATCH', body, { Origin: 'http://evil.example' }), 'FORBIDDEN_ORIGIN');
  assert.equal(await api(403, route, 'PATCH', body, { 'Sec-Fetch-Site': 'cross-site' }), 'FORBIDDEN_ORIGIN');
  assert.equal(await api(403, route, 'PATCH', body, { Host: 'evil.example' }), 'FORBIDDEN_HOST');
  assert.equal(await api(415, route, 'PATCH', body, { 'Content-Type': 'text/plain' }), 'UNSUPPORTED_MEDIA_TYPE');
  assert.equal(await api(413, route, 'PATCH', 'x'.repeat(256 * 1024 + 1)), 'PAYLOAD_TOO_LARGE');
  assert.equal(await fs.readFile(configPath, 'utf8'), original);
  const noFile = await setup(t);
  assert.equal(await noFile.api(400, route, 'PATCH', body), 'NO_CONFIG_FILE');
  for (const invalid of ['{"partial":', JSON.stringify({ ...rawConfig, stateFile: 'inbox/unsafe.json' })]) {
    await fs.writeFile(configPath, invalid);
    assert.equal(await api(400, route, 'PATCH', body), 'CONFIG_RELOAD_FAILED');
    assert.equal(await fs.readFile(configPath, 'utf8'), invalid);
    assert.equal((await api(200, 'state')).projects[0].threads, undefined);
  }
  await fs.writeFile(configPath, original);
  const label = 'x'.repeat(160);
  assert.deepEqual((await api(200, route, 'PATCH', { ...body, thread: ' ' + label })).project.threads, { codex: label });
  const parsed = await api(200, 'parse-card', 'POST', { text: 'To: Claude Code\r\nProject: New Team' });
  assert.equal(parsed.fields.projectHint, 'New Team');
  assert.equal(parsed.fields.projectId, '');
  assert.deepEqual(parsed.warnings, ['项目「New Team」尚未在 config.json 登记，请先添加项目与报告盒后再派发，避免发错！']);
});

test('live reload handles overwrites and repeated atomic replacements on one SSE connection', async t => {
  const calls = [];
  const notifier = createNotifier({}, {
    platform: 'win32',
    execFileImpl(file, args, options, done) {
      calls.push([options.env.TRIAD_NOTIFY_TITLE, options.env.TRIAD_NOTIFY_SOUND]);
      done(null);
    },
  });
  const { api, stateStore, configPath, rawConfig, root, port, inbox } = await setup(t, notifier, true, false, true);
  const active = await stateStore.createTask({ ...input, dispatchImmediately: true });
  const ready = await stateStore.createTask({ ...input, dispatchImmediately: true });
  await stateStore.completeTask(ready.id, { report: { projectId: 'alpha', fileName: 'done.md' } });
  await fs.writeFile(path.join(inbox, 'unrelated.md'), 'Session Health: OK');
  const deadline = Date.now() + 3000;
  while (!stateStore.getSeenFile('alpha::unrelated.md')) {
    assert.ok(Date.now() < deadline);
    await delay(10);
  }
  const before = stateStore.getSnapshot();
  const { next } = await stream(port);
  const other = await stream(port);
  await next('snapshot');
  await other.next('snapshot');

  async function saved(write) {
    const start = Date.now();
    await write();
    const snapshot = await next('snapshot');
    const loaded = await next('config:reloaded');
    const elapsed = Date.now() - start;
    t.diagnostic(`${loaded.projectCount} projects in ${elapsed} ms`);
    assert.ok(elapsed < 1000, 'reload must reach the board within one second');
    assert.equal(loaded.projectCount, rawConfig.projects.length);
    assert.deepEqual(loaded.warnings, []);
    assert.equal(snapshot.tasks.find(task => task.id === active.id).status, 'RUNNING');
    assert.equal(snapshot.tasks.find(task => task.id === ready.id).status, 'READY_TO_RELAY');
    assert.deepEqual(snapshot.unmatchedReports, before.unmatchedReports);
    assert.equal(snapshot.projects.every(p => p.watcherStatus === 'WATCHING'), true);
    return snapshot;
  }

  const [alpha] = rawConfig.projects;
  const second = { ...alpha, id: 'beta', name: 'Beta', reportsDir: 'two', threads: { codex: 'CI/CD' } };
  rawConfig.projects.push(second);
  alpha.name = 'Updated';
  rawConfig.notifications.sound = false;
  await fs.mkdir(path.join(root, 'two'));
  const two = await saved(() => fs.writeFile(configPath, JSON.stringify(rawConfig)));
  assert.equal(two.projects[1].threads.codex, 'CI/CD');
  assert.match(two.tasks.find(task => task.id === ready.id).relayPayload, /^\[Updated\]/);
  assert.equal((await other.next('snapshot')).projects.length, 2);
  assert.equal((await other.next('config:reloaded')).projectCount, 2);
  other.res.destroy();
  const beta = await stateStore.createTask({ ...input, projectId: 'beta', dispatchImmediately: true });
  await fs.writeFile(path.join(root, 'two', fileName), 'Session: demo-run\r\n## Session Health\r\nGREEN\r\n');
  assert.equal((await next('task:ready')).task.id, beta.id);
  assert.deepEqual(calls, [['[Beta] 报告已就绪 · 请贴回', '0']]);

  rawConfig.projects.push({ ...second, id: 'gamma', name: 'Gamma', reportsDir: 'three' });
  rawConfig.notifications.enabled = false;
  rawConfig.watcher.ignoredPatterns = ['ignore-*.md'];
  await fs.mkdir(path.join(root, 'three'));
  const three = await saved(() => atomicSave(configPath, rawConfig));
  assert.equal(three.notifications.enabled, false);
  const gamma = await stateStore.createTask({ ...input, projectId: 'gamma', dispatchImmediately: true });
  await fs.writeFile(path.join(root, 'three', 'ignore-me.md'), 'Session Health: OK');
  await fs.writeFile(path.join(root, 'three', fileName), '## Session Health\nGREEN');
  assert.equal((await next('task:ready')).task.id, gamma.id);
  assert.equal(calls.length, 1);
  assert.equal(stateStore.getSeenFile('gamma::ignore-me.md'), null);

  second.threads.codex = '9.7/9.8';
  second.reportsDir = 'moved';
  await fs.mkdir(path.join(root, 'moved'));
  const moved = await saved(() => atomicSave(configPath, rawConfig));
  assert.equal(moved.projects[1].threads.codex, '9.7/9.8');
  await fs.writeFile(path.join(root, 'two', 'old-box.md'), 'Session Health: OK');
  await fs.writeFile(path.join(root, 'moved', 'new-box.md'), 'Session Health: OK');
  assert.equal((await next('report:unmatched')).report.fileName, 'new-box.md');
  await delay(110);
  assert.equal(stateStore.getSeenFile('beta::old-box.md'), null);
  assert.equal((await api(200, 'state')).unmatchedReports.length, 2);
  assert.equal(calls.length, 1);
});

test('malformed JSON and invalid fields keep the old watcher alive and recover automatically', async t => {
  const { api, port, inbox, rawConfig, configPath, stateStore } = await setup(t, undefined, true, false, true);
  const task = await stateStore.createTask({ ...input, dispatchImmediately: true });
  const { next } = await stream(port);
  await next('snapshot');
  await fs.writeFile(configPath, '{"private-example-should-not-leak":');
  const error = await next('config:error');
  assert.match(error.message, /JSON/);
  assert.doesNotMatch(error.message, /private-example|config\.json|[\\/]/);
  assert.equal((await api(200, 'health')).projects.length, 1);
  await fs.writeFile(path.join(inbox, fileName), '## Session Health\nGREEN');
  assert.equal((await next('task:ready')).task.id, task.id);
  await atomicSave(configPath, { ...rawConfig, notifications: { enabled: 'private-example' } });
  const invalid = await next('config:error');
  assert.match(invalid.message, /notifications\.enabled/);
  assert.doesNotMatch(invalid.message, /private-example/);
  rawConfig.projects[0].name = 'Restored';
  await atomicSave(configPath, rawConfig);
  const recovered = await next('snapshot');
  assert.equal(recovered.projects[0].name, 'Restored');
  assert.equal(recovered.tasks[0].status, 'READY_TO_RELAY');
  await next('config:reloaded');
});

test('manual reload enforces request checks, fixes runtime boundaries and serializes reloads', async t => {
  const { api, port, rawConfig, configPath, stateStore, config, root, watcher } = await setup(t, undefined, true, false, true);
  const route = 'config/reload';
  for (const [headers, code] of [
    [{ Origin: 'http://evil.example' }, 'FORBIDDEN_ORIGIN'],
    [{ 'Sec-Fetch-Site': 'cross-site' }, 'FORBIDDEN_ORIGIN'],
    [{ Host: 'evil.example:4173' }, 'FORBIDDEN_HOST'],
  ]) assert.equal(await api(403, route, 'POST', {}, headers), code);
  const { next } = await stream(port);
  await next('snapshot');
  await fs.writeFile(configPath, '{');
  assert.equal(await api(400, route, 'POST'), 'CONFIG_RELOAD_FAILED');
  await next('config:error');
  rawConfig.server.port = 5101;
  rawConfig.stateFile = 'elsewhere/state.json';
  rawConfig.projects[0].name = 'Live';
  await fs.writeFile(configPath, JSON.stringify(rawConfig));
  const original = watcher.reload;
  let running = 0;
  let maxRunning = 0;
  watcher.reload = async nextConfig => {
    maxRunning = Math.max(maxRunning, ++running);
    await delay(20);
    try { await original(nextConfig); } finally { --running; }
  };
  const results = await Promise.all([api(200, route, 'POST'), api(200, route, 'POST')]);
  assert.equal(maxRunning, 1);
  for (const result of results) {
    assert.deepEqual(result, {
      ok: true, projectCount: 1, warnings: ['端口或状态文件路径变更需重启生效，其余项目与通知配置已热更新'],
    });
    assert.equal((await next('snapshot')).projects[0].name, 'Live');
    assert.deepEqual((await next('config:reloaded')).warnings, result.warnings);
  }
  assert.equal((await api(200, 'health')).port, port);
  const task = await stateStore.createTask(input);
  assert.equal(JSON.parse(await fs.readFile(config.stateFile, 'utf8')).tasks[0].id, task.id);
  await assert.rejects(fs.stat(path.join(root, 'elsewhere')), { code: 'ENOENT' });
  // The edited state path is outside this inbox, but the active state path is inside it.
  rawConfig.stateFile = '../unused-state.json';
  rawConfig.projects[0].reportsDir = '.';
  await atomicSave(configPath, rawConfig);
  assert.equal(await api(400, route, 'POST'), 'CONFIG_RELOAD_FAILED');
  assert.match((await next('config:error')).message, /stateFile/);
  assert.equal((await api(200, 'health')).projects[0].name, 'Live');
});

test('stopping during debounce cancels pending work and releases the parent directory watcher', async t => {
  const { server, watcher, configPath, rawConfig } = await setup(t, undefined, true, false, true);
  let calls = 0;
  watcher.reload = async () => { ++calls; };
  await fs.writeFile(configPath + '.unrelated', '{}');
  await delay(430);
  assert.equal(calls, 0);
  await atomicSave(configPath, rawConfig);
  await delay(60);
  await server.stop();
  await atomicSave(configPath, rawConfig);
  await delay(430);
  assert.equal(calls, 0);
});

test('REST lifecycle, display-only state, SSE changes, safety gates and notification hook', async t => {
  let tests = 0;
  const { api, stateStore, port, inbox } = await setup(t, {
    notifyTaskReady: async () => {},
    sendTest: async () => ({ ok: true, number: ++tests }),
  });
  const health = await api(200, 'health');
  assert.equal(health.ok, true);
  assert.equal(health.version, 'test');
  assert.equal(health.port, port);
  assert.equal(health.host, '127.0.0.1');
  assert.ok(health.uptimeMs >= 0);
  assert.equal(health.projects[0].watcherStatus, 'WATCHING');
  const state = await api(200, 'state');
  assert.deepEqual(health.projects, state.projects);
  assert.ok(!JSON.stringify([state, health]).includes('reportsDir'));
  assert.ok(!('seenFiles' in state));
  assert.deepEqual(state.notifications, { enabled: true, sound: true, browserAudio: true });
  assert.ok(Date.parse(state.serverTime));
  const { next } = await stream(port);
  assert.deepEqual((await next('snapshot')).tasks, []);
  const parsed = await api(200, 'parse-card', 'POST', {
    text: 'To: Runner / demo-run\nProject: Alpha\nPattern: *_runner_*.md\nRelay To: Planner\n\nCheck example',
  });
  assert.deepEqual(parsed.warnings, []);
  assert.equal(parsed.fields.projectId, 'alpha');
  assert.equal(parsed.fields.targetThread, 'demo-run');
  assert.equal((await api(200, 'parse-card', 'POST', { text: 'Project: unknown' })).warnings.length, 2);
  const { task } = await api(201, 'tasks', 'POST', parsed.fields);
  const route = 'tasks/' + task.id;
  assert.equal((await next('task:created')).task.status, 'QUEUED');
  assert.equal(await api(409, route + '/relay', 'POST'), 'INVALID_TRANSITION');
  assert.equal((await api(200, route + '/dispatch', 'POST')).task.status, 'RUNNING');
  await next('task:updated');
  assert.equal(await api(404, route + '/complete', 'POST', { reportId: 'missing' }), 'REPORT_NOT_FOUND');
  const report = await stateStore.addUnmatchedReport({
    projectId: 'alpha', fileName, filePath: path.join(inbox, fileName), verdict: 'APPROVED',
  });
  const ready = await api(200, route + '/complete', 'POST', { reportId: report.id, notes: 'checked' });
  assert.equal(ready.task.source, 'manual');
  assert.equal(ready.task.notes, 'checked');
  assert.equal((await next('task:ready')).task.report.id, report.id);
  assert.deepEqual((await api(200, 'state')).unmatchedReports, []);
  assert.equal((await api(200, route + '/relay', 'POST')).task.status, 'RELAYED');
  await next('task:relayed');
  assert.equal(await api(409, route + '/relay', 'POST'), 'ALREADY_RELAYED');
  assert.equal(await api(400, route + '/reopen', 'POST'), 'CONFIRM_REQUIRED');
  const reopened = await api(200, route + '/reopen', 'POST', { confirm: true });
  assert.equal(reopened.task.status, 'READY_TO_RELAY');
  assert.equal(reopened.task.relayCount, 1);
  await next('task:updated');
  const updated = await api(200, route, 'PATCH', { title: 'Revised', relayMode: 'ack_only' });
  assert.match(updated.task.relayPayload, /Revised.*APPROVED/);
  await next('task:updated');
  assert.deepEqual(await api(200, route, 'DELETE'), { deletedId: task.id });
  assert.equal((await next('task:deleted')).deletedId, task.id);
  assert.equal(await api(404, route, 'DELETE'), 'TASK_NOT_FOUND');
  const extra = await stateStore.addUnmatchedReport({ projectId: 'alpha', fileName });
  const dismiss = 'unmatched/' + extra.id + '/dismiss';
  assert.deepEqual(await api(200, dismiss, 'POST'), { dismissedId: extra.id });
  assert.equal((await next('report:unmatched_dismissed')).dismissedId, extra.id);
  assert.equal(await api(404, dismiss, 'POST'), 'REPORT_NOT_FOUND');
  assert.deepEqual(await api(200, 'notifications/test', 'POST'), { ok: true, number: 1 });
});

test('health, state and SSE expose safe inbox identifiers, and tray binding respects those groups', async t => {
  const { api, port, config, inbox } = await setup(t, undefined, true, true);
  config.projects[1].threads.workspace = 'hidden-folder';
  const { next } = await stream(port);
  for (const view of [await api(200, 'health'), await api(200, 'state'), await next('snapshot')]) {
    assert.deepEqual(view.projects.map(p => p.inboxGroup), ['alpha', 'alpha', 'gamma']);
    assert.equal(view.projects[0].threads, undefined);
    assert.deepEqual(view.projects[1].threads, { codex: 'demo-run', orchestratorHub: 'demo-hub' });
    assert.doesNotMatch(JSON.stringify(view), /reportsDir|workspace|hidden-folder|dirKey/);
  }
  await fs.writeFile(path.join(inbox, fileName), 'Session: demo-run\r\n## Session Health\r\nStatus: GREEN\r\n');
  const event = await next('report:unmatched');
  assert.deepEqual(event.groupProjectIds, ['alpha', 'beta']);
  const { unmatchedReports } = await api(200, 'state');
  assert.equal(unmatchedReports.length, 1);
  const body = { reportId: unmatchedReports[0].id };
  for (const projectId of ['gamma', 'beta']) {
    const { task } = await api(201, 'tasks', 'POST', { ...input, projectId, dispatchImmediately: true });
    await next('task:created');
    const route = 'tasks/' + task.id + '/complete';
    if (projectId === 'gamma') {
      assert.equal(await api(400, route, 'POST', body), 'INVALID_REPORT');
    } else {
      const ready = await api(200, route, 'POST', body);
      assert.equal(ready.task.report.projectId, 'beta');
      assert.deepEqual((await next('task:ready')).groupProjectIds, ['alpha', 'beta']);
      assert.deepEqual((await api(200, 'state')).unmatchedReports, []);
    }
  }
});

test('real watcher streams partial, ready and unmatched events without blocking on notifier', async t => {
  const calls = [];
  const { api, port, inbox, server } = await setup(t, {
    notifyTaskReady(task, project) {
      calls.push([task.id, project.id]);
      return new Promise(() => {});
    },
  });
  const { task } = await api(201, 'tasks', 'POST', { ...input, dispatchImmediately: true });
  const { next } = await stream(port);
  const snapshot = await next('snapshot');
  assert.equal(snapshot.tasks[0].status, 'RUNNING');
  const file = path.join(inbox, fileName);
  await fs.writeFile(file, 'Session: demo-run\n');
  assert.equal((await next('report:partial')).fileName, fileName);
  await fs.writeFile(file, await fs.readFile(path.join(fixtures, fileName)));
  const event = await next('task:ready');
  assert.equal(event.task.status, 'READY_TO_RELAY');
  assert.equal(event.task.source, 'watcher');
  assert.equal(event.report.fileName, fileName);
  assert.deepEqual(calls, [[task.id, 'alpha']]);
  await fs.writeFile(path.join(inbox, 'extra.md'), 'Session Health: OK');
  assert.equal((await next('report:unmatched')).report.fileName, 'extra.md');
  server.broadcast('watcher:status', { projectId: 'alpha', reportsDir: inbox, watcherStatus: 'WATCHING' });
  assert.equal((await next('watcher:status')).reportsDir, undefined);
  server.broadcast('watcher:error', { projectId: 'alpha', error: 'EBUSY' });
  assert.equal((await next('watcher:error')).error, 'EBUSY');
  assert.equal((await api(200, 'state')).unmatchedReports.length, 1);
});

test('disabled notifications skip the hook, failed notifications are logged and isolated', async t => {
  const logs = [];
  const { api, config, server } = await setup(t, {
    notifyTaskReady: async () => { throw new Error('test failure'); },
  }, false);
  const prior = console.error;
  console.error = (...parts) => logs.push(parts.join(' '));
  try {
    server.broadcast('task:ready', { task: input });
    await api(200, 'health');
    assert.equal(logs.length, 0);
    config.notifications.enabled = true;
    server.broadcast('task:ready', { task: input });
    await api(200, 'health');
    assert.equal(logs.length, 1);
    assert.match(logs[0], /test failure/);
  } finally {
    console.error = prior;
  }
});

test('all assets and errors use strict headers, raw paths stay on the allowlist', async t => {
  const { port, api } = await setup(t);
  for (const route of ['/', '/index.html', '/styles.css', '/app.js']) {
    const { res, text } = await request(port, route);
    secure(res);
    assert.equal(res.statusCode, 200);
    assert.ok(text.length > 100);
  }
  for (const route of ['/../package.json', '/%2e%2e/src/config.mjs', '/src/server.mjs',
    '/state.json', '/dir/../app.js', '//index.html', '/index.html/', '/icon-24.png',
    '/public/favicon.ico', '/dir/../icon.svg', '/manifest.webmanifest/']) {
    const { res, text } = await request(port, route);
    secure(res);
    assert.equal(res.statusCode, 404);
    assert.equal(JSON.parse(text).error.code, 'NOT_FOUND');
  }
  await api(200, 'health');
  assert.equal(await api(400, 'health', 'GET', undefined, {
    'X-Oversized': 'x'.repeat(http.maxHeaderSize + 1),
  }), 'INVALID_REQUEST');
  assert.deepEqual(await api(200, 'notifications/test', 'POST'), { ok: true, channel: 'noop' });
});

test('standalone manifest, page and brand share same-origin icons and theme', async t => {
  const { port } = await setup(t);
  const { res, text } = await request(port, '/');
  secure(res);
  assert.equal(res.headers['content-type'], 'text/html; charset=utf-8');
  const head = text.split('</head>')[0];
  assert.match(head, /rel="manifest" href="\/manifest\.webmanifest"/);
  assert.match(head, /rel="icon" href="\/favicon\.ico"/);
  assert.match(head, /rel="icon" href="\/icon\.svg"/);
  assert.match(text, /class="brand" src="\/icon\.svg"/);
  const manifest = await request(port, '/manifest.webmanifest');
  secure(manifest.res);
  assert.equal(manifest.res.statusCode, 200);
  assert.equal(manifest.res.headers['content-type'], 'application/manifest+json');
  const app = JSON.parse(manifest.text);
  assert.equal(app.display, 'standalone');
  assert.equal(app.start_url, '/');
  assert.equal(app.scope, '/');
  assert.ok(head.includes(`name="theme-color" content="${app.theme_color}"`));
  assert.equal(app.background_color, '#0c1018');
  assert.deepEqual(app.icons, [192, 512].map(size => ({
    src: `/icon-${size}.png`, sizes: `${size}x${size}`, type: 'image/png',
  })));
  const icon = await request(port, '/icon.svg');
  secure(icon.res);
  assert.equal(icon.res.statusCode, 200);
  assert.equal(icon.res.headers['content-type'], 'image/svg+xml');
  assert.match(icon.text, /^<svg\b/);
});

test('PNG assets and every ICO frame have intact signatures, sizes and binary MIME types', async t => {
  const { port } = await setup(t);
  async function binary(route, type) {
    const { res, bytes } = await request(port, route);
    secure(res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['content-type'], type);
    return bytes;
  }
  function checkPng(bytes, size) {
    assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(bytes.toString('ascii', 12, 16), 'IHDR');
    assert.equal(bytes.readUInt32BE(16), size);
    assert.equal(bytes.readUInt32BE(20), size);
    assert.equal(bytes.toString('ascii', bytes.length - 8, bytes.length - 4), 'IEND');
  }
  for (const size of [192, 512]) checkPng(await binary(`/icon-${size}.png`, 'image/png'), size);
  const ico = await binary('/favicon.ico', 'image/x-icon');
  assert.equal(ico.subarray(0, 4).toString('hex'), '00000100');
  const sizes = [16, 24, 32, 48, 256];
  assert.equal(ico.readUInt16LE(4), sizes.length);
  let offset = 6 + 16 * sizes.length;
  for (const [index, size] of sizes.entries()) {
    const entry = 6 + index * 16;
    assert.equal(ico[entry] || 256, size);
    assert.equal(ico[entry + 1] || 256, size);
    assert.equal(ico.readUInt16LE(entry + 6), 32);
    assert.equal(ico.readUInt32LE(entry + 12), offset);
    const length = ico.readUInt32LE(entry + 8);
    checkPng(ico.subarray(offset, offset + length), size);
    offset += length;
  }
  assert.equal(offset, ico.length);
});

test('manual chat completion needs no report and duplicate report bindings map to 409', async t => {
  const { api, stateStore } = await setup(t);
  const start = async mode => {
    const { task } = await api(201, 'tasks', 'POST', { ...input, dispatchImmediately: true, relayMode: mode });
    return 'tasks/' + task.id + '/complete';
  };
  const chat = await api(200, await start('full_paste'), 'POST');
  assert.match(chat.task.relayPayload, /Runner\/demo-run.*Planner/);
  const report = { projectId: 'alpha', fileName };
  const first = await stateStore.addUnmatchedReport(report);
  await api(200, await start('ack_only'), 'POST', { reportId: first.id });
  const duplicate = await stateStore.addUnmatchedReport(report);
  assert.equal(await api(409, await start('ack_only'), 'POST', { reportId: duplicate.id }), 'REPORT_ALREADY_BOUND');
});

test('Host, Origin and Fetch Metadata reject cross-site requests on actual ephemeral port', async t => {
  const { api, port, url } = await setup(t);
  for (const Host of ['evil.example:4173', '127.0.0.1', 'localhost:1', 'localhost:' + port + '.example']) {
    assert.equal(await api(403, 'health', 'GET', undefined, { Host }), 'FORBIDDEN_HOST');
  }
  for (const method of ['POST', 'PATCH', 'DELETE']) {
    for (const headers of [{ Origin: 'http://evil.example' }, { Origin: url + '/' }, { Origin: 'null' },
      { 'Sec-Fetch-Site': 'cross-site' }, { 'Sec-Fetch-Site': 'same-site' }]) {
      assert.equal(await api(403, 'tasks', method, {}, headers), 'FORBIDDEN_ORIGIN');
    }
  }
  await api(200, 'parse-card', 'POST', { text: '' }, {
    Host: 'LOCALHOST:' + port, Origin: 'http://localhost:' + port, 'Sec-Fetch-Site': 'same-origin',
  });
  await api(200, 'parse-card', 'POST', { text: '' }, { Origin: url, 'Sec-Fetch-Site': 'none' });
});

test('byte limit includes streamed bodies, validates media type, JSON and inert text round trip', async t => {
  const { api } = await setup(t);
  const max = 256 * 1024;
  const payload = JSON.stringify({ text: 'x'.repeat(max - 11) });
  assert.equal(Buffer.byteLength(payload), max);
  await api(200, 'parse-card', 'POST', payload, { 'Content-Type': 'application/json; charset=UTF-8' });
  for (const chunked of [false, true]) {
    assert.equal(await api(413, 'parse-card', 'POST', payload + ' ', {}, chunked), 'PAYLOAD_TOO_LARGE');
  }
  assert.equal(await api(413, 'tasks', 'POST', '测'.repeat(90000)), 'PAYLOAD_TOO_LARGE');
  assert.equal(await api(400, 'tasks', 'POST', '{'), 'INVALID_JSON');
  assert.equal(await api(400, 'tasks', 'POST', 'null'), 'INVALID_BODY');
  for (const method of ['POST', 'PATCH']) {
    assert.equal(await api(415, 'tasks', method, '{}', { 'Content-Type': 'text/plain' }), 'UNSUPPORTED_MEDIA_TYPE');
  }
  const text = '<img src=x onerror=alert(1)>';
  const { task } = await api(201, 'tasks', 'POST', { ...input, title: text, instructionText: text });
  assert.equal(task.title, text);
  assert.equal((await api(200, 'state')).tasks[0].instructionText, text);
});

test('SSE caps at 50 clients, releases disconnected clients and shuts down all remaining sockets', { timeout: 8000 }, async t => {
  const { port, server, watcher, api } = await setup(t);
  const clients = await Promise.all(Array.from({ length: 50 }, () => stream(port)));
  await Promise.all(clients.map(client => client.next('snapshot')));
  assert.equal(await api(503, 'events'), 'SSE_LIMIT');
  const closed = once(clients[0].res, 'close');
  clients[0].res.destroy();
  await closed;
  await api(200, 'health');
  const replacement = await stream(port);
  await replacement.next('snapshot');
  const finished = replacement.end();
  await watcher.stop();
  await server.stop();
  assert.equal((await finished).done, true);
  assert.equal(server.getUrl(), undefined);
});

test('static UI contains no unsafe DOM sinks, executable attributes or external resources', async () => {
  const forbidden = /innerHTML|outerHTML|insertAdjacentHTML|document\s*\.\s*write|eval\s*\(|new\s+Function|\bon\w+\s*=|https?:\/\/|javascript:|<style\b|\sstyle\s*=/i;
  for (const name of ['index.html', 'styles.css', 'app.js']) {
    const source = await fs.readFile(new URL('../public/' + name, import.meta.url), 'utf8');
    assert.doesNotMatch(source, forbidden, name);
    assert.doesNotMatch(source, /(?:src|href)\s*=\s*["']\/\/|@import|url\s*\(/i);
    if (name === 'index.html') {
      assert.deepEqual(source.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi),
        ['<script type="module" src="/app.js"></script>']);
    }
    if (name === 'app.js') {
      assert.match(source, /document\.createElement/);
      assert.match(source, /\.textContent/);
      assert.match(source, /new EventSource\('\/api\/events'\)/);
      assert.match(source, /fetch\('\/api\/'/);
    }
  }
});

// Exercise the actual page listeners with an isolated document, clock and clipboard.
async function page({ tasks = [], unmatchedReports = [] } = {}) {
  const controls = new Map();
  const timers = new Map();
  const get = name => {
    if (!controls.has(name)) controls.set(name, {
      value: '', listeners: {}, options: [], dataset: {}, style: { setProperty() {} },
      classList: {
        values: new Set(),
        add(value) { this.values.add(value); },
        remove(value) { this.values.delete(value); },
        contains(value) { return this.values.has(value); },
        toggle(value, enabled) { if (enabled) this.add(value); else this.remove(value); },
      },
      scrollIntoView(options) { this.scroll = { ...options }; },
      addEventListener(type, fn) { this.listeners[type] = fn; },
      dispatchEvent(event) { return this.listeners[event.type]?.({ target: this, ...event, type: event.type }); },
      focus() { document.activeElement = this; },
      select() { this.selected = true; },
      matches(selector) { return selector.includes(this.tagName); },
      closest: get, querySelector: get, querySelectorAll: () => [],
      setAttribute(name, value) { this[name] = value; },
      append(...items) { this.options.push(...items); },
      replaceChildren(...items) { this.options = items; },
      cloneNode() { return this; },
    });
    return controls.get(name);
  };
  const document = get('document');
  document.createElement = () => get(Symbol());
  const states = ['QUEUED', 'RUNNING', 'READY_TO_RELAY', 'RELAYED'];
  document.querySelector = selector => {
    const task = /^\[data-task-id="([^"]+)"\]$/.exec(selector);
    if (!task) return get(selector);
    return states.flatMap(status => get('#' + status).options).find(node => node.dataset.taskId === task[1]);
  };
  get('#create').elements = { namedItem: get };
  const names = [...Object.keys(input), 'relayMode'];
  get('#create').reset = () => {
    get('#create').dispatchEvent({ type: 'reset' });
    for (const name of [...names, '#card']) get(name).value = '';
  };
  for (const name of states) {
    const lane = get('#' + name);
    lane.previousElementSibling = get(name + '-heading');
    lane.parentElement = get(name + '-lane');
  }
  const projects = [
    { id: 'alpha', name: 'Alpha', inboxGroup: 'alpha',
      threads: { codex: 'alpha-dev', antigravity: 'alpha-hub', orchestratorHub: 'other' } },
    { id: 'beta', name: 'Beta', inboxGroup: 'alpha',
      threads: { codex: 'beta-dev', claude: 'beta-review', orchestratorHub: 'beta-hub' } },
    { id: 'gamma', name: 'Gamma', inboxGroup: 'gamma' },
  ];
  for (const project of projects) project.watcherStatus = 'WATCHING';
  const copied = [];
  const clipboard = { writeText: async value => { copied.push(value); } };
  const prompts = [];
  const answers = [];
  const edits = [];
  const events = get('events');
  const requests = [];
  const source = await fs.readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  runInNewContext(source, {
    queueMicrotask, CSS: { escape: value => String(value) },
    document, navigator: { clipboard }, Event, EventSource: class { constructor() { return events; } },
    FormData: class { constructor() { return names.map(name => [name, get(name).value]); } },
    confirm(message) { prompts.push(message); return answers.shift() ?? false; },
    setTimeout(fn, ms) { timers.set(ms, fn); return ms; }, clearTimeout(ms) { timers.delete(ms); },
    fetch: async (url, options) => {
      requests.push([url, options.method]);
      const body = options.body && JSON.parse(options.body);
      let result = { fields: { projectId: 'beta', targetAgent: 'Claude', targetThread: '', relayTarget: 'Explicit' }, warnings: [] };
      if (url === '/api/parse-card' && body.text.includes('Project:')) {
        result.fields = parseRoutingCard(body.text, projects);
      }
      if (options.method === 'PATCH') {
        const project = projects.find(p => url === '/api/projects/' + p.id + '/threads');
        edits.push(body);
        result = { ok: true, project: { ...project, threads: { ...project.threads, [body.agent]: body.thread } } };
      }
      if (url === '/api/state') result = { projects, notifications: {}, tasks, unmatchedReports };
      if (url === '/api/config/reload') result = { ok: true, projectCount: projects.length, warnings: [] };
      return { ok: true, json: async () => result };
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  const change = (name, value) => {
    get(name).value = value;
    return get(name).dispatchEvent({ type: name === 'projectId' ? 'change' : 'input' });
  };
  const submit = (value = 'dispatch') => get('#create').dispatchEvent({
    type: 'submit', submitter: { value }, preventDefault() {},
  });
  const guard = get('#guard');
  const click = (parent, label) => parent.options.find(node => node.textContent === label).listeners.click();
  return { get, timers, document, clipboard, events, requests, prompts, answers, copied, edits,
    projects, guard, change, submit, click };
}

const duplicateBody = 'Review these sample changes';
function priorTask(status, extra = {}) {
  const stamp = '2026-04-12T10:00:00Z';
  return {
    ...input, instructionText: duplicateBody, id: 'old-' + status, status, title: 'Original ' + status,
    createdAt: stamp, dispatchedAt: stamp, completedAt: stamp, relayedAt: stamp, relayCount: 2,
    relayMode: 'summary_path', ...extra,
  };
}

test('duplicate guard follows all four states in priority order, breaking ties by most recent update', async () => {
  const { get, change, projects, events } = await page();
  const guard = get('#dup-guard');
  const show = tasks => events.dispatchEvent({ type: 'snapshot', data: JSON.stringify({
    projects, tasks, unmatchedReports: [], notifications: {},
  }) });
  change('instructionText', '  REVIEW  these\r\n sample   changes ');
  const tasks = ['RELAYED', 'QUEUED', 'RUNNING', 'READY_TO_RELAY'].map(state => priorTask(state));
  const newer = priorTask('READY_TO_RELAY', {
    id: 'updated', title: 'Most recent', createdAt: '2026-04-10T01:00:00Z', updatedAt: '2026-04-13T01:00:00Z',
  });
  show([newer, ...tasks]);
  assert.match(guard.options[0].textContent, /Most recent/);
  show([...tasks, newer]);
  assert.match(guard.options[0].textContent, /Most recent/);
  for (const message of [
    /疑似重复.*Original READY_TO_RELAY.*已完成 · 未贴回/,
    /疑似重复派发.*Original RUNNING.*运行中.*派发于.*\d{2}:\d{2}/,
    /疑似重复建单.*Original QUEUED.*待派发/,
    /历史已闭环.*Original RELAYED.*\d{2}:\d{2}.*已贴回.*共 2 次/,
  ]) {
    show(tasks);
    assert.equal(guard.hidden, false);
    assert.equal(guard['data-state'], tasks.at(-1).status);
    assert.match(guard.options[0].textContent, message);
    change('projectId', 'beta'); // Same shared mailbox, different project.
    assert.equal(guard.hidden, true);
    change('projectId', 'alpha');
    assert.equal(guard.hidden, false);
    tasks.pop();
  }
  show([]);
  assert.equal(guard.hidden, true);
});

test('duplicate rules distinguish short text, globs, exact filenames and manual tasks', async () => {
  const { get, change } = await page({ tasks: [
    priorTask('RUNNING', { title: 'Short', instructionText: '123456789012345', expectedPattern: 'report-?.md' }),
    priorTask('QUEUED', { title: 'Same title', instructionText: '1234567890123456', expectedPattern: '*.md' }),
    priorTask('READY_TO_RELAY', { title: 'Precise', expectedPattern: 'output.md' }),
    priorTask('RELAYED', { title: 'Manual', expectedPattern: '', targetAgent: 'Runner', relayMode: 'full_paste' }),
  ] });
  const guard = get('#dup-guard');
  change('instructionText', '123456789012345');
  assert.equal(guard.hidden, true);
  change('instructionText', '1234567890123456');
  assert.equal(guard['data-state'], 'QUEUED');
  change('instructionText', '');
  change('expectedPattern', 'report-?.md');
  assert.equal(guard.hidden, true);
  change('expectedPattern', '*.MD');
  assert.equal(guard.hidden, true);
  change('title', '  SAME   title  ');
  assert.equal(guard['data-state'], 'QUEUED');
  change('expectedPattern', 'other*.md');
  assert.equal(guard.hidden, true);
  change('expectedPattern', ' OUTPUT.md ');
  assert.equal(guard['data-state'], 'READY_TO_RELAY');
  change('title', 'manual');
  change('expectedPattern', 'manual-*');
  change('targetAgent', 'runner');
  change('relayMode', 'full_paste');
  assert.equal(guard.hidden, true);
  change('expectedPattern', '  ');
  assert.equal(guard['data-state'], 'RELAYED');
  change('targetAgent', 'Other');
  assert.equal(guard.hidden, true);
  change('targetAgent', ' RUNNER ');
  assert.equal(guard.hidden, false);
  change('relayMode', 'ack_only');
  assert.equal(guard.hidden, true);
});

test('parsed duplicate and missing session share one dispatch prompt and cancel before side effects', async () => {
  const task = priorTask('READY_TO_RELAY', { projectId: 'gamma' });
  const { get, timers, change, submit, copied, requests, prompts, answers, guard } = await page({ tasks: [task] });
  change('#card', 'To: Codex / new-team\r\nProject: Gamma\r\nRelay To: Planner\r\n\r\n' + duplicateBody);
  await timers.get(280)();
  const duplicate = get('#dup-guard');
  assert.equal(guard['data-state'], 'SESSION_MISSING');
  assert.equal(duplicate['data-state'], 'READY_TO_RELAY');
  const before = requests.length;
  await submit('queue');
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /未贴回[\s\S]*完成于.*\d{2}:\d{2}[\s\S]*返工重跑/);
  assert.doesNotMatch(prompts[0], /Codex/);
  await submit();
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /未贴回[\s\S]*尚未登记 Codex[\s\S]*new-team[\s\S]*返工重跑/);
  assert.equal(requests.length, before);
  assert.deepEqual(copied, []);
  answers.push(true);
  await submit();
  assert.equal(prompts.length, 3);
  assert.deepEqual(copied, [duplicateBody]);
  assert.deepEqual(requests.slice(before), [['/api/tasks', 'POST'], ['/api/state', 'GET']]);
  assert.equal(duplicate.hidden, true);
});

test('duplicate alone prompts for both creation paths and allows an intentional queued rerun', async () => {
  const { get, change, submit, copied, requests, prompts, answers } = await page({ tasks: [priorTask('QUEUED')] });
  change('targetAgent', 'Codex');
  change('instructionText', duplicateBody);
  assert.equal(get('#guard')['data-state'], 'SESSION_OK');
  await submit();
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /待派发[\s\S]*建单于.*\d{2}:\d{2}[\s\S]*返工重跑/);
  assert.equal(requests.length, 1);
  change('targetThread', 'different');
  await submit();
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /待派发[\s\S]*different.*alpha-dev[\s\S]*返工重跑/);
  assert.equal(requests.length, 1);
  change('targetThread', 'alpha-dev');
  answers.push(true);
  await submit('queue');
  assert.equal(prompts.length, 3);
  assert.deepEqual(copied, []);
  assert.deepEqual(requests[1], ['/api/tasks', 'POST']);
  assert.equal(get('#dup-guard').hidden, true);
  change('instructionText', duplicateBody);
  assert.equal(get('#dup-guard').hidden, false);
  get('#create').reset();
  await Promise.resolve();
  assert.equal(get('#dup-guard').hidden, true);
});

test('locate duplicate clears a conflicting filter, opens history and flashes the original card', async () => {
  const task = priorTask('RELAYED');
  const { get, change, click, timers, events, projects } = await page({ tasks: [task] });
  change('title', 'New draft');
  change('instructionText', duplicateBody);
  const guard = get('#dup-guard');
  get('#projects').options.find(button => button.options.some(span => span.textContent === 'Beta')).listeners.click();
  assert.equal(get('#RELAYED').options.length, 0);
  assert.equal(guard.options[1].type, 'button');
  await click(guard, '定位原卡片');
  assert.equal(get('.history').open, true);
  assert.equal(get('#projects').options[0]['aria-pressed'], 'true');
  const [card] = get('#RELAYED').options;
  assert.equal(card.dataset.taskId, task.id);
  assert.deepEqual(card.scroll, { behavior: 'smooth', block: 'center' });
  assert.equal(card.classList.contains('flash'), true);
  assert.equal(get('title').value, 'New draft');
  events.dispatchEvent({ type: 'snapshot', data: JSON.stringify({
    projects, tasks: [task], notifications: {}, unmatchedReports: [],
  }) });
  const [refreshed] = get('#RELAYED').options;
  assert.equal(refreshed.classList.contains('flash'), true);
  timers.get(1800)();
  assert.equal(refreshed.classList.contains('flash'), false);
});

test('guard warns about absent projects and directories and never copies for a missing selection', async () => {
  const { guard, get, change, submit, timers, prompts, copied, requests, projects, events } = await page();
  change('#card', 'To: Claude Code / test-review\r\nProject: New Team\r\n\r\nDraft');
  await timers.get(280)();
  assert.equal(guard['data-state'], 'PROJECT_MISSING');
  assert.match(guard.options[0].textContent, /项目「New Team」尚未在 config.json 登记/);
  await submit();
  assert.match(prompts[0], /New Team[\s\S]*Claude Code · test-review/);
  assert.deepEqual(copied, []);
  assert.ok(!requests.some(([url]) => url === '/api/tasks'));
  const added = { id: 'new', name: 'New Team', watcherStatus: 'WATCHING', threads: { claude: 'test-review' } };
  projects[1].watcherStatus = 'MISSING_DIR';
  events.dispatchEvent({ type: 'snapshot', data: JSON.stringify({
    projects: [...projects, added], notifications: {}, tasks: [], unmatchedReports: [],
  }) });
  assert.equal(get('projectId').value, 'new');
  assert.equal(get('instructionText').value, 'Draft');
  assert.equal(guard['data-state'], 'SESSION_OK');
  change('#card', '');
  change('projectId', '');
  assert.equal(guard['data-state'], 'PROJECT_MISSING');
  change('targetThread', '');
  change('projectId', 'beta');
  assert.equal(get('targetThread').value, 'beta-review');
  assert.equal(guard['data-state'], 'DIR_MISSING');
  assert.match(guard.options[0].textContent, /Beta.*MISSING_DIR/);
});

test('missing session blocks copy and creation on cancel, permits confirmation and one-click registration', async () => {
  const { guard, get, change, submit, prompts, answers, copied, edits, requests, click } = await page();
  const draft = () => {
    change('projectId', 'gamma');
    change('targetAgent', 'Codex');
    change('targetThread', 'CI/CD');
    change('instructionText', 'Do work');
  };
  draft();
  assert.equal(guard['data-state'], 'SESSION_MISSING');
  assert.match(guard.options[0].textContent, /Gamma.*Codex/);
  await submit();
  assert.match(prompts[0], /Gamma · Codex · CI\/CD/);
  assert.deepEqual(copied, []);
  assert.equal(requests.length, 1);
  answers.push(true);
  await submit();
  assert.deepEqual(copied, ['Do work']);
  assert.deepEqual(requests[1], ['/api/tasks', 'POST']);
  draft();
  await click(guard, '已建好 · 登记此会话');
  assert.deepEqual(requests.at(-1), ['/api/projects/gamma/threads', 'PATCH']);
  assert.deepEqual(edits, [{ agent: 'codex', thread: 'CI/CD' }]);
  assert.equal(guard['data-state'], 'SESSION_OK');
  assert.match(get('#toast').textContent, /已登记/);
  change('targetThread', 'ci/cd');
  assert.equal(guard['data-state'], 'SESSION_OK');
  await submit();
  assert.equal(prompts.length, 2);
  assert.deepEqual(copied, ['Do work', 'Do work']);
});

test('mismatch allows restoring or updating a Claude Code session and external agents bypass confirmation', async () => {
  const { guard, get, change, submit, prompts, copied, edits, click } = await page();
  change('projectId', 'beta');
  change('targetAgent', 'Claude Code');
  assert.equal(get('targetThread').value, 'beta-review');
  assert.equal(guard['data-state'], 'SESSION_OK');
  change('targetThread', 'review-new');
  change('instructionText', 'Check');
  assert.equal(guard['data-state'], 'SESSION_MISMATCH');
  await submit();
  assert.match(prompts[0], /review-new.*Claude Code.*beta-review[\s\S]*Beta/);
  assert.deepEqual(copied, []);
  await click(guard, '改用已登记会话');
  assert.equal(get('targetThread').value, 'beta-review');
  assert.equal(guard['data-state'], 'SESSION_OK');
  assert.deepEqual(edits, []);
  change('targetThread', 'review-new');
  await click(guard, '更新登记为此会话');
  assert.deepEqual(edits, [{ agent: 'claude', thread: 'review-new' }]);
  assert.equal(guard['data-state'], 'SESSION_OK');
  change('targetAgent', 'Runner');
  assert.equal(guard.hidden, true);
  await submit();
  assert.equal(prompts.length, 1);
  assert.deepEqual(copied, ['Check']);
  change('projectId', 'alpha');
  change('targetAgent', 'AGY');
  assert.equal(get('targetThread').value, 'alpha-hub');
  assert.equal(guard['data-state'], 'SESSION_OK');
});

test('queued cards check their own project and thread before copying or dispatching', async () => {
  const tasks = ['gamma', 'alpha', 'beta'].map((id, i) => ({
    ...input, id, projectId: id, status: 'QUEUED', targetAgent: 'Codex',
    targetThread: i === 2 ? 'BETA-DEV' : 'other', instructionText: id,
  }));
  const { get, requests, copied, prompts, answers, click } = await page({ tasks });
  const cards = () => get('#QUEUED').options;
  const warning = i => cards()[i].options.find(node => node.className === 'warning')?.textContent;
  const dispatch = i => click(cards()[i].options.at(-1), '复制指令并标为已发出');
  assert.match(warning(0), /未登记 Codex/);
  assert.match(warning(1), /other.*alpha-dev.*不一致/);
  assert.equal(warning(2), undefined);
  await dispatch(0);
  await dispatch(1);
  assert.match(prompts[0], /Gamma · Codex · other/);
  assert.match(prompts[1], /Alpha · Codex · other/);
  assert.deepEqual(copied, []);
  assert.ok(requests.every(([, method]) => method === 'GET'));
  answers.push(true);
  await dispatch(0);
  await dispatch(2);
  assert.equal(prompts.length, 3);
  assert.deepEqual(copied, ['gamma', 'beta']);
  assert.deepEqual(requests.filter(([, method]) => method === 'POST'), [
    ['/api/tasks/gamma/dispatch', 'POST'], ['/api/tasks/beta/dispatch', 'POST'],
  ]);
});

test('live snapshots update project lists and defaults without clearing drafts or overriding edits', async () => {
  const { get, events, requests } = await page();
  const send = (type, data) => events.dispatchEvent({ type, data: JSON.stringify(data) });
  const fields = { '#card': 'To: Codex', title: 'Work in progress', instructionText: 'first\nsecond', relayTarget: 'custom' };
  get('targetAgent').value = 'Codex';
  get('targetAgent').dispatchEvent({ type: 'input' });
  for (const [name, value] of Object.entries(fields)) {
    get(name).value = value;
    get(name).dispatchEvent({ type: 'input' });
  }
  const snapshot = {
    projects: [
      { id: 'alpha', name: 'Renamed', threads: { codex: 'CI/CD', antigravity: 'new-hub' } },
      { id: 'delta', name: 'New Project' },
    ],
    tasks: [], notifications: { enabled: true, browserAudio: true }, unmatchedReports: [],
  };
  send('snapshot', snapshot);
  assert.equal(get('projectId').value, 'alpha');
  assert.deepEqual(get('projectId').options.map(p => p.value), ['', 'alpha', 'delta']);
  assert.equal(get('#projects').options.length, 3);
  assert.equal(get('targetThread').value, 'CI/CD');
  send('config:reloaded', { projectCount: 2, warnings: ['重启提示'] });
  assert.match(get('#toast').textContent, /配置已热更新 · 2 个项目.*重启提示/);
  get('targetThread').value = 'typed';
  get('targetThread').dispatchEvent({ type: 'input' });
  snapshot.projects[0].threads.codex = '9.7/9.8';
  send('snapshot', snapshot);
  assert.equal(get('targetThread').value, 'typed');
  send('config:error', { message: 'JSON 格式无效' });
  assert.equal(get('#toast').textContent, 'JSON 格式无效');
  await get('#reload').dispatchEvent({ type: 'click' });
  assert.deepEqual(requests.at(-1), ['/api/config/reload', 'POST']);
  assert.equal(get('#toast').textContent, '配置已热更新 · 3 个项目');
  assert.equal(get('#reload').disabled, false);
  snapshot.projects.shift();
  send('snapshot', snapshot);
  assert.equal(get('projectId').value, '');
  for (const [name, value] of Object.entries(fields)) assert.equal(get(name).value, value);
});

test('tray filter includes siblings and offers running tasks from this group with project labels', async () => {
  const { get } = await page({
    tasks: ['alpha', 'beta', 'gamma'].map(id => ({
      id, projectId: id, title: 'Check', dispatchedAt: new Date().toISOString(), status: 'RUNNING',
    })),
    unmatchedReports: [{ id: 'sample', fileName, projectId: 'alpha' }],
  });
  const choose = label => get('#projects').options
    .find(button => button.options.some(span => span.textContent === label)).listeners.click();
  choose('Beta');
  assert.equal(get('#tray').hidden, false);
  const [report] = get('#reports').options;
  const select = report.options.find(node => node.options.some(item => item.value === 'alpha'));
  assert.deepEqual(select.options.slice(1).map(item => item.textContent), ['[Alpha] Check', '[Beta] Check']);
  choose('Gamma');
  assert.equal(get('#tray').hidden, true);
});

test('global paste preserves editable fields, triggers parsing and needs no clipboard permission', async () => {
  const { get, document, timers } = await page();
  let prevented = false;
  const paste = () => document.dispatchEvent({
    type: 'paste', preventDefault() { prevented = true; },
    clipboardData: { getData(type) { assert.equal(type, 'text/plain'); return 'To: Claude'; } },
  });
  for (const tagName of ['input', 'textarea', 'select']) {
    document.activeElement = get(tagName);
    document.activeElement.tagName = tagName;
    paste();
    assert.equal(prevented, false);
  }
  document.activeElement = get('body');
  paste();
  assert.equal(prevented, true);
  assert.equal(get('#card').value, 'To: Claude');
  assert.equal(document.activeElement, get('#card'));
  assert.equal(get('#toast').textContent, '已粘贴路由卡并开始解析');
  await timers.get(280)();
  assert.equal(get('targetThread').value, 'beta-review');
  assert.equal(get('relayTarget').value, 'Explicit');
});

test('Edge paste fallback selects the card on rejection or timeout and ignores late reads', async () => {
  const { get, timers, document, clipboard } = await page();
  let finish;
  clipboard.readText = () => new Promise(resolve => { finish = resolve; });
  const pending = get('#paste').dispatchEvent({ type: 'click' });
  timers.get(500)();
  await pending;
  assert.equal(document.activeElement, get('#card'));
  assert.equal(get('#card').selected, true);
  assert.match(get('#toast').textContent, /Ctrl\+V/);
  get('#card').value = 'manual';
  finish('late');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(get('#card').value, 'manual');
  get('#card').selected = false;
  clipboard.readText = async () => { throw new Error('denied'); };
  await get('#paste').dispatchEvent({ type: 'click' });
  assert.equal(get('#card').selected, true);
  assert.equal(timers.has(500), false);
});

test('project and agent changes replace only automatic thread and return defaults', async () => {
  const { get } = await page();
  const change = (name, value) => {
    get(name).value = value;
    get(name).dispatchEvent({ type: name === 'projectId' ? 'change' : 'input' });
  };
  change('targetAgent', 'CoDeX');
  assert.equal(get('targetThread').value, 'alpha-dev');
  assert.equal(get('relayTarget').value, 'alpha-hub');
  change('projectId', 'beta');
  assert.equal(get('targetThread').value, 'beta-dev');
  assert.equal(get('relayTarget').value, 'beta-hub');
  change('targetThread', 'custom');
  change('targetAgent', 'CLAUDE');
  assert.equal(get('targetThread').value, 'custom');
  change('relayTarget', 'chosen');
  change('projectId', 'gamma');
  assert.equal(get('targetThread').value, 'custom');
  assert.equal(get('relayTarget').value, 'chosen');
  change('targetThread', '');
  change('projectId', 'alpha');
  change('targetAgent', 'Antigravity');
  assert.equal(get('targetThread').value, 'alpha-hub');
  assert.equal(get('relayTarget').value, 'chosen');
});

test('CLI checks config without starting services, validates overrides and guides missing-file recovery', () => {
  const run = (...args) => spawnSync(process.execPath, ['bin/triad-relay.mjs', ...args], {
    cwd: fileURLToPath(new URL('../', import.meta.url)), encoding: 'utf8', timeout: 5000, windowsHide: true,
  });
  const check = ['--check-config', '--config', 'config.example.json'];
  assert.equal(run(...check).status, 0);
  const override = run(...check, '--port', '5123', '--no-open');
  assert.equal(override.status, 0);
  assert.match(override.stdout, /127\.0\.0\.1:5123/);
  for (const value of ['0', '1023', '65536', '4173.5', 'NaN']) {
    assert.equal(run(...check, '--port', value).status, 1);
  }
  const missing = run('--check-config', '--config', 'test/fixtures/not-present.json');
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /config\.example\.json/);
  for (const flag of ['--help', '-h']) assert.equal(run(flag).status, 0);
});
