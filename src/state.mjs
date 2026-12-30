import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { buildRelayPayload, RELAY_MODES } from './parser.mjs';
import { fileNameKey, groupInboxes, normalizeDirKey } from './config.mjs';

export const TASK_STATUSES = Object.freeze({
  QUEUED: 'QUEUED', RUNNING: 'RUNNING', READY_TO_RELAY: 'READY_TO_RELAY', RELAYED: 'RELAYED',
});
const { QUEUED, RUNNING, READY_TO_RELAY, RELAYED } = TASK_STATUSES;
const editable = ['title', 'expectedPattern', 'relayTarget', 'relayMode', 'notes'];
const timestamp = () => new Date().toISOString();
const emptyState = () => ({ schemaVersion: 1, tasks: [], seenFiles: {}, unmatchedReports: [] });

export class StateError extends Error {
  constructor(code) {
    super(code);
    this.name = 'StateError';
    this.code = code;
  }
}

let sequence = 0;
async function persist(file, state) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${++sequence}.tmp`;
  const handle = await fs.open(temp, 'wx');
  try {
    try {
      await handle.writeFile(JSON.stringify(state, null, 2) + '\n');
      await handle.sync();
    } finally {
      await handle.close();
    }
    for (let attempt = 0; ; ++attempt) {
      try {
        await fs.rename(temp, file);
        return;
      } catch (error) {
        if (!['EBUSY', 'EPERM'].includes(error.code) || attempt >= 5) throw error;
        await delay(10 * 2 ** attempt);
      }
    }
  } catch (error) {
    await fs.rm(temp, { force: true });
    throw error;
  }
}

function applyFields(task, patch) {
  for (const field of editable) {
    if (!Object.hasOwn(patch, field)) continue;
    if (typeof patch[field] !== 'string') throw new StateError('INVALID_FIELD');
    task[field] = patch[field];
  }
  if (!RELAY_MODES.includes(task.relayMode)) throw new StateError('INVALID_RELAY_MODE');
}

export function createStateStore({ stateFile, projects }) {
  let projectById = new Map(projects.map(p => [p.id, p]));
  let { byProject, groups } = groupInboxes(projects);
  const inbox = id => byProject.get(id)?.dirKey ?? id;
  const reportDir = report => report.filePath ? normalizeDirKey(path.dirname(report.filePath)) : inbox(report.projectId);
  const sameReport = (left, right) => reportDir(left) === reportDir(right) &&
    fileNameKey(left.fileName) === fileNameKey(right.fileName);
  const seenKeys = new Map();
  const seenByInbox = new Map();
  let state = emptyState();
  let queue = Promise.resolve();

  // A project may move to a different inbox or leave a shared one entirely.
  // Index legacy project-prefixed records before switching the live mappings.
  function indexSeen(key, info) {
    seenKeys.set(fileNameKey(key), key);
    const split = key.indexOf('::');
    if (split < 0 || !info) return;
    const id = key.slice(0, split);
    const name = fileNameKey(key.slice(split + 2));
    const location = (info.dirKey ?? inbox(id)) + '\0' + name;
    if (!seenByInbox.has(location)) seenByInbox.set(location, new Map());
    seenByInbox.get(location).set(id, info);
  }

  function trayReport(report) {
    const dir = reportDir(report);
    const group = groups.find(g => g.dirKey === dir);
    if (!group) return report;
    return { ...report, projectId: group.primaryId, groupProjectIds: [...group.groupProjectIds] };
  }

  function enqueue(work) {
    const result = queue.then(work);
    queue = result.catch(() => {}); // A failed operation must not poison later writes.
    return result;
  }

  function load() {
    return enqueue(async () => {
      let next;
      try {
        next = JSON.parse(await fs.readFile(stateFile, 'utf8'));
        if (next?.schemaVersion !== 1 || !Array.isArray(next.tasks) ||
            !Array.isArray(next.unmatchedReports) || !next.seenFiles ||
            typeof next.seenFiles !== 'object' || Array.isArray(next.seenFiles)) {
          throw new StateError('INVALID_STATE');
        }
      } catch (error) {
        if (error instanceof SyntaxError || error.code === 'INVALID_STATE') {
          await fs.rename(stateFile, `${stateFile}.corrupt.${Date.now()}`);
        } else if (error.code !== 'ENOENT') {
          throw error;
        }
        next = emptyState();
        await persist(stateFile, next);
      }
      // Older stores may contain a tray copy for every project in one inbox.
      // Keep the newest ID and discard stale copies of already bound reports.
      const tray = [];
      for (const item of next.unmatchedReports) {
        if (tray.some(r => sameReport(r, item)) ||
            next.tasks.some(t => t.report && sameReport(t.report, item))) continue;
        tray.push(trayReport(item));
      }
      next.unmatchedReports = tray;
      seenKeys.clear();
      seenByInbox.clear();
      for (const [key, info] of Object.entries(next.seenFiles)) indexSeen(key, info);
      state = next;
      return structuredClone(state);
    });
  }

  // Serialize the entire transaction, including the transition guard.
  function mutate(change, afterSave) {
    return enqueue(async () => {
      const draft = structuredClone(state);
      const result = change(draft);
      await persist(stateFile, draft);
      state = draft;
      afterSave?.();
      return structuredClone(result);
    });
  }

  function changeTask(id, allowed, update) {
    return mutate(draft => {
      const task = draft.tasks.find(t => t.id === id);
      if (!task) throw new StateError('TASK_NOT_FOUND');
      if (!allowed.includes(task.status)) {
        throw new StateError(task.status === RELAYED ? 'ALREADY_RELAYED' : 'INVALID_TRANSITION');
      }
      update(task, draft);
      task.updatedAt = timestamp();
      return task;
    });
  }

  function refreshPayload(task) {
    const project = projectById.get(task.projectId);
    if (!project) throw new StateError('UNKNOWN_PROJECT');
    task.relayPayload = buildRelayPayload(task, task.report, project);
  }

  return {
    load,
    setProjects(nextProjects) {
      const nextById = new Map(nextProjects.map(p => [p.id, p]));
      const nextInboxes = groupInboxes(nextProjects);
      return enqueue(async () => {
        // Only copy changed cards. Do not run startup deduplication or replace the store.
        let changed = false;
        const tasks = state.tasks.map(task => {
          const project = nextById.get(task.projectId);
          if (!project || task.status !== READY_TO_RELAY) return task;
          const relayPayload = buildRelayPayload(task, task.report, project);
          if (relayPayload === task.relayPayload) return task;
          changed = true;
          return { ...task, relayPayload };
        });
        if (changed) {
          const next = { ...state, tasks };
          await persist(stateFile, next);
          state = next;
        }
        projectById = nextById;
        ({ byProject, groups } = nextInboxes);
      });
    },
    save: () => enqueue(() => persist(stateFile, state)),
    getSnapshot: () => structuredClone(state),
    getBoardState: () => structuredClone({
      tasks: state.tasks, unmatchedReports: state.unmatchedReports.map(trayReport),
    }),
    isReportBound: report => state.tasks.some(t => t.report && sameReport(t.report, report)),
    getTask: id => structuredClone(state.tasks.find(t => t.id === id) ?? null),
    getRunningTasksForProject: projectId => structuredClone(
      state.tasks.filter(t => t.projectId === projectId && t.status === RUNNING)),

    createTask(input) {
      return mutate(draft => {
        const project = projectById.get(input.projectId);
        if (!project) throw new StateError('UNKNOWN_PROJECT');
        const now = timestamp();
        const running = input.dispatchImmediately === true;
        const task = {
          id: randomUUID(), projectId: project.id, title: '', expectedPattern: '',
          targetAgent: String(input.targetAgent ?? ''), targetThread: String(input.targetThread ?? ''),
          instructionText: String(input.instructionText ?? ''), relayTarget: '',
          relayMode: project.defaultRelayMode, notes: '', status: running ? RUNNING : QUEUED,
          createdAt: now, updatedAt: now, dispatchedAt: running ? now : null,
          completedAt: null, relayedAt: null, relayCount: 0, report: null, relayPayload: '',
        };
        applyFields(task, input);
        draft.tasks.push(task);
        return task;
      });
    },

    dispatchTask(id) {
      return changeTask(id, [QUEUED], task => {
        task.status = RUNNING;
        task.dispatchedAt = timestamp();
      });
    },

    completeTask(id, { report, source = 'manual', notes } = {}) {
      return changeTask(id, [RUNNING], (task, draft) => {
        if (report) {
          if (typeof report.fileName !== 'string' || !report.fileName ||
              (report.projectId != null && reportDir(report) !== inbox(task.projectId))) {
            throw new StateError('INVALID_REPORT');
          }
          const bound = { ...structuredClone(report), projectId: task.projectId };
          if (draft.tasks.some(t => t.report && sameReport(t.report, bound))) {
            throw new StateError('REPORT_ALREADY_BOUND');
          }
          task.report = bound;
          draft.unmatchedReports = draft.unmatchedReports.filter(r => !sameReport(r, bound));
        }
        task.status = READY_TO_RELAY;
        task.completedAt = timestamp();
        task.source = String(source);
        if (notes !== undefined) applyFields(task, { notes });
        refreshPayload(task);
      });
    },

    relayTask(id) {
      return changeTask(id, [READY_TO_RELAY], task => {
        task.status = RELAYED;
        task.relayedAt = timestamp();
        task.relayCount += 1;
      });
    },

    reopenTask(id, { confirm } = {}) {
      return changeTask(id, [RELAYED], task => {
        if (confirm !== true) throw new StateError('CONFIRM_REQUIRED');
        task.status = READY_TO_RELAY;
        task.relayedAt = null;
      });
    },

    updateTask(id, patch) {
      return changeTask(id, [QUEUED, RUNNING, READY_TO_RELAY], task => {
        applyFields(task, patch);
        if (task.status === READY_TO_RELAY) refreshPayload(task);
      });
    },

    deleteTask(id) {
      return changeTask(id, Object.values(TASK_STATUSES), (task, draft) => {
        draft.tasks.splice(draft.tasks.indexOf(task), 1);
      });
    },

    recordSeenFile(key, info) {
      return mutate(draft => {
        const previous = seenKeys.get(fileNameKey(key));
        if (previous && previous !== key) delete draft.seenFiles[previous];
        Object.defineProperty(draft.seenFiles, key, {
          value: structuredClone(info), enumerable: true, configurable: true, writable: true,
        });
        return draft.seenFiles[key];
      }, () => indexSeen(key, state.seenFiles[key]));
    },
    findSeenFile(group, fileName, { size, mtimeMs }) {
      const records = seenByInbox.get(group.dirKey + '\0' + fileNameKey(fileName));
      if (!records) return null;
      const matches = info => info?.isComplete && info.size === size && info.mtimeMs === mtimeMs;
      if (matches(records.get(group.primaryId))) return { projectId: group.primaryId };
      for (const [projectId, info] of records) {
        if (matches(info)) return { projectId, info: structuredClone(info) };
      }
      return null;
    },
    getSeenFile(key) {
      const actual = seenKeys.get(fileNameKey(key));
      return actual === undefined ? null : structuredClone(state.seenFiles[actual]);
    },

    addUnmatchedReport(report) {
      return mutate(draft => {
        const old = draft.unmatchedReports.find(r => sameReport(r, report));
        const item = trayReport({ ...structuredClone(report), id: old?.id ?? randomUUID(), receivedAt: timestamp() });
        draft.unmatchedReports = draft.unmatchedReports.filter(r => !sameReport(r, item));
        draft.unmatchedReports.unshift(item);
        draft.unmatchedReports.length = Math.min(draft.unmatchedReports.length, 50);
        return item;
      });
    },
    dismissUnmatchedReport(reportId) {
      return mutate(draft => {
        const index = draft.unmatchedReports.findIndex(r => r.id === reportId);
        return index >= 0 && draft.unmatchedReports.splice(index, 1)[0];
      });
    },
  };
}
