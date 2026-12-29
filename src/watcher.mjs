import { watch, promises as fs } from 'node:fs';
import path from 'node:path';
import { setMaxListeners } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { globToRegExp, inspectReportCompleteness, matchFilenamePattern, parseReport } from './parser.mjs';

const MAX_BYTES = 512 * 1024;
const unchanged = (a, b) => a.size === b.size && a.mtimeMs === b.mtimeMs;
const same = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

function bestMatch(tasks, report) {
  let best;
  let high = 79;
  for (const task of tasks) {
    const match = matchFilenamePattern(report.fileName, task.expectedPattern);
    if (!match.matched) continue;
    const affinity = same(task.targetThread, report.session) || same(task.targetAgent, report.agent);
    const score = match.score + (affinity ? 10 : 0);
    if (score > high || (score === high && task.dispatchedAt < best.dispatchedAt)) {
      high = score;
      best = task;
    }
  }
  return best;
}

async function readRange(handle, position, length) {
  const bytes = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(bytes, offset, length - offset, position + offset);
    if (!bytesRead) return null;
    offset += bytesRead;
  }
  return bytes.toString('utf8');
}

async function readReport(filePath, fileName, stat, tailBytes, projectId) {
  const handle = await fs.open(filePath, 'r');
  try {
    const { size, mtimeMs } = stat;
    const head = await readRange(handle, 0, Math.min(size, 4096));
    const tailSize = Math.min(size, tailBytes);
    const tail = await readRange(handle, size - tailSize, tailSize);
    if (head === null || tail === null || !inspectReportCompleteness(fileName, head, tail).isComplete) {
      return null;
    }
    const text = await readRange(handle, 0, size);
    if (text === null || !unchanged(stat, await handle.stat())) return null;
    const report = parseReport(fileName, text, { projectId, filePath, size, mtimeMs });
    return report.isComplete ? report : null;
  } finally {
    await handle.close();
  }
}

