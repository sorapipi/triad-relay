import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { ConfigError, DEFAULT_CONFIG, loadConfig, normalizeDirKey, validateConfig } from '../src/config.mjs';
import {
  globToRegExp, matchFilenamePattern, parseReportFilename, inspectReportCompleteness,
  normalizeAgentKey, parseReport, parseRoutingCard, buildRelayPayload,
} from '../src/parser.mjs';

const fixture = name => readFile(new URL('./fixtures/' + name, import.meta.url), 'utf8');
const normal = '2026-04-12_01_runner_check.md';
const blind = '2026-04-12_102_reviewer_blind.md';
const ok = '20260412-120000_demo_runner_pass.md';
const rotate = '20260412-130000_demo_runner_long.md';
const partial = '2026-04-12_03_runner_partial.md';
const project = {
  id: 'demo-solver', name: 'Demo Solver', color: '#aB09ff',
  defaultRelayMode: 'ack_only', reportsDir: './inbox',
};
const config = { projects: [project] };

test('configuration uses config-relative paths without requiring inboxes', async () => {
  const file = fileURLToPath(new URL('../config.example.json', import.meta.url));
  const example = await loadConfig(file);
  assert.equal(example.projects[0].reportsDir, path.resolve(path.dirname(file), 'examples/demo-reports-box'));
  assert.equal(example.stateFile, path.join(path.dirname(file), 'state.json'));
  assert.deepEqual(example.watcher, DEFAULT_CONFIG.watcher);
  for (const port of [0, 1024, 65535]) {
    const value = validateConfig({ ...config, server: { port } });
    assert.deepEqual(value.server, { host: '127.0.0.1', port });
    assert.deepEqual(value.watcher, DEFAULT_CONFIG.watcher);
  }
  assert.equal(project.reportsDir, './inbox');
  await assert.rejects(loadConfig(fileURLToPath(new URL('./fixtures/routing-card.txt', import.meta.url))), ConfigError);
});

test('configuration rejects invalid host, port, paths, projects and watcher settings', () => {
  const invalid = patch => assert.throws(() => validateConfig({ ...config, ...patch }), ConfigError);
  for (const host of ['0.0.0.0', '::', 'localhost', '127.0.0.2', null]) invalid({ server: { host } });
  for (const port of [-1, 1, 1023, 65536, 9000.1, '4173']) invalid({ server: { port } });
  for (const projects of [[], {}, [project, project], [null]]) invalid({ projects });
  for (const patch of [{ id: 'X' }, { id: '-bad' }, { id: 'x'.repeat(49) }, { color: '#fff' },
    { color: '#01234g' }, { defaultRelayMode: 'paste' }, { reportsDir: ' ' }]) {
    invalid({ projects: [{ ...project, ...patch }] });
  }
  for (const stateFile of ['', './inbox/state.json']) invalid({ stateFile });
  for (const [key, value] of Object.entries(DEFAULT_CONFIG.watcher)) {
    if (typeof value === 'number') {
      for (const bad of [0, -1, 1.5, '1']) invalid({ watcher: { [key]: bad } });
    }
  }
  invalid({ watcher: { ignoredPatterns: [null] } });
  invalid({ watcher: { scanExistingOnStart: 1 } });
});

test('directory keys resolve aliases and follow platform case conventions', () => {
  assert.equal(normalizeDirKey('alpha/../box'), normalizeDirKey('./box/'));
  assert.equal(normalizeDirKey('Box') === normalizeDirKey('box'), process.platform === 'win32');
});

test('optional threads accept only safe display labels and reject malformed metadata', () => {
  const read = threads => validateConfig({ projects: [{ ...project, threads }] }).projects[0].threads;
  assert.equal(validateConfig(config).projects[0].threads, undefined);
  const valid = { codex: 'example-dev', claude: 'review', antigravity: 'plan', orchestratorHub: 'A / B' };
  assert.deepEqual(read({ ...valid, reportsDir: 'hidden', workspace: 'hidden', constructor: 'hidden' }), valid);
  const compact = { codex: 'CI/CD', claude: '9.7/9.8', antigravity: 'review/plan', orchestratorHub: '../folder' };
  assert.deepEqual(read(compact), compact);
  for (const value of ['box\\file', '/box', '~/private', 'Z:/box', 'd:/demo', 'line\nbreak', 'a\tb', 'a\x7fb']) {
    assert.deepEqual(read({ codex: value }), {});
  }
  for (const bad of [null, [], 1, 'demo', { codex: {} }, { claude: 4 }, { 'a\0b': 'x' }, { codex: 'x\0y' }]) {
    assert.throws(() => read(bad), ConfigError);
  }
});

test('notification flags default independently and accept only boolean overrides', () => {
  for (const key of ['enabled', 'sound', 'browserAudio']) {
    const withFlag = value => validateConfig({ ...config, notifications: { [key]: value } });
    assert.deepEqual(withFlag(false).notifications, { ...DEFAULT_CONFIG.notifications, [key]: false });
    for (const value of [null, 0, 1, 'true', 'false', {}]) {
      assert.throws(() => withFlag(value), ConfigError);
    }
  }
});

