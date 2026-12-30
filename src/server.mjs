import http from 'node:http';
import { watch } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parseRoutingCard } from './parser.mjs';
import { StateError } from './state.mjs';
import {
  ConfigError, fileNameKey, groupInboxes, loadConfig, publicThreads, readConfigSource,
  saveConfigSource, THREAD_KEYS, validateConfig,
} from './config.mjs';

const LIMIT = 256 * 1024;
const RESTART_WARNING = '端口或状态文件路径变更需重启生效，其余项目与通知配置已热更新';
const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; manifest-src 'self'; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};
const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/index.html', ['index.html', 'text/html']],
  ['/styles.css', ['styles.css', 'text/css']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/favicon.ico', ['favicon.ico', 'image/x-icon']],
  ['/icon.svg', ['icon.svg', 'image/svg+xml']],
  ['/icon-192.png', ['icon-192.png', 'image/png']],
  ['/icon-512.png', ['icon-512.png', 'image/png']],
  ['/manifest.webmanifest', ['manifest.webmanifest', 'application/manifest+json']],
]);
const noop = async () => ({ ok: true, channel: 'noop' });
const conflicts = new Set(['ALREADY_RELAYED', 'INVALID_TRANSITION', 'REPORT_ALREADY_BOUND']);

class RequestError extends Error {
  constructor(status, code, message = code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function fail(res, error) {
  if (res.headersSent || res.destroyed) return res.destroy();
  if (error instanceof StateError) {
    const status = error.code === 'TASK_NOT_FOUND' ? 404 : conflicts.has(error.code) ? 409 : 400;
    error = new RequestError(status, error.code);
  }
  if (!(error instanceof RequestError)) {
    console.error('Request failed:', error.message);
    error = new RequestError(500, 'INTERNAL_ERROR');
  }
  json(res, error.status, { error: { code: error.code, message: error.message } });
}

function checkHeaders(req, port, writing) {
  const allowed = [`127.0.0.1:${port}`, `localhost:${port}`];
  // Node may discard duplicate Host values in req.headers.
  const count = key => req.rawHeaders.filter((v, i) => i % 2 === 0 && v.toLowerCase() === key).length;
  if (count('host') !== 1 || !allowed.includes(req.headers.host?.toLowerCase())) {
    throw new RequestError(403, 'FORBIDDEN_HOST');
  }
  if (!writing) return;
  const origin = req.headers.origin;
  const site = req.headers['sec-fetch-site'];
  if ((origin !== undefined && !allowed.some(host => origin === 'http://' + host)) ||
      (site !== undefined && !['same-origin', 'none'].includes(site))) {
    throw new RequestError(403, 'FORBIDDEN_ORIGIN');
  }
}

async function readBody(req) {
  const tooLarge = () => new RequestError(413, 'PAYLOAD_TOO_LARGE');
  if (Number(req.headers['content-length']) > LIMIT) throw tooLarge();
  const parts = [];
  let size = 0;
  // Reject a chunked upload immediately at the limit without retaining the rest.
  await new Promise((resolve, reject) => {
    req.on('data', chunk => {
      size += chunk.length;
      if (size > LIMIT) reject(tooLarge());
      else parts.push(chunk);
    });
    req.once('end', resolve);
    req.once('error', reject);
  });
  if (!size) return {};
  if (req.method !== 'DELETE' &&
      req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    throw new RequestError(415, 'UNSUPPORTED_MEDIA_TYPE');
  }
  let data;
  try {
    data = JSON.parse(Buffer.concat(parts).toString('utf8'));
  } catch {
    throw new RequestError(400, 'INVALID_JSON');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new RequestError(400, 'INVALID_BODY');
  }
  return data;
}

function publicStatus({ projectId, watcherStatus, error }) {
  return { projectId, watcherStatus, ...(error && { error }) };
}

function threadEdit(id, body) {
  const { agent, thread } = body;
  if (!THREAD_KEYS.includes(agent)) throw new RequestError(400, 'INVALID_AGENT');
  if (typeof thread !== 'string' || thread.trim().length > 160 ||
      publicThreads({ [agent]: thread })[agent] === undefined ||
      publicThreads({ [agent]: thread.trim() })[agent] === undefined) {
    throw new RequestError(400, 'INVALID_THREAD');
  }
  if (Object.keys(body).some(key => key !== 'agent' && key !== 'thread')) {
    throw new RequestError(400, 'INVALID_BODY');
  }
  return { id, agent, thread: thread.trim() };
}

export function createRelayServer({
  config, stateStore, watcher, version = '1.2.0',
  configPath, configuredPort = config.server.port,
  notifier = { notifyTaskReady: noop, sendTest: noop },
}) {
  const { host, port: requestedPort } = config.server;
  if (host !== '127.0.0.1') throw new Error('Loopback host required');
  let { byProject } = groupInboxes(config.projects);
  const resolvedConfigPath = configPath && path.resolve(configPath);
  const stateFile = config.stateFile;
  let configWatcher;
  let reloadTimer;
  let reloadQueue = Promise.resolve();
  let lastWrite;
  let switching = false;
  let stopping = false;
  const clients = new Set();
  const sockets = new Set();
  let sequence = 0;
  let startedAt;
  let heartbeat;
  let address;

  function overview() {
    const watcherStatuses = watcher.getStatuses().map(publicStatus);
    const projects = config.projects.map(({ id, name, color, defaultRelayMode, threads }) => {
      const status = watcherStatuses.find(item => item.projectId === id);
      return {
        id, name, color, defaultRelayMode, watcherStatus: status?.watcherStatus ?? 'STARTING',
        inboxGroup: byProject.get(id).primaryId, threads: publicThreads(threads),
        ...(status?.error && { error: status.error }),
      };
    });
    return { projects, watcherStatuses };
  }

  function snapshot() {
    const { tasks, unmatchedReports } = stateStore.getBoardState();
    const { enabled, sound, browserAudio } = config.notifications;
    return {
      ...overview(), notifications: { enabled, sound, browserAudio }, tasks, unmatchedReports,
      serverTime: new Date().toISOString(),
    };
  }

  function frame(event, data) {
    return `id: ${++sequence}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  }

  function send(client, payload) {
    // Bound queued data for a stalled client. Reconnects receive a fresh snapshot.
    if (client.writableNeedDrain) client.destroy();
    else client.write(payload);
  }

  function broadcast(event, data) {
    if (!/^[\w:-]+$/.test(event)) throw new Error('Invalid event name');
    // A reload publishes all watcher statuses in one consistent snapshot.
    if (switching && event === 'watcher:status') return;
    const payload = frame(event, event === 'watcher:status' ? publicStatus(data) : data);
    for (const client of clients) send(client, payload);
    if (event === 'task:ready' && config.notifications.enabled && data.task.source !== 'manual') {
      const { task } = data;
      const project = config.projects.find(p => p.id === task.projectId);
      Promise.resolve().then(() => notifier.notifyTaskReady(task, project))
        .catch(error => console.error('Notification failed:', error?.message ?? error));
    }
  }

  function reloadFailure(error) {
    let message = '配置重载失败，请检查配置文件和本地读写权限。';
    if (error instanceof ConfigError && error.field) message = '配置字段无效 · ' + error.field;
    if (error?.cause instanceof SyntaxError) message = '配置文件 JSON 格式无效，请修正后重新保存。';
    if (!stopping) broadcast('config:error', { message });
    return new RequestError(400, 'CONFIG_RELOAD_FAILED', message);
  }

  async function applyConfig({ edit, automatic } = {}) {
    if (stopping) throw new RequestError(503, 'SERVER_STOPPING');
    if (!resolvedConfigPath) throw new RequestError(400, 'NO_CONFIG_FILE');
    try {
      // Suppress only the exact bytes we wrote, never the next external edit.
      if (automatic && lastWrite && await readFile(resolvedConfigPath, 'utf8') === lastWrite) {
        lastWrite = undefined;
        return;
      }
      let source;
      let next;
      if (edit) {
        source = await readConfigSource(resolvedConfigPath);
        const base = path.dirname(resolvedConfigPath);
        validateConfig(source.raw, base);
        const project = source.raw.projects.find(p => p.id === edit.id);
        if (!project) throw new RequestError(404, 'PROJECT_NOT_FOUND');
        project.threads ??= {};
        project.threads[edit.agent] = edit.thread;
        next = validateConfig(source.raw, base);
      } else {
        lastWrite = undefined;
        next = await loadConfig(resolvedConfigPath);
      }
      const restart = next.server.port !== configuredPort || fileNameKey(next.stateFile) !== fileNameKey(stateFile);
      // Recheck the read-only boundary against the actual store, even if the
      // edited file also specified a different stateFile. Keep CLI overrides.
      next.server.port = requestedPort;
      next.stateFile = stateFile;
      const effective = validateConfig(next);
      const groups = groupInboxes(effective.projects);
      const threadsOnly = edit && isDeepStrictEqual(effective, {
        ...config, projects: config.projects.map(p => p.id === edit.id ?
          { ...p, threads: { ...p.threads, [edit.agent]: edit.thread } } : p),
      });
      const written = edit && await saveConfigSource(resolvedConfigPath, source);
      switching = true;
      if (threadsOnly) await stateStore.setProjects(effective.projects);
      else await watcher.reload(effective);
      config = effective;
      byProject = groups.byProject;
      notifier.setOptions?.(config.notifications);
      if (edit) {
        lastWrite = written;
        const state = snapshot();
        broadcast('snapshot', state);
        return { ok: true, project: state.projects.find(p => p.id === edit.id) };
      }
      const result = { projectCount: config.projects.length, warnings: restart ? [RESTART_WARNING] : [] };
      // Deliver both frames together even when a large snapshot causes backpressure.
      const update = frame('snapshot', snapshot()) + frame('config:reloaded', result);
      for (const client of clients) send(client, update);
      return { ok: true, ...result };
    } catch (error) {
      if (error instanceof RequestError) throw error;
      lastWrite = undefined;
      throw reloadFailure(error);
    } finally {
      switching = false;
    }
  }

  function reloadConfig(options) {
    if (!options?.edit) clearTimeout(reloadTimer);
    const operation = reloadQueue.then(() => applyConfig(options));
    // The next save must still run after an invalid edit. Automatic failures
    // are reported via SSE, while a manual caller receives the original error.
    reloadQueue = operation.catch(() => {});
    return operation;
  }

  function watchConfig() {
    const basename = fileNameKey(path.basename(resolvedConfigPath));
    configWatcher = watch(path.dirname(resolvedConfigPath), { persistent: true, recursive: false },
      (_event, name) => {
        if (stopping || (name != null && fileNameKey(String(name)) !== basename)) return;
        clearTimeout(reloadTimer);
        reloadTimer = setTimeout(reloadConfig, 350, { automatic: true });
      });
    configWatcher.on('error', () => {
      if (!stopping) broadcast('config:error', { message: '配置目录监听中断，请使用「重载配置」。' });
    });
  }

  function subscribe(res) {
    if (clients.size >= 50) throw new RequestError(503, 'SSE_LIMIT');
    const first = frame('snapshot', snapshot());
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive' });
    clients.add(res);
    res.once('close', () => clients.delete(res));
    send(res, first);
  }

  async function taskAction(res, id, action, body) {
    let task;
    let event = 'task:updated';
    switch (action) {
      case 'dispatch':
        task = await stateStore.dispatchTask(id);
        break;
      case 'complete': {
        let report;
        if (Object.hasOwn(body, 'reportId')) {
          report = stateStore.getSnapshot().unmatchedReports.find(r => r.id === body.reportId);
          if (!report) throw new RequestError(404, 'REPORT_NOT_FOUND');
        }
        task = await stateStore.completeTask(id, { report, source: 'manual', notes: body.notes });
        event = 'task:ready';
        break;
      }
      case 'relay':
        task = await stateStore.relayTask(id);
        event = 'task:relayed';
        break;
      case 'reopen':
        task = await stateStore.reopenTask(id, { confirm: body.confirm });
        break;
      case 'PATCH':
        task = await stateStore.updateTask(id, body);
        break;
      case 'DELETE':
        await stateStore.deleteTask(id);
        broadcast('task:deleted', { deletedId: id });
        return json(res, 200, { deletedId: id });
    }
    broadcast(event, {
      projectId: task.projectId, task, report: task.report,
      ...(event === 'task:ready' && { groupProjectIds: byProject.get(task.projectId)?.groupProjectIds }),
    });
    json(res, 200, { task });
  }

  async function respond(req, res) {
    const { method } = req;
    const writing = ['POST', 'PATCH', 'DELETE'].includes(method);
    checkHeaders(req, address.port, writing);
    // Use the raw request target. Never normalize traversal segments into allowed routes.
    const route = req.url.split('?', 1)[0];
    if (method === 'GET' && assets.has(route)) {
      const [file, type] = assets.get(route);
      const content = await readFile(new URL('../public/' + file, import.meta.url));
      res.writeHead(200, { 'Content-Type': type.startsWith('text/') ? type + '; charset=utf-8' : type });
      return res.end(content);
    }
    const body = writing ? await readBody(req) : {};
    if (method === 'POST' && route === '/api/config/reload') {
      return json(res, 200, await reloadConfig());
    }
    const threads = /^\/api\/projects\/([^/]+)\/threads$/.exec(route);
    if (method === 'PATCH' && threads) {
      const edit = threadEdit(threads[1], body);
      return json(res, 200, await reloadConfig({ edit }));
    }
    await reloadQueue;
    if (stopping) throw new RequestError(503, 'SERVER_STOPPING');
    switch (method + ' ' + route) {
      case 'GET /api/health':
        return json(res, 200, {
          ok: true, version, uptimeMs: Date.now() - startedAt, host, port: address.port,
          projects: overview().projects,
        });
      case 'GET /api/state':
        return json(res, 200, snapshot());
      case 'GET /api/events':
        return subscribe(res);
      case 'POST /api/parse-card': {
        if (typeof body.text !== 'string') throw new RequestError(400, 'INVALID_TEXT');
        const fields = parseRoutingCard(body.text, config.projects);
        const warnings = [];
        if (!fields.targetAgent) warnings.push('未识别发往目标，请补充 Agent。');
        if (!fields.projectId) warnings.push(fields.projectHint ?
          `项目「${fields.projectHint}」尚未在 config.json 登记，请先添加项目与报告盒后再派发，避免发错！` :
          '未匹配到项目，请手动选择。');
        return json(res, 200, { ok: true, fields, warnings });
      }
      case 'POST /api/tasks': {
        const task = await stateStore.createTask(body);
        broadcast('task:created', { task });
        return json(res, 201, { task });
      }
      case 'POST /api/notifications/test':
        return json(res, 200, await notifier.sendTest());
    }
    const task = /^\/api\/tasks\/([^/]+)(?:\/(dispatch|complete|relay|reopen))?$/.exec(route);
    if (task && (task[2] ? method === 'POST' : ['PATCH', 'DELETE'].includes(method))) {
      return taskAction(res, task[1], task[2] || method, body);
    }
    const dismiss = /^\/api\/unmatched\/([^/]+)\/dismiss$/.exec(route);
    if (method === 'POST' && dismiss) {
      const dismissedId = dismiss[1];
      if (!await stateStore.dismissUnmatchedReport(dismissedId)) throw new RequestError(404, 'REPORT_NOT_FOUND');
      broadcast('report:unmatched_dismissed', { dismissedId });
      return json(res, 200, { dismissedId });
    }
    throw new RequestError(404, 'NOT_FOUND');
  }

  const server = http.createServer({ requireHostHeader: false }, (req, res) => {
    for (const [key, value] of Object.entries(HEADERS)) res.setHeader(key, value);
    respond(req, res).catch(error => {
      req.resume();
      fail(res, error);
    });
  });
  // HTTP parsing failures bypass the request handler and its response headers.
  server.on('clientError', (error, socket) => {
    if (!socket.writable || socket.bytesWritten || error.code === 'ECONNRESET') {
      socket.destroy();
      return;
    }
    const body = JSON.stringify({ error: { code: 'INVALID_REQUEST', message: 'Invalid HTTP request' } });
    socket.end([
      'HTTP/1.1 400 Bad Request',
      ...Object.entries(HEADERS).map(([name, value]) => name + ': ' + value),
      'Connection: close',
      'Content-Type: application/json; charset=utf-8',
      'Content-Length: ' + Buffer.byteLength(body),
      '', body,
    ].join('\r\n'));
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  return {
    broadcast,
    getUrl: () => address?.url,
    async start() {
      if (address) return { ...address };
      stopping = false;
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(requestedPort, host, () => {
          server.off('error', reject);
          resolve();
        });
      });
      const { port } = server.address();
      address = { host, port, url: `http://${host}:${port}` };
      startedAt = Date.now();
      if (resolvedConfigPath) {
        try {
          watchConfig();
        } catch (error) {
          await this.stop();
          throw error;
        }
      }
      heartbeat = setInterval(() => {
        for (const client of clients) send(client, ': ping\n\n');
      }, 15000);
      return { ...address };
    },
    async stop() {
      if (!address) return;
      stopping = true;
      configWatcher?.close();
      clearTimeout(reloadTimer);
      clearInterval(heartbeat);
      await reloadQueue;
      if (resolvedConfigPath) await watcher.stop();
      for (const client of clients) client.end();
      clients.clear();
      const closed = new Promise(resolve => server.close(resolve));
      for (const socket of sockets) socket.destroy();
      await closed;
      address = undefined;
    },
  };
}