export function createReportWatcher({ config, stateStore, onEvent = () => {} }) {
  const options = config.watcher;
  const ignored = options.ignoredPatterns.map(globToRegExp);
  const statuses = new Map();
  const handles = new Set();
  const jobs = new Set();
  const files = new Map();
  const scans = new Map();
  let controller;
  let routing = Promise.resolve();

  function emit(type, data) {
    if (!controller.signal.aborted) onEvent(type, data);
  }

  function status(project, watcherStatus, error) {
    const info = { projectId: project.id, reportsDir: project.reportsDir, watcherStatus };
    if (error) info.error = error.code || error.message;
    statuses.set(project.id, info);
    emit('watcher:status', { ...info });
  }

  function track(work, project, fileName) {
    const job = work.catch(error => {
      if (error.name === 'AbortError' || (fileName && error.code === 'ENOENT')) return;
      emit('watcher:error', { projectId: project.id, fileName, error: error.code || error.message });
    }).finally(() => jobs.delete(job));
    jobs.add(job);
    return job;
  }

  async function retry(operation, signal) {
    for (let attempt = 0; ; ++attempt) {
      signal.throwIfAborted();
      try {
        return await operation();
      } catch (error) {
        if (!['EBUSY', 'EACCES'].includes(error.code) || attempt >= 5) throw error;
        await delay(20 * 2 ** attempt, undefined, { signal });
      }
    }
  }

  async function route(file, report, startup) {
    const { projectId, fileName, size, mtimeMs } = report;
    const candidates = stateStore.getRunningTasksForProject(projectId)
      .filter(task => task.status === 'RUNNING' && task.projectId === projectId &&
        mtimeMs >= Date.parse(task.dispatchedAt) - 5000);
    const task = bestMatch(candidates, report);
    const seen = { projectId, fileName, size, mtimeMs, isComplete: true };
    // A writer can touch an already bound report again, including after a restart.
    const bound = stateStore.getSnapshot().tasks.some(t =>
      t.projectId === projectId && t.report?.fileName === fileName);
    if (bound || (startup && !task)) {
      await stateStore.recordSeenFile(file.key, seen);
    } else if (task) {
      const ready = await stateStore.completeTask(task.id, { report, source: 'watcher' });
      await stateStore.recordSeenFile(file.key, seen);
      emit('task:ready', { projectId, task: ready, report });
    } else {
      await stateStore.recordSeenFile(file.key, seen);
      const unmatched = await stateStore.addUnmatchedReport(report);
      emit('report:unmatched', { projectId, report: unmatched });
    }
  }

  async function inspect(file, startup, signal) {
    const { project, fileName, key } = file;
    const filePath = path.join(project.reportsDir, fileName);
    const stat = () => retry(() => fs.stat(filePath), signal);
    const first = await stat();
    if (!first.isFile()) return;
    await delay(options.quiescenceMs, undefined, { signal });
    const second = await stat();
    signal.throwIfAborted();
    if (!second.isFile()) return;
    if (!second.size || !unchanged(first, second)) return 'partial';
    const seen = stateStore.getSeenFile(key);
    if (seen?.isComplete && unchanged(seen, second)) return;
    if (second.size > MAX_BYTES) {
      emit('watcher:error', { projectId: project.id, fileName, error: 'REPORT_TOO_LARGE' });
      return;
    }
    const report = await retry(() =>
      readReport(filePath, fileName, second, options.tailBytes, project.id), signal);
    if (!report || !unchanged(second, await stat())) return 'partial';
    // Different files can finish their checks together. Select against the latest task state.
    const next = routing.then(() => {
      signal.throwIfAborted();
      return route(file, report, startup);
    });
    routing = next.catch(() => {});
    await next;
  }

  function schedule(file, wait) {
    clearTimeout(file.timer);
    file.timer = setTimeout(() => {
      file.timer = null;
      const signal = controller.signal;
      const startup = file.startup;
      file.busy = true;
      const work = inspect(file, startup, signal).then(result => {
        if (result !== 'partial' || signal.aborted) return;
        if (!file.deadline) {
          file.deadline = Date.now() + options.partialMaxWaitMs;
          emit('report:partial', { projectId: file.project.id, fileName: file.fileName });
        }
        if (!signal.aborted && Date.now() + options.partialPollIntervalMs + options.quiescenceMs <= file.deadline) {
          schedule(file, options.partialPollIntervalMs);
        }
      }).finally(() => {
        file.busy = false;
        if (signal.aborted) return;
        if (file.dirty) {
          file.dirty = false;
          schedule(file, options.debounceMs);
        } else if (!file.timer) {
          files.delete(file.key);
        }
      });
      track(work, file.project, file.fileName);
    }, wait);
  }

  function enqueue(project, fileName, startup) {
    if (controller.signal.aborted || !/\.md$/i.test(fileName) ||
        path.basename(fileName) !== fileName || ignored.some(re => re.test(fileName))) return;
    const key = `${project.id}::${fileName}`;
    let file = files.get(key);
    if (!file) {
      file = { project, fileName, key, startup };
      files.set(key, file);
    }
    if (!startup) file.startup = false;
    if (file.busy) file.dirty = true;
    else schedule(file, options.debounceMs);
  }

  async function scan(project, startup) {
    const names = await retry(() => fs.readdir(project.reportsDir), controller.signal);
    for (const name of names) enqueue(project, name, startup);
  }

  function rescan(project) {
    if (scans.has(project.id)) return;
    scans.set(project.id, setTimeout(() => {
      scans.delete(project.id);
      track(scan(project, false), project);
    }, options.debounceMs));
  }

  async function startProject(project) {
    const { signal } = controller;
    try {
      const dir = await retry(() => fs.stat(project.reportsDir), signal);
      if (signal.aborted) return;
      if (!dir.isDirectory()) return status(project, 'MISSING_DIR');
      const handle = await retry(() => watch(project.reportsDir,
        { persistent: true, recursive: false }, (_event, name) => {
          if (signal.aborted) return;
          if (name == null) rescan(project);
          else enqueue(project, name, false);
        }), signal);
      if (signal.aborted) return handle.close();
      handles.add(handle);
      handle.on('error', error => {
        handle.close();
        handles.delete(handle);
        if (!signal.aborted) status(project, 'ERROR', error);
      });
      status(project, 'WATCHING');
      if (options.scanExistingOnStart) await scan(project, true);
    } catch (error) {
      if (!signal.aborted) {
        status(project, ['ENOENT', 'ENOTDIR'].includes(error.code) ? 'MISSING_DIR' : 'ERROR', error);
      }
    }
  }

  return {
    async start() {
      if (controller) return;
      controller = new AbortController();
      setMaxListeners(0, controller.signal);
      await Promise.all(config.projects.map(project => track(startProject(project), project)));
    },

    async stop() {
      if (!controller) return;
      controller.abort();
      for (const handle of handles) handle.close();
      for (const file of files.values()) clearTimeout(file.timer);
      for (const timer of scans.values()) clearTimeout(timer);
      handles.clear();
      files.clear();
      scans.clear();
      await Promise.allSettled([...jobs]);
      controller = undefined;
    },

    getStatuses: () => structuredClone([...statuses.values()]),
  };
}