test('literal regex punctuation, case folding, wildcard scores and adversarial stars', () => {
  const name = 'a[2]+(x){4}^$|.md';
  assert.deepEqual(matchFilenamePattern(name, name.toUpperCase()), { matched: true, exact: true, score: 100 });
  assert.deepEqual(matchFilenamePattern(name, 'a[?]+(x)***.MD'), { matched: true, exact: false, score: 80 });
  for (const pattern of ['', 'a*.txt', '.*', 'a[??]*']) {
    assert.deepEqual(matchFilenamePattern(name, pattern), { matched: false, exact: false, score: 0 });
  }
  assert.ok(globToRegExp('*a*b*cd').test('ababcd'));
  assert.ok(!globToRegExp('*a'.repeat(30) + 'b').test('a'.repeat(250)));
});

test('two report filename schemas require full matches', () => {
  assert.deepEqual(parseReportFilename(normal), {
    format: 'triad_v1', date: '2026-04-12', seq: '01', agent: 'runner', slug: 'check',
  });
  assert.equal(parseReportFilename(blind).seq, '102');
  assert.deepEqual(parseReportFilename(ok), {
    format: 'legacy_ts', date: '20260412', time: '120000', tag: 'demo', agent: 'runner', type: 'pass',
  });
  assert.deepEqual(parseReportFilename('20260412-120000_00.5-p1_runner_pass.md'), {
    format: 'legacy_ts', date: '20260412', time: '120000', tag: '00.5-p1', agent: 'runner', type: 'pass',
  });
  assert.equal(parseReportFilename('2026-04-12_1_runner_check.md').format, 'unknown');
});

test('BOM, first-line session, measured summary and health section boundaries', async () => {
  const text = await fixture(normal);
  const report = parseReport(normal, '\uFEFF' + text, { projectId: project.id });
  assert.equal(report.session, 'demo-run');
  assert.equal(report.projectId, project.id);
  assert.equal(report.summary, 'Passed 12 synthetic cases.');
  assert.deepEqual(report.health, { status: 'GREEN', raw: 'GREEN', recommendation: 'CONTINUE', needsRotation: false });
  assert.equal(parseReport(normal, '\n' + text).session, null);
  for (const change of ['YELLOW', 'RED', 'ROTATE']) {
    const changed = text.replace(change === 'ROTATE' ? 'CONTINUE' : 'GREEN', change);
    assert.equal(parseReport(normal, changed).health.needsRotation, true);
  }
  assert.equal(parseReport(partial, await fixture(partial)).isComplete, false);
  assert.equal(parseReport(normal, '## Session Health\n## Next\nRED').isComplete, false);
  assert.equal(parseReport(normal, 'Session Health: OK').isComplete, false);
  assert.equal(inspectReportCompleteness(normal, text, 'still writing').isComplete, false);
  assert.equal(parseReport('extra.md', text).isComplete, true);
  assert.equal(parseReport('extra.txt', text).isComplete, false);
  assert.equal(parseReport(normal, '# ' + '测'.repeat(500)).summary.length, 280);
});

test('strict blind review needs both declaration and an explicit verdict', async () => {
  const report = parseReport(blind, await fixture(blind));
  assert.equal(report.isComplete, true);
  assert.equal(report.isBlindReview, true);
  assert.equal(report.verdict, 'ACCEPTED_WITH_FOLLOW_UP');
  const head = '## Blind Isolation Declaration\n';
  for (const verdict of ['APPROVED', 'CHANGES_REQUESTED', 'BLOCKED', 'ACCEPTED_WITH_FOLLOW_UP']) {
    assert.ok(inspectReportCompleteness(blind, head, '**Verdict:** ' + verdict).isComplete);
  }
  for (const tail of ['Verdict: PENDING', 'Example: APPROVED', 'VerdictAPPROVED', '## Session Health\nGREEN']) {
    assert.equal(inspectReportCompleteness(blind, head, tail).isComplete, false);
  }
  assert.equal(parseReport(blind, 'Verdict: APPROVED').isComplete, false);
  assert.ok(inspectReportCompleteness(blind, '\uFEFF' + head, '## Verdict — APPROVED').isComplete);
});

test('legacy status normalization and unknown Markdown fallback', async () => {
  const pass = parseReport(ok, await fixture(ok));
  assert.deepEqual(pass.health, { status: 'GREEN', raw: 'OK', needsRotation: false });
  assert.match(pass.summary, /合成示例通过/);
  const long = parseReport(rotate, await fixture(rotate));
  assert.deepEqual(long.health, {
    status: 'YELLOW', raw: 'SUGGEST_ROTATE(context limit)', reason: 'context limit', needsRotation: true,
  });
  assert.match(long.summary, /评级/);
  assert.ok(parseReport('other.md', 'Session Health: suggest_rotate\r\n').isComplete);
  const fullwidth = parseReport(ok, 'Session Health: SUGGEST_ROTATE（中文原因）\r\n');
  assert.equal(fullwidth.isComplete, true);
  assert.deepEqual(fullwidth.health, {
    status: 'YELLOW', raw: 'SUGGEST_ROTATE（中文原因）', reason: '中文原因', needsRotation: true,
  });
  assert.equal(parseReport(ok, 'Session Health: SUGGEST_ROTATE(incomplete').isComplete, false);
  assert.equal(parseReport(ok, 'Session Health: SUGGEST_ROTATE（未闭合').isComplete, false);
  assert.equal(parseReport(ok, '## Session Health\nGREEN').isComplete, false);
});

