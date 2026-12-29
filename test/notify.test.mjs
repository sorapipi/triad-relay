import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNotifier, sanitizeNotificationText } from '../src/notify.mjs';
import { createRelayServer } from '../src/server.mjs';
import { scan } from '../scripts/privacy-scan.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const payload = '$(calc.exe) `whoami` "; & | -u critical <script>]]>\r\n';
const project = { id: 'alpha', name: payload };
const task = {
  projectId: 'alpha', title: payload, relayTarget: payload, report: { health: { raw: payload } },
};
const title = '[' + payload.trim() + ' ] 报告已就绪 · 请贴回';
const body = '↩️ 请贴回：' + payload.trim() + ' | ' + payload.trim() + ' | Health: ' + payload.trim();

function capture(platform, options) {
  const calls = [];
  const notifier = createNotifier(options, {
    platform,
    execFileImpl(file, args, settings, done) {
      calls.push({ file, args, settings });
      done(null, '', '');
    },
  });
  return { notifier, calls };
}

test('notification limits remove control characters and never split a surrogate pair', async () => {
  assert.equal(sanitizeNotificationText('  a\0\t b\r\n c\x7f  ', 30), 'a b c');
  assert.equal(sanitizeNotificationText('ab🚀cd', 3), 'ab');
  assert.equal(sanitizeNotificationText('ab🚀cd', 4), 'ab🚀');
  assert.equal(sanitizeNotificationText('abc', 0), '');
  const { notifier, calls } = capture('win32');
  await notifier.notifyTaskReady({ title: 'x'.repeat(500) }, { name: 'y'.repeat(500) });
  const { env } = calls[0].settings;
  assert.equal(env.TRIAD_NOTIFY_TITLE.length, 100);
  assert.equal(env.TRIAD_NOTIFY_BODY.length, 240);
});

test('Windows sends untrusted fields only in the environment and keeps the entire command static', async () => {
  const { notifier, calls } = capture('win32', { sound: false });
  assert.equal((await notifier.notifyTaskReady(task, project)).ok, true);
  await notifier.sendTest();
  const { file, args, settings } = calls[0];
  assert.equal(file, 'powershell.exe');
  assert.deepEqual(args.slice(0, -1), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command']);
  assert.deepEqual(args, calls[1].args);
  assert.equal(settings.shell, false);
  assert.equal(settings.windowsHide, true);
  assert.equal(settings.timeout, 6000);
  assert.equal(settings.env.TRIAD_NOTIFY_TITLE, title);
  assert.equal(settings.env.TRIAD_NOTIFY_BODY, body);
  assert.equal(settings.env.TRIAD_NOTIFY_SOUND, '0');
  const script = args.at(-1);
  assert.doesNotMatch(script, /calc\.exe|whoami|-u critical|<script>|Invoke-Expression/i);
  for (const key of ['TITLE', 'BODY']) {
    assert.ok(script.includes('[System.Security.SecurityElement]::Escape($env:TRIAD_NOTIFY_' + key + ')'));
  }
  assert.match(script, /<audio silent="true"\/>/);
  assert.match(script, /ToastNotificationManager/);
  assert.match(script, /System\.Windows\.Forms\.NotifyIcon/);
  assert.match(script, /SystemSounds\]::Exclamation\.Play\(\)/);
  const normal = capture('win32');
  await normal.notifier.sendTest();
  assert.equal(normal.calls[0].settings.env.TRIAD_NOTIFY_SOUND, '1');
  assert.deepEqual(normal.calls[0].args, args);
});

test('macOS uses static AppleScript and places both strings after the option terminator', async () => {
  for (const sound of [true, false]) {
    const { notifier, calls } = capture('darwin', { sound });
    await notifier.notifyTaskReady(task, project);
    await notifier.sendTest();
    const { file, args, settings } = calls[0];
    assert.equal(file, 'osascript');
    assert.equal(settings.shell, false);
    assert.equal(settings.timeout, 5000);
    assert.equal(args[0], '-e');
    assert.match(args[1], /^on run argv/);
    assert.doesNotMatch(args[1], /calc\.exe|whoami|-u critical/);
    assert.equal(args[1], calls[1].args[1]);
    assert.equal(args[1].includes('sound name "Glass"'), sound);
    assert.deepEqual(args.slice(2), ['--', title, body]);
  }
});

test('Linux separates flags from text and uses verdict or READY when health is absent', async () => {
  const { notifier, calls } = capture('linux', { sound: false });
  await notifier.notifyTaskReady(task, project);
  const { file, args, settings } = calls[0];
  assert.equal(file, 'notify-send');
  assert.equal(settings.shell, false);
  assert.equal(settings.timeout, 5000);
  assert.deepEqual(args, ['--', title, body]);
  await notifier.notifyTaskReady({ projectId: 'alpha', title: 'Review', report: { verdict: 'BLOCKED' } });
  assert.deepEqual(calls[1].args, ['--', '[alpha] 报告已就绪 · 请贴回', '↩️ 请贴回：目标对话 | Review | Health: BLOCKED']);
  await notifier.notifyTaskReady({ projectId: 'alpha', title: 'Review' });
  assert.match(calls[2].args[2], /Health: READY$/);
});

test('disabled automatic notifications still permit an explicit test', async () => {
  const { notifier, calls } = capture('linux', { enabled: false });
  assert.deepEqual(await notifier.notifyTaskReady(task, project), { ok: true, channel: 'disabled' });
  assert.equal(calls.length, 0);
  assert.equal((await notifier.sendTest()).ok, true);
  assert.deepEqual(calls[0].args, ['--', 'triad-relay 测试通知', '本地桌面通知与提示音工作正常。']);
});

