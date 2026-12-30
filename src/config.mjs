import { open, readFile, rename, rm, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';

export const VALID_RELAY_MODES = Object.freeze(['ack_only', 'summary_path', 'full_paste']);
export const DEFAULT_CONFIG = Object.freeze({
  schemaVersion: 1,
  server: Object.freeze({ host: '127.0.0.1', port: 4173 }),
  stateFile: './state.json',
  watcher: Object.freeze({
    debounceMs: 450,
    quiescenceMs: 300,
    partialPollIntervalMs: 1500,
    partialMaxWaitMs: 60000,
    tailBytes: 4096,
    scanExistingOnStart: true,
    ignoredPatterns: Object.freeze(['README.md', 'README.txt', '.DS_Store', '*.tmp', '*.part']),
  }),
  notifications: Object.freeze({ enabled: true, sound: true, browserAudio: true }),
  projects: Object.freeze([]),
});

export class ConfigError extends Error {
  name = 'ConfigError';
}

function check(valid, field) {
  if (!valid) {
    const error = new ConfigError(`Invalid configuration field: ${field}`);
    error.field = field;
    throw error;
  }
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = value => typeof value === 'string' && value.trim() && !value.includes('\0');

export const fileNameKey = name => process.platform === 'win32' ? name.toLowerCase() : name;
export const normalizeDirKey = dir => fileNameKey(path.resolve(dir));
export const validProjectId = id => typeof id === 'string' && /^[a-z0-9][a-z0-9_-]{0,47}$/.test(id);
export const validProjectColor = color => typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color);

export function containsFile(dir, file) {
  const relative = path.relative(dir, file);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

// All consumers use configuration order to pick the public ID of a shared inbox.
export function groupInboxes(projects) {
  const groups = new Map();
  const byProject = new Map();
  for (const project of projects) {
    const { id, reportsDir } = project;
    const dirKey = reportsDir ? normalizeDirKey(reportsDir) : id;
    if (!groups.has(dirKey)) {
      groups.set(dirKey, { dirKey, reportsDir, primaryId: id, projects: [], groupProjectIds: [] });
    }
    const group = groups.get(dirKey);
    group.projects.push(project);
    group.groupProjectIds.push(id);
    byProject.set(id, group);
  }
  return { groups: [...groups.values()], byProject };
}

export const THREAD_KEYS = Object.freeze(['orchestratorHub', 'antigravity', 'codex', 'claude']);

export function publicThreads(threads) {
  if (!isObject(threads)) return undefined;
  const result = {};
  for (const key of THREAD_KEYS) {
    const value = threads[key];
    // Slashes in titles such as CI/CD are ordinary text.
    if (Object.hasOwn(threads, key) && typeof value === 'string' &&
        !/[\\\x00-\x1f\x7f-\x9f]/.test(value) && !/^(?:\/|~\/|[a-z]:\/)/i.test(value)) {
      result[key] = value;
    }
  }
  return result;
}

export function validateConfig(rawConfig, baseDir = process.cwd()) {
  check(isObject(rawConfig), 'root');
  const config = { ...DEFAULT_CONFIG, ...rawConfig };
  check(config.schemaVersion === 1, 'schemaVersion');
  for (const field of ['server', 'watcher', 'notifications']) {
    check(isObject(config[field]), field);
    config[field] = { ...DEFAULT_CONFIG[field], ...config[field] };
  }
  const { server, watcher, projects } = config;
  for (const key of Object.keys(DEFAULT_CONFIG.notifications)) {
    check(typeof config.notifications[key] === 'boolean', 'notifications.' + key);
  }
  check(server.host === '127.0.0.1', 'server.host');
  check(Number.isInteger(server.port) &&
    (server.port === 0 || (server.port >= 1024 && server.port <= 65535)), 'server.port');

  for (const [key, value] of Object.entries(DEFAULT_CONFIG.watcher)) {
    if (typeof value === 'number') {
      check(Number.isSafeInteger(watcher[key]) && watcher[key] > 0, `watcher.${key}`);
    }
  }
  check(typeof watcher.scanExistingOnStart === 'boolean', 'watcher.scanExistingOnStart');
  check(Array.isArray(watcher.ignoredPatterns) && watcher.ignoredPatterns.every(nonempty),
    'watcher.ignoredPatterns');
  watcher.ignoredPatterns = [...watcher.ignoredPatterns];
  check(nonempty(config.stateFile), 'stateFile');
  config.stateFile = path.resolve(baseDir, config.stateFile);

  check(Array.isArray(projects) && projects.length > 0, 'projects');
  const ids = new Set();
  config.projects = Array.from(projects, (project, i) => {
    const key = `projects[${i}]`;
    check(isObject(project), key);
    const { id, color, reportsDir, defaultRelayMode } = project;
    if (project.name !== undefined) check(nonempty(project.name), key + '.name');
    check(validProjectId(id) && !ids.has(id), key + '.id');
    ids.add(id);
    check(validProjectColor(color), key + '.color');
    check(VALID_RELAY_MODES.includes(defaultRelayMode), key + '.defaultRelayMode');
    check(nonempty(reportsDir), key + '.reportsDir');
    const dir = path.resolve(baseDir, reportsDir);
    // State writes (including temporary files and backups) must stay outside the inbox.
    check(!containsFile(dir, config.stateFile), 'stateFile inside reportsDir');
    const result = { ...project, name: project.name ?? id, reportsDir: dir };
    if (Object.hasOwn(project, 'threads')) {
      const { threads } = project;
      check(isObject(threads) && Object.entries(threads).every(([name, value]) =>
        !name.includes('\0') && typeof value === 'string' && !value.includes('\0')), key + '.threads');
      result.threads = publicThreads(threads);
    }
    return result;
  });
  return config;
}

export async function readConfigSource(configPath) {
  try {
    const text = await readFile(configPath, 'utf8');
    return { text, raw: JSON.parse(text.replace(/^\uFEFF/, '')) };
  } catch (error) {
    throw new ConfigError(`Cannot load configuration: ${error.message}`, { cause: error });
  }
}

export async function loadConfig(configPath) {
  const { raw } = await readConfigSource(configPath);
  return validateConfig(raw, path.dirname(path.resolve(configPath)));
}

// Use the unexpanded JSON so relative paths and private extension fields survive.
export async function saveConfigSource(configPath, { text, raw }) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const output = (text.startsWith('\uFEFF') ? '\uFEFF' : '') +
    JSON.stringify(raw, null, 2).replaceAll('\n', eol) + eol;
  const temp = `${configPath}.${randomUUID()}.tmp`;
  const { mode } = await stat(configPath);
  const handle = await open(temp, 'wx', mode & 0o777);
  try {
    try {
      await handle.writeFile(output, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    for (let attempt = 0; ; attempt++) {
      try {
        // An editor can save independently of the server's reload queue.
        if (await readFile(configPath, 'utf8') !== text) throw new ConfigError('Configuration changed');
        await rename(temp, configPath);
        return output;
      } catch (error) {
        if (!['EBUSY', 'EPERM'].includes(error.code) || attempt >= 5) throw error;
        await delay(10 * 2 ** attempt);
      }
    }
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}