test('routing card preserves Markdown and distinguishes field decoration from wildcards', async () => {
  const lf = (await fixture('routing-card.txt')).replace(/\r\n/g, '\n');
  for (const text of [lf, lf.replace(/\r?\n/g, '\r\n')]) {
    assert.deepEqual(parseRoutingCard(text, [project]), {
      targetAgent: 'Runner', targetThread: 'demo-run', projectId: project.id, projectHint: 'Demo Solver',
      expectedPattern: '*_runner_*.md',
      relayTarget: 'Planner', relayMode: 'summary_path', title: '验证合成数据', instructionText: text.split(/---\r?\n/)[1],
    });
  }
  const body = '  indented\r\n\r\n**line**\r\nTitle: do not parse\r\n';
  for (const separator of ['Prompt:\r\n', '指令正文：\r\n', '\r\n', '---\r\n']) {
    const card = parseRoutingCard('To: Runner / abc\r\nProject: DEMO-SOLVER\r\n' + separator + body, [project]);
    assert.equal(card.instructionText, body);
    assert.equal(card.targetThread, 'abc');
    assert.equal(card.relayMode, 'ack_only');
  }
  for (const none of ['无', 'none', 'N/A']) {
    const card = parseRoutingCard('目标：Runner（abc）\n报告匹配：' + none + '\n指令：执行\n后续');
    assert.equal(card.expectedPattern, '');
    assert.equal(card.relayMode, 'full_paste');
    assert.equal(card.instructionText, '执行\n后续');
    assert.equal(card.targetThread, 'abc');
  }
});

test('guard agent keys require a word boundary and preserve unknown project hints', () => {
  for (const [name, key] of [
    ['Codex', 'codex'], [' codex CLI ', 'codex'], ['Claude', 'claude'], ['Claude Code', 'claude'],
    ['CLAUDECODE', 'claude'], ['Antigravity', 'antigravity'], ['AGY', 'antigravity'],
    ['codexx', null], ['Claudeish', null], ['AGY2', null], ['Runner', null], [undefined, null],
  ]) assert.equal(normalizeAgentKey(name), key);
  for (const newline of ['\n', '\r\n']) {
    const card = parseRoutingCard(['To: Claude Code', '项目：New Team', '', 'Body'].join(newline), [project]);
    assert.equal(card.projectHint, 'New Team');
    assert.equal(card.projectId, '');
    assert.equal(parseRoutingCard('Project: DEMO-SOLVER', [project]).projectHint, 'DEMO-SOLVER');
    assert.equal(parseRoutingCard('To: Codex').projectHint, '');
  }
});

test('routing aliases and defaults', () => {
  for (const [mode, values] of Object.entries({
    ack_only: ['Ack Only', '极简报喜'], summary_path: ['Summary + Path', '自动摘录'],
    full_paste: ['Full Paste', '人工贴原文'],
  })) {
    for (const value of [...values, mode]) {
      const card = parseRoutingCard('Target: Runner\nExpected Report: *.md\nReturn To: Planner\nRelay Mode: ' + value);
      assert.equal(card.relayMode, mode);
      assert.equal(card.title, '*.md');
      assert.equal(card.relayTarget, 'Planner');
    }
  }
  assert.equal(parseRoutingCard('任务：示例\n预期报告：demo.md\n指令：操作').title, '示例');
  assert.equal(parseRoutingCard('**Pattern**:**example.md**').expectedPattern, 'example.md');
  assert.equal(parseRoutingCard('Title: Example\nRelay To: A\nPattern: *.md\nInstruction: B').instructionText, 'B');
});

test('relay payloads have one line, four lines or manual window instructions', async () => {
  const task = { title: 'Check', targetAgent: 'Runner', targetThread: 'alpha', relayTarget: 'Planner' };
  const report = parseReport(blind, await fixture(blind), { filePath: 'box/check.md' });
  assert.equal(buildRelayPayload(task, report, project),
    '[Demo Solver] 任务「Check」已完成 | 报告: box/check.md | Session Health: ACCEPTED_WITH_FOLLOW_UP');
  assert.match(buildRelayPayload(task, { filePath: 'demo  box/demo.md' }, project), /demo  box/);
  task.relayMode = 'summary_path';
  task.title += '\nTest';
  const summary = buildRelayPayload(task, parseReport(rotate, await fixture(rotate)), project).split('\n');
  assert.equal(summary.length, 4);
  assert.match(summary[1], /demo-long.*SUGGEST_ROTATE.*⚠️ 建议轮换新线程/);
  assert.match(summary[2], /核心结论: 评级/);
  assert.equal(summary[3], '报告路径: ' + rotate);
  task.relayMode = 'full_paste';
  assert.match(buildRelayPayload(task, null, project), /Runner\/alpha.*Planner/);
});
