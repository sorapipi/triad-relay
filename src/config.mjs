import { readFile } from 'node:fs/promises';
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
  if (!valid) throw new ConfigError(`Invalid configuration field: ${field}`);
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = value => typeof value === 'string' && value.trim() && !value.includes('\0');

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
    check(typeof id === 'string' && /^[a-z0-9][a-z0-9_-]{0,47}$/.test(id) && !ids.has(id), key + '.id');
    ids.add(id);
    check(typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color), key + '.color');
    check(VALID_RELAY_MODES.includes(defaultRelayMode), key + '.defaultRelayMode');
    check(nonempty(reportsDir), key + '.reportsDir');
    const dir = path.resolve(baseDir, reportsDir);
    // State writes (including temporary files and backups) must stay outside the inbox.
    const relative = path.relative(dir, config.stateFile);
    check(path.isAbsolute(relative) || relative.startsWith('..' + path.sep) || relative === '..',
      'stateFile inside reportsDir');
    return { ...project, name: project.name ?? id, reportsDir: dir };
  });
  return config;
}

export async function loadConfig(configPath) {
  try {
    const text = await readFile(configPath, 'utf8');
    return validateConfig(JSON.parse(text.replace(/^\uFEFF/, '')), path.dirname(path.resolve(configPath)));
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError(`Cannot load configuration: ${error.message}`, { cause: error });
  }
}
