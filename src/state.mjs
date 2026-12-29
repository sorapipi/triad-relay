import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { buildRelayPayload, RELAY_MODES } from './parser.mjs';

export const TASK_STATUSES = Object.freeze({
  QUEUED: 'QUEUED', RUNNING: 'RUNNING', READY_TO_RELAY: 'READY_TO_RELAY', RELAYED: 'RELAYED',
});
const { QUEUED, RUNNING, READY_TO_RELAY, RELAYED } = TASK_STATUSES;
const editable = ['title', 'expectedPattern', 'relayTarget', 'relayMode', 'notes'];
const timestamp = () => new Date().toISOString();
const emptyState = () => ({ schemaVersion: 1, tasks: [], seenFiles: {}, unmatchedReports: [] });
const sameReport = (left, right) =>
  left.projectId === right.projectId && left.fileName === right.fileName;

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
  const projectById = new Map(projects.map(p => [p.id, p]));
  let state = emptyState();
  let queue = Promise.resolve();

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
      state = next;
      return structuredClone(state);
    });
  }

  // Serialize the entire transaction, including the transition guard.
  function mutate(change) {
    return enqueue(async () => {
      const draft = structuredClone(state);
      const result = change(draft);
      await persist(stateFile, draft);
      state = draft;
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
    save: () => enqueue(() => persist(stateFile, state)),
    getSnapshot: () => structuredClone(state),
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
          if (!report.fileName || (report.projectId && report.projectId !== task.projectId)) {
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
        Object.defineProperty(draft.seenFiles, key, {
          value: structuredClone(info), enumerable: true, configurable: true, writable: true,
        });
        return draft.seenFiles[key];
      });
    },
    getSeenFile(key) {
      return Object.hasOwn(state.seenFiles, key) ? structuredClone(state.seenFiles[key]) : null;
    },

    addUnmatchedReport(report) {
      return mutate(draft => {
        const old = draft.unmatchedReports.find(r => sameReport(r, report));
        const item = { ...structuredClone(report), id: old?.id ?? randomUUID(), receivedAt: timestamp() };
        draft.unmatchedReports = draft.unmatchedReports.filter(r => r !== old);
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