test('unsupported platforms, missing commands, throws and timeouts degrade safely', async () => {
  const { notifier, calls } = capture('unknown');
  assert.deepEqual(await notifier.sendTest(), { ok: false, channel: 'fallback', error: 'UNSUPPORTED_PLATFORM' });
  assert.equal(calls.length, 0);
  for (const [expected, execFileImpl] of [
    ['ENOENT', (file, args, settings, done) => done(Object.assign(new Error('missing'), { code: 'ENOENT' }))],
    ['failed', () => { throw new Error('failed'); }],
    ['ETIMEDOUT', async () => { throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }); }],
  ]) {
    const service = createNotifier({}, { platform: 'linux', execFileImpl });
    assert.deepEqual(await service.notifyTaskReady(task, project), { ok: false, channel: 'fallback', error: expected });
  }
});

test('manual completion suppresses only the desktop notification', async () => {
  const { notifier, calls } = capture('linux');
  const server = createRelayServer({
    config: { server: { host: '127.0.0.1' }, projects: [project], notifications: { enabled: true } },
    notifier,
  });
  server.broadcast('task:ready', { task: { ...task, source: 'manual' } });
  await Promise.resolve();
  assert.equal(calls.length, 0);
  server.broadcast('task:ready', { task: { ...task, source: 'watcher' } });
  await Promise.resolve();
  assert.equal(calls.length, 1);
});

async function temp(t) {
  const dir = await fs.mkdtemp(path.join(root, 'test', 'fixtures', 'privacy-'));
  t.after(() => fs.rm(dir, { force: true, recursive: true }));
  return dir;
}

function runScan(dir) {
  return spawnSync(process.execPath, ['scripts/privacy-scan.mjs', '--root', dir], {
    cwd: root, encoding: 'utf8', windowsHide: true, timeout: 15000,
  });
}

test('scanner reports each synthetic leak with line number and rule, without disclosing the value', async t => {
  const dir = await temp(t);
  const leaks = [
    ['USER_PATH', ['Z:', 'Users', 'synthetic-person', 'sample'].join('\\')],
    ['USER_PATH', ['', 'home', 'synthetic-person'].join('/')],
    ['USER_PATH', ['', 'Users', 'synthetic-person'].join('/')],
    ['EMAIL', ['synthetic-person', 'invalid.test'].join('@')],
    ['EMAIL', ['noreply', 'github.com.invalid'].join('@')],
    ['EMAIL', ['sample', 'example.com.invalid'].join('@')],
    ...['ghp', 'gho', 'github_pat'].map(prefix => ['GITHUB_TOKEN', prefix + '_' + 'z'.repeat(32)]),
    ['API_KEY', 'sk-' + 'x'.repeat(20)],
    ['GOOGLE_KEY', 'AIza' + 'z'.repeat(35)],
    ['AWS_ACCESS_KEY', 'AKIA' + 'Z'.repeat(16)],
    ...['', 'RSA ', 'EC ', 'OPENSSH '].map(type => ['PRIVATE_KEY', '-----BEGIN ' + type + 'PRIVATE KEY-----']),
  ];
  await fs.writeFile(path.join(dir, 'sample.txt'), leaks.map(([, value]) => value).join('\r\n'));
  const result = runScan(dir);
  assert.equal(result.status, 1);
  const output = result.stdout + result.stderr;
  for (const [index, [rule, value]] of leaks.entries()) {
    assert.ok(output.includes(`sample.txt:${index + 1}: ${rule}`));
    assert.ok(!output.includes(value));
  }
  assert.ok(!output.includes('synthetic-person'));
});

test('scanner permits placeholders, ignored runtime data, binary and large files', async t => {
  const dir = await temp(t);
  const allowed = ['demo@example.com', 'demo@example.org.', 'noreply@github.com'];
  for (const user of ['you', 'your-name', 'example', 'runner']) {
    allowed.push(['Z:', 'Users', user, 'test'].join('/'), ['', 'home', user].join('/'));
  }
  await fs.writeFile(path.join(dir, 'example.txt'), allowed.join('\n'));
  const sample = 'sk-' + 'x'.repeat(24);
  for (const subdir of ['logs', 'node_modules']) {
    await fs.mkdir(path.join(dir, subdir));
    await fs.writeFile(path.join(dir, subdir, 'ignored.txt'), sample);
  }
  for (const name of ['config.json', 'state.json', 'state.json.tmp', 'bad.corrupt.1', 'config.demo.local.json', 'icon.png']) {
    await fs.writeFile(path.join(dir, name), sample);
  }
  await fs.writeFile(path.join(dir, 'binary.dat'), '\0' + sample);
  await fs.writeFile(path.join(dir, 'large.txt'), sample + ' '.repeat(2 * 1024 * 1024));
  const result = runScan(dir);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /1 text file.*0 findings/);
});

test('index check flags tracked runtime data even if files are absent from the working tree', async t => {
  const dir = await temp(t);
  const tracked = ['config.json', 'cfg/config.dev.local.json', 'state.json', 'state.json.1.tmp',
    'local.corrupt.123', 'sub/logs/worker.txt'];
  const { findings } = await scan(dir, [...tracked, 'config.example.json', 'node_modules/state.json']);
  assert.deepEqual(findings, tracked.map(file => file + ':1: CRITICAL TRACKED_RUNTIME_FILE'));
});

test('repository privacy scan passes', () => {
  const result = runScan('.');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Privacy scan PASSED: \d+ text file\(s\) scanned, 0 findings/);
});
