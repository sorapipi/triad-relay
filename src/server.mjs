import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { parseRoutingCard } from './parser.mjs';
import { StateError } from './state.mjs';

const LIMIT = 256 * 1024;
const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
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

export function createRelayServer({
  config, stateStore, watcher, version = '1.0.0',
  notifier = { notifyTaskReady: noop, sendTest: noop },
}) {
  const { host, port: requestedPort } = config.server;
  if (host !== '127.0.0.1') throw new Error('Loopback host required');
  const clients = new Set();
  const sockets = new Set();
  let sequence = 0;
  let startedAt;
  let heartbeat;
  let address;

  function overview() {
    const watcherStatuses = watcher.getStatuses().map(publicStatus);
    const projects = config.projects.map(({ id, name, color, defaultRelayMode }) => {
      const status = watcherStatuses.find(item => item.projectId === id);
      return {
        id, name, color, defaultRelayMode, watcherStatus: status?.watcherStatus ?? 'STARTING',
        ...(status?.error && { error: status.error }),
      };
    });
    return { projects, watcherStatuses };
  }

  function snapshot() {
    const { tasks, unmatchedReports } = stateStore.getSnapshot();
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
    const payload = frame(event, event === 'watcher:status' ? publicStatus(data) : data);
    for (const client of clients) send(client, payload);
    if (event === 'task:ready' && config.notifications.enabled && data.task.source !== 'manual') {
      const { task } = data;
      const project = config.projects.find(p => p.id === task.projectId);
      Promise.resolve().then(() => notifier.notifyTaskReady(task, project))
        .catch(error => console.error('Notification failed:', error?.message ?? error));
    }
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
    broadcast(event, { projectId: task.projectId, task, report: task.report });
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
      res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' });
      return res.end(content);
    }
    const body = writing ? await readBody(req) : {};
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
        if (!fields.projectId) warnings.push('未匹配到项目，请手动选择。');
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
      heartbeat = setInterval(() => {
        for (const client of clients) send(client, ': ping\n\n');
      }, 15000);
      return { ...address };
    },
    async stop() {
      if (!address) return;
      clearInterval(heartbeat);
      for (const client of clients) client.end();
      clients.clear();
      const closed = new Promise(resolve => server.close(resolve));
      for (const socket of sockets) socket.destroy();
      await closed;
      address = undefined;
    },
  };
}
