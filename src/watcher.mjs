import { watch, promises as fs } from 'node:fs';
import path from 'node:path';
import { setMaxListeners } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileNameKey, groupInboxes } from './config.mjs';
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
    const affinity = same(task.targetThread, report.session) ? 15 : same(task.targetAgent, report.agent) ? 10 : 0;
    const score = match.score + affinity;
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

function prepare(config) {
  const options = config.watcher;
  return { groups: groupInboxes(config.projects).groups, options, ignored: options.ignoredPatterns.map(globToRegExp) };
}

export function createReportWatcher({ config, stateStore, onEvent = () => {} }) {
  let { groups, options, ignored } = prepare(config);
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

  function status(group, watcherStatus, error) {
    for (const { id, reportsDir } of group.projects) {
      const info = { projectId: id, reportsDir, watcherStatus };
      if (error) info.error = error.code || 'WATCH_FAILED';
      statuses.set(id, info);
    }
    for (const id of group.groupProjectIds) emit('watcher:status', { ...statuses.get(id) });
  }

  function track(work, group, fileName) {
    const job = work.catch(error => {
      if (error.name === 'AbortError' || (fileName && error.code === 'ENOENT')) return;
      emit('watcher:error', { projectId: group.primaryId, fileName, error: error.code || 'WATCH_FAILED' });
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
    const { groupProjectIds } = file.group;
    const { projectId, fileName, size, mtimeMs } = report;
    const candidates = stateStore.getBoardState().tasks.filter(t => groupProjectIds.includes(t.projectId) &&
      t.status === 'RUNNING' && mtimeMs >= Date.parse(t.dispatchedAt) - 5000);
    const task = bestMatch(candidates, report);
    const seen = { projectId, fileName, size, mtimeMs, isComplete: true, dirKey: file.group.dirKey };
    // A writer can touch an already bound report again, including after a restart.
    const bound = stateStore.isReportBound(report);
    if (bound || (startup && !task)) {
      await stateStore.recordSeenFile(file.key, seen);
    } else if (task) {
      const ready = await stateStore.completeTask(task.id, {
        report: { ...report, projectId: task.projectId }, source: 'watcher',
      });
      await stateStore.recordSeenFile(file.key, seen);
      emit('task:ready', { projectId: task.projectId, groupProjectIds, task: ready, report: ready.report });
    } else {
      const unmatched = await stateStore.addUnmatchedReport({ ...report, groupProjectIds });
      await stateStore.recordSeenFile(file.key, seen);
      emit('report:unmatched', { projectId, groupProjectIds, report: unmatched });
    }
  }

  async function inspect(file, startup, signal) {
    const { group, fileName, key } = file;
    const filePath = path.join(group.reportsDir, fileName);
    const stat = () => retry(() => fs.stat(filePath), signal);
    const first = await stat();
    if (!first.isFile()) return;
    await delay(options.quiescenceMs, undefined, { signal });
    const second = await stat();
    signal.throwIfAborted();
    if (!second.isFile()) return;
    if (!second.size || !unchanged(first, second)) return 'partial';
    const seen = stateStore.findSeenFile(group, fileName, second);
    if (seen) {
      if (seen.projectId !== group.primaryId) {
        await stateStore.recordSeenFile(key, {
          ...seen.info, projectId: group.primaryId, fileName, dirKey: group.dirKey,
        });
      }
      return;
    }
    if (second.size > MAX_BYTES) {
      emit('watcher:error', { projectId: group.primaryId, fileName, error: 'REPORT_TOO_LARGE' });
      return;
    }
    const report = await retry(() =>
      readReport(filePath, fileName, second, options.tailBytes, group.primaryId), signal);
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
          emit('report:partial', {
            projectId: file.group.primaryId, groupProjectIds: file.group.groupProjectIds, fileName: file.fileName,
          });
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
          files.delete(fileNameKey(file.key));
        }
      });
      track(work, file.group, file.fileName);
    }, wait);
  }

  function enqueue(group, fileName, startup) {
    if (controller.signal.aborted || !/\.md$/i.test(fileName) ||
        path.basename(fileName) !== fileName || ignored.some(re => re.test(fileName))) return;
    const key = `${group.primaryId}::${fileName}`;
    let file = files.get(fileNameKey(key));
    if (!file) {
      file = { group, fileName, key, startup };
      files.set(fileNameKey(key), file);
    }
    if (!startup) file.startup = false;
    if (file.busy) file.dirty = true;
    else schedule(file, options.debounceMs);
  }

  async function scan(group, startup) {
    const names = await retry(() => fs.readdir(group.reportsDir), controller.signal);
    for (const name of names) enqueue(group, name, startup);
  }

  function rescan(group) {
    if (scans.has(group.dirKey)) return;
    scans.set(group.dirKey, setTimeout(() => {
      scans.delete(group.dirKey);
      track(scan(group, false), group);
    }, options.debounceMs));
  }

  async function startGroup(group) {
    const { signal } = controller;
    try {
      const dir = await retry(() => fs.stat(group.reportsDir), signal);
      if (signal.aborted) return;
      if (!dir.isDirectory()) return status(group, 'MISSING_DIR');
      const handle = await retry(() => watch(group.reportsDir,
        { persistent: true, recursive: false }, (_event, name) => {
          if (signal.aborted) return;
          if (name == null) rescan(group);
          else enqueue(group, name, false);
        }), signal);
      if (signal.aborted) return handle.close();
      handles.add(handle);
      handle.on('error', error => {
        handle.close();
        handles.delete(handle);
        if (!signal.aborted) status(group, 'ERROR', error);
      });
      status(group, 'WATCHING');
      if (options.scanExistingOnStart) await scan(group, true);
    } catch (error) {
      if (!signal.aborted) {
        status(group, ['ENOENT', 'ENOTDIR'].includes(error.code) ? 'MISSING_DIR' : 'ERROR', error);
      }
    }
  }

  async function start() {
    if (controller) return;
    statuses.clear();
    controller = new AbortController();
    setMaxListeners(0, controller.signal);
    await Promise.all(groups.map(group => track(startGroup(group), group)));
  }

  async function stop() {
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
  }

  async function reload(nextConfig) {
    const prepared = prepare(nextConfig);
    const pending = [...files.values()];
    await stop();
    try {
      // Let pending state writes finish before publishing the new inbox mappings.
      await stateStore.setProjects(nextConfig.projects);
      ({ groups, options, ignored } = prepared);
    } finally {
      // On persistence failure the previous mappings and options are still active.
      await start();
      const retained = new Map(groups.map(group => [group.dirKey, group]));
      for (const file of pending) {
        const group = retained.get(file.group.dirKey);
        if (group && statuses.get(group.primaryId)?.watcherStatus === 'WATCHING') {
          enqueue(group, file.fileName, file.startup);
        }
      }
    }
  }

  return {
    start, stop, reload,
    getStatuses: () => structuredClone([...statuses.values()]),
  };
}
