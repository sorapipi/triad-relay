import http from 'node:http';
import { watch } from 'node:fs';
import { mkdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parseRoutingCard } from './parser.mjs';
import { StateError } from './state.mjs';
import {
  ConfigError, fileNameKey, groupInboxes, loadConfig, publicThreads, readConfigSource,
  containsFile, saveConfigSource, THREAD_KEYS, validateConfig, validProjectColor, validProjectId, VALID_RELAY_MODES,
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

// Full report paths are needed only when the user explicitly copies a handoff.
function publicReport(report) {
  if (!report) return report;
  const { filePath, ...visible } = report;
  return visible;
}

function publicTask(task) {
  if (!task.report?.filePath) return task;
  const file = task.report.filePath.replace(/[\r\n\u2028\u2029]+/g, ' ');
  const relayPayload = task.relayPayload.replaceAll(file, () => task.report.fileName);
  return { ...task, report: publicReport(task.report), relayPayload };
}

function threadLabel(agent, thread) {
  if (!THREAD_KEYS.includes(agent) || typeof thread !== 'string' || thread.trim().length > 160 ||
      publicThreads({ [agent]: thread })[agent] === undefined ||
      publicThreads({ [agent]: thread.trim() })[agent] === undefined) {
    throw new RequestError(400, 'INVALID_THREAD');
  }
  return thread.trim();
}

function threadEdit(id, body) {
  const { agent, thread } = body;
  if (!THREAD_KEYS.includes(agent)) throw new RequestError(400, 'INVALID_AGENT');
  if (Object.keys(body).some(key => key !== 'agent' && key !== 'thread')) {
    throw new RequestError(400, 'INVALID_BODY');
  }
  return { id, agent, thread: threadLabel(agent, thread) };
}

const cleanText = value => typeof value === 'string' && !/[\x00-\x1f\x7f-\x9f]/.test(value);
const projectFields = ['id', 'name', 'color', 'defaultRelayMode', 'reportsDirMode', 'category', 'threads'];

function newProject(body, current, base) {
  const { id, name, color, defaultRelayMode = 'summary_path', reportsDirMode: mode, threads, category } = body;
  const allowed = projectFields.concat(mode === 'custom' ? ['reportsDir', 'createDir'] : ['referenceProjectId']);
  if (Object.keys(body).some(key => !allowed.includes(key))) throw new RequestError(400, 'INVALID_BODY');
  if (!validProjectId(id)) throw new RequestError(400, 'INVALID_PROJECT_ID');
  if (current.projects.some(p => p.id === id)) throw new RequestError(409, 'PROJECT_EXISTS');
  if (!cleanText(name) || !name.trim() || name.trim().length > 80) throw new RequestError(400, 'INVALID_PROJECT_NAME');
  if (!validProjectColor(color)) throw new RequestError(400, 'INVALID_COLOR');
  if (!VALID_RELAY_MODES.includes(defaultRelayMode)) throw new RequestError(400, 'INVALID_RELAY_MODE');
  if (!['sibling', 'share', 'custom'].includes(mode)) throw new RequestError(400, 'INVALID_REPORTS_DIR_MODE');
  const project = { id, name: name.trim(), color, defaultRelayMode };
  if (category !== undefined) {
    if (!cleanText(category) || category.trim().length > 32) throw new RequestError(400, 'INVALID_CATEGORY');
    project.category = category.trim();
  }
  if (threads !== undefined) {
    if (!threads || typeof threads !== 'object' || Array.isArray(threads)) throw new RequestError(400, 'INVALID_THREAD');
    project.threads = Object.fromEntries(Object.entries(threads).map(([k, v]) => [k, threadLabel(k, v)]));
  }
  let dir;
  if (mode === 'custom') {
    if (!cleanText(body.reportsDir) || !body.reportsDir.trim() ||
        (body.createDir !== undefined && typeof body.createDir !== 'boolean')) {
      throw new RequestError(400, 'INVALID_REPORTS_DIR');
    }
    const input = body.reportsDir.trim();
    if (/^[a-z]:[\\/]*$/i.test(input) || /^[\\/]{2}[?.][\\/]/.test(input)) {
      throw new RequestError(400, 'INVALID_REPORTS_DIR');
    }
    dir = path.resolve(base, input);
  } else {
    const ref = current.projects.find(p => p.id === body.referenceProjectId);
    if (!ref) throw new RequestError(404, 'REFERENCE_PROJECT_NOT_FOUND');
    dir = mode === 'share' ? ref.reportsDir : path.join(path.dirname(ref.reportsDir), id + '-reports-box');
  }
  if (dir === path.parse(dir).root) throw new RequestError(400, 'INVALID_REPORTS_DIR');
  project.reportsDir = (path.relative(base, dir) || '.').split(path.sep).join('/');
  return project;
}

// Resolve an existing ancestor even when the new directory or state file is absent.
async function physicalPath(file) {
  try {
    return await realpath(file);
  } catch (error) {
    const parent = path.dirname(file);
    if (error.code !== 'ENOENT' || parent === file) throw error;
    return path.join(await physicalPath(parent), path.basename(file));
  }
}

async function prepareInbox(dir, create, stateFiles) {
  try {
    const existing = await stat(dir).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (existing && !existing.isDirectory()) throw new RequestError(400, 'REPORTS_DIR_IS_FILE');
    const physical = await physicalPath(dir);
    if (physical === path.parse(physical).root) throw new RequestError(400, 'INVALID_REPORTS_DIR');
    for (const file of new Set(stateFiles)) {
      if (containsFile(physical, await physicalPath(file))) throw new RequestError(400, 'INVALID_REPORTS_DIR');
    }
    if (!existing && create) await mkdir(dir, { recursive: true });
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError(400, 'INVALID_REPORTS_DIR');
  }
}

export function createRelayServer({
  config, stateStore, watcher, version = '1.3.0',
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
    const projects = config.projects.map(({ id, name, color, defaultRelayMode, threads, category }) => {
      const status = watcherStatuses.find(item => item.projectId === id);
      return {
        id, name, color, defaultRelayMode, watcherStatus: status?.watcherStatus ?? 'STARTING',
        inboxGroup: byProject.get(id).primaryId, threads: publicThreads(threads),
        // Only the two built-in display groups are public. Keep private extension labels on disk.
        ...(['OpenSource', 'OSS', 'PhD'].includes(category) && { category }),
        ...(status?.error && { error: status.error }),
      };
    });
    return { projects, watcherStatuses };
  }

  function snapshot() {
    const { tasks, unmatchedReports } = stateStore.getBoardState();
    const { enabled, sound, browserAudio } = config.notifications;
    return {
      ...overview(), notifications: { enabled, sound, browserAudio },
      tasks: tasks.map(publicTask), unmatchedReports: unmatchedReports.map(publicReport),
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
    const visible = event === 'watcher:status' ? publicStatus(data) : { ...data };
    if (data.task) visible.task = publicTask(data.task);
    if (data.report) visible.report = publicReport(data.report);
    const payload = frame(event, visible);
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

  async function applyConfig({ edit, add, automatic } = {}) {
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
      if (edit || add) {
        source = await readConfigSource(resolvedConfigPath);
        const base = path.dirname(resolvedConfigPath);
        const current = validateConfig(source.raw, base);
        if (add) {
          source.raw.projects.push(newProject(add, current, base));
        } else {
          const project = source.raw.projects.find(p => p.id === edit.id);
          if (!project) throw new RequestError(404, 'PROJECT_NOT_FOUND');
          project.threads ??= {};
          project.threads[edit.agent] = edit.thread;
        }
        next = validateConfig(source.raw, base);
      } else {
        lastWrite = undefined;
        next = await loadConfig(resolvedConfigPath);
      }
      const restart = next.server.port !== configuredPort || fileNameKey(next.stateFile) !== fileNameKey(stateFile);
      // Recheck the read-only boundary against the actual store, even if the
      // edited file also specified a different stateFile. Keep CLI overrides.
      const effective = validateConfig({ ...next, server: { ...next.server, port: requestedPort }, stateFile });
      const groups = groupInboxes(effective.projects);
      const threadsOnly = edit && isDeepStrictEqual(effective, {
        ...config, projects: config.projects.map(p => p.id === edit.id ?
          { ...p, threads: { ...p.threads, [edit.agent]: edit.thread } } : p),
      });
      if (add) {
        const create = add.reportsDirMode === 'sibling' || (add.reportsDirMode === 'custom' && add.createDir !== false);
        await prepareInbox(effective.projects.at(-1).reportsDir, create, [next.stateFile, stateFile]);
      }
      if (source) lastWrite = await saveConfigSource(resolvedConfigPath, source);
      switching = true;
      if (threadsOnly) await stateStore.setProjects(effective.projects);
      else await watcher.reload(effective);
      config = effective;
      byProject = groups.byProject;
      notifier.setOptions?.(config.notifications);
      const state = snapshot();
      if (edit) {
        broadcast('snapshot', state);
        return { ok: true, project: state.projects.find(p => p.id === edit.id) };
      }
      const result = { projectCount: config.projects.length, warnings: restart ? [RESTART_WARNING] : [] };
      // Deliver both frames together even when a large snapshot causes backpressure.
      const update = frame('snapshot', state) + frame('config:reloaded', result);
      for (const client of clients) send(client, update);
      if (add) return { ok: true, project: state.projects.at(-1) };
      return { ok: true, ...result };
    } catch (error) {
      if (error instanceof RequestError) throw error;
      if (add && error.field === 'stateFile inside reportsDir') throw new RequestError(400, 'INVALID_REPORTS_DIR');
      lastWrite = undefined;
      throw reloadFailure(error);
    } finally {
      switching = false;
    }
  }

  function reloadConfig(options) {
    if (!options?.edit && !options?.add) clearTimeout(reloadTimer);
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
    json(res, 200, { task: publicTask(task) });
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
    if (method === 'POST' && route === '/api/projects') {
      return json(res, 201, await reloadConfig({ add: body }));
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
      case 'POST /api/copy': {
        if (Object.keys(body).length !== 1) throw new RequestError(400, 'INVALID_BODY');
        if (typeof body.taskId === 'string') {
          const task = stateStore.getTask(body.taskId);
          if (!task) throw new RequestError(404, 'TASK_NOT_FOUND');
          if (task.status !== 'READY_TO_RELAY') throw new RequestError(409, 'INVALID_TRANSITION');
          return json(res, 200, { text: task.relayPayload });
        }
        if (typeof body.reportId !== 'string') throw new RequestError(400, 'INVALID_BODY');
        const report = stateStore.getBoardState().unmatchedReports.find(r => r.id === body.reportId);
        if (!report) throw new RequestError(404, 'REPORT_NOT_FOUND');
        return json(res, 200, { text: report.filePath || report.fileName });
      }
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
