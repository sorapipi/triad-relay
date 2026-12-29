import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateConfig } from '../src/config.mjs';
import { createStateStore } from '../src/state.mjs';
import { createReportWatcher } from '../src/watcher.mjs';
import { createRelayServer } from '../src/server.mjs';

const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url));
const csp = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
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
      res.on('end', () => resolve({ res, text: Buffer.concat(parts).toString('utf8') }));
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

async function setup(t, notifier, enabled = true) {
  const root = await fs.mkdtemp(path.join(fixtures, 'server-'));
  const config = validateConfig({
    server: { port: 0 }, notifications: { enabled },
    watcher: { debounceMs: 20, quiescenceMs: 20, partialPollIntervalMs: 50 },
    projects: [{
      id: 'alpha', name: 'Alpha', color: '#aabbcc', reportsDir: 'inbox', defaultRelayMode: 'summary_path',
    }],
  }, root);
  const stateStore = createStateStore(config);
  const watcher = createReportWatcher({
    config, stateStore, onEvent: (event, data) => server.broadcast(event, data),
  });
  const server = createRelayServer({ config, stateStore, watcher, notifier, version: 'test' });
  t.after(async () => {
    await watcher.stop();
    await server.stop();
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
  return { api, stateStore, server, watcher, config, inbox, port, url };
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
    '/state.json', '/dir/../app.js', '//index.html', '/index.html/']) {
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
