const $ = selector => document.querySelector(selector);
const form = $('#create');
const field = name => form.elements.namedItem(name);
const states = ['QUEUED', 'RUNNING', 'READY_TO_RELAY', 'RELAYED'];
const labels = ['待派发', '运行中', '未贴回', '已贴回'];
const pending = new Set();
const partials = new Map();
const autoFilled = new Set();
let model;
let filter = '';
let toastTimer;
let audio;
let sound;
let revision = 0;
let unmatchedProjectHint = '';
let registering = false;

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function toast(message, error = false) {
  const box = $('#toast');
  box.textContent = message;
  box.classList.toggle('error', error);
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { box.hidden = true; }, error ? 5500 : 2600);
}

const messages = {
  ALREADY_RELAYED: '此任务已经贴回，请勿重复操作。',
  INVALID_TRANSITION: '任务状态已变化，请核对看板。',
  REPORT_ALREADY_BOUND: '报告已绑定其他任务。',
  TASK_NOT_FOUND: '任务不存在或已删除。',
  REPORT_NOT_FOUND: '报告已处理或已移除。',
  PAYLOAD_TOO_LARGE: '内容超过 256 KiB，请缩短后再试。',
  INVALID_THREAD: '会话名最多 160 个字符，请勿使用路径、反斜杠或控制字符。',
  NO_CONFIG_FILE: '服务未绑定配置文件，无法保存项目设置。',
  PROJECT_NOT_FOUND: '配置中找不到该项目，请核对项目列表。',
  PROJECT_EXISTS: '该项目 ID 已存在，请换一个 ID。',
  INVALID_PROJECT_ID: '项目 ID 必须以小写字母或数字开头，最多 48 位。',
  INVALID_PROJECT_NAME: '请填写有效的显示名称，最多 80 个字符。',
  INVALID_COLOR: '请选择有效的主题颜色。',
  INVALID_REPORTS_DIR: '请检查目录及创建权限，报告盒不能是根目录或包含状态文件。',
  REPORTS_DIR_IS_FILE: '所选路径是文件，请改为目录。',
  REFERENCE_PROJECT_NOT_FOUND: '参考项目不存在，请重新选择。',
};

async function api(path, method = 'GET', data) {
  const response = await fetch('/api/' + path, {
    method, headers: data ? { 'Content-Type': 'application/json' } : {},
    body: data ? JSON.stringify(data) : undefined,
  });
  const result = await response.json();
  if (!response.ok) throw new Error(messages[result.error.code] || result.error.message);
  return result;
}

async function copy(text) {
  if (!text) throw new Error('没有可复制的内容。');
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const buffer = el('textarea', text, 'copy-buffer');
    buffer.readOnly = true;
    document.body.append(buffer);
    try {
      buffer.select();
      if (!document.execCommand('copy')) throw new Error();
    } catch {
      throw new Error('复制失败，请允许访问剪贴板后重试。');
    } finally {
      buffer.remove();
    }
  }
  toast('已复制到剪贴板');
}

function setSound(value) {
  sound = value;
  $('#sound').setAttribute('aria-checked', String(value));
  $('#sound').disabled = false;
}

function unlockAudio() {
  if (!sound || !window.AudioContext) return;
  audio ??= new AudioContext();
  if (audio.state === 'suspended') audio.resume().catch(() => setSound(false));
}

function chime() {
  if (!sound || audio?.state !== 'running') return;
  for (const [frequency, offset] of [[660, 0], [880, .13]]) {
    const start = audio.currentTime + offset;
    const tone = audio.createOscillator();
    const volume = audio.createGain();
    tone.frequency.value = frequency;
    volume.gain.setValueAtTime(0, start);
    volume.gain.linearRampToValueAtTime(.065, start + .02);
    volume.gain.exponentialRampToValueAtTime(.0001, start + .52);
    tone.connect(volume).connect(audio.destination);
    tone.start(start);
    tone.stop(start + .54);
  }
}

document.addEventListener('pointerdown', unlockAudio);
document.addEventListener('keydown', unlockAudio);
$('#sound').addEventListener('click', () => {
  setSound(!sound);
  unlockAudio();
  chime();
});
$('#test').addEventListener('click', async () => {
  try {
    const result = await api('notifications/test', 'POST');
    if (!result.ok) throw new Error('通知测试失败');
    chime();
    toast(result.channel === 'noop' ? '本地测试完成，系统通知尚未接入。' : '测试通知已发送');
  } catch (error) {
    toast(error.message, true);
  }
});

function reloadNotice({ projectCount, warnings }) {
  toast([`配置已热更新 · ${projectCount} 个项目`, ...warnings].join('。'));
}

$('#reload').addEventListener('click', async () => {
  const button = $('#reload');
  button.disabled = true;
  try {
    const result = await api('config/reload', 'POST');
    if (events.readyState !== EventSource.OPEN) await refresh();
    reloadNotice(result);
  } catch (error) {
    toast(error.message, true);
  } finally {
    button.disabled = false;
  }
});

function color(node, project) {
  if (/^#[0-9a-f]{6}$/i.test(project?.color)) {
    node.style.setProperty('--project-color', project.color);
  }
}

function option(value, text) {
  const item = el('option', text);
  item.value = value;
  return item;
}

function inboxGroup(id) {
  return model.projects.find(p => p.id === id)?.inboxGroup ?? id;
}

function normalizeAgentKey(name) {
  if (typeof name !== 'string') return null;
  const agent = name.trim();
  if (/^codex\b/i.test(agent)) return 'codex';
  if (/^claude(?:\s*code)?\b/i.test(agent)) return 'claude';
  if (/^(?:antigravity|agy)\b/i.test(agent)) return 'antigravity';
  return null;
}

function fillThreads(automaticOnly = false) {
  const threads = model?.projects.find(p => p.id === field('projectId').value)?.threads;
  const agent = normalizeAgentKey(field('targetAgent').value);
  const defaults = {
    targetThread: agent ? threads?.[agent] : '',
    relayTarget: threads?.antigravity || threads?.orchestratorHub,
  };
  for (const [name, value] of Object.entries(defaults)) {
    const input = field(name);
    if (!autoFilled.has(name) && (automaticOnly || input.value.trim())) continue;
    input.value = value || '';
    autoFilled.add(name);
  }
  renderGuard();
}

const agentNames = { codex: 'Codex', claude: 'Claude Code', antigravity: 'Antigravity' };

function guardFor({ projectId, targetAgent, targetThread }, hint = '') {
  const project = model?.projects.find(p => p.id === projectId);
  const key = normalizeAgentKey(targetAgent);
  const agent = agentNames[key] || targetAgent || '未指定 Agent';
  const thread = targetThread?.trim() || '';
  const name = project?.name || projectId || '未选择项目';
  const registered = key && project?.threads?.[key]?.trim();
  const result = { project, name, key, agent, thread, registered };
  if (hint || !project) {
    const message = hint || projectId ?
      `🚨 项目「${hint || projectId}」尚未在 config.json 登记（也没有独立报告盒），请先添加项目后再派发，避免发错！` :
      '🚨 尚未选择项目，请先选择已登记项目和对应的报告盒，避免发错！';
    return { ...result, state: 'PROJECT_MISSING', message };
  }
  if (project.watcherStatus === 'MISSING_DIR') {
    result.directory = `⚠️ 「${name}」的报告盒目录尚未创建（MISSING_DIR），落盘后无法自动收信，请先建好目录！`;
  }
  if (key && !registered) {
    result.state = 'SESSION_MISSING';
    result.message = `🚨「${name}」尚未登记 ${agent} 专属会话！请先在 ${agent} 新建项目与会话，避免误发到其他项目窗口！`;
  } else if (registered && thread && thread.toLowerCase() !== registered.toLowerCase()) {
    result.state = 'SESSION_MISMATCH';
    result.message = `⚠️ 目标线程「${thread}」与已登记的 ${agent} 会话「${registered}」不一致（若为轮换新串请确认已新建，否则请核对防串台）。`;
  } else if (registered && thread && project.watcherStatus === 'WATCHING') {
    result.state = 'SESSION_OK';
    result.message = `✅ 已核对 ${agent} 专属会话：${registered}`;
  }
  return result;
}

const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
const duplicatePriority = ['RELAYED', 'QUEUED', 'RUNNING', 'READY_TO_RELAY'];
const lastUpdate = task => Date.parse(task.updatedAt || task.createdAt) || 0;

function findDuplicateTask(draft, tasks) {
  const body = norm(draft.instructionText);
  const title = norm(draft.title);
  const pattern = norm(draft.expectedPattern);
  const agent = norm(draft.targetAgent);
  const mode = norm(draft.relayMode);
  const exact = pattern && !/[*?]/.test(pattern);
  if (!draft.projectId || (!title && !exact && body.length < 16)) return null;
  let best = null;
  let priority = -1;
  for (const task of tasks) {
    if (task.projectId !== draft.projectId) continue;
    const rank = duplicatePriority.indexOf(task.status);
    if (rank < 0 || rank < priority) continue;
    if (best && rank === priority && lastUpdate(task) <= lastUpdate(best)) continue;
    const samePattern = norm(task.expectedPattern) === pattern;
    const titleMatch = samePattern && title && norm(task.title) === title &&
      (pattern || (norm(task.targetAgent) === agent && norm(task.relayMode) === mode));
    if ((exact && samePattern) || titleMatch || (body.length >= 16 && norm(task.instructionText) === body)) {
      best = task;
      priority = rank;
    }
  }
  return best;
}

function duplicateMessage(task) {
  const title = task.title || '未命名任务';
  const time = date => when(date || task.updatedAt || task.createdAt);
  switch (task.status) {
    case 'READY_TO_RELAY':
      return `🚨 疑似重复：任务「${title}」已在【已完成 · 未贴回】列等待贴回，请勿重新派发！`;
    case 'RUNNING':
      return `🚨 疑似重复派发：任务「${title}」正在【运行中】（派发于 ${time(task.dispatchedAt)}），请勿重复发给 AI！`;
    case 'QUEUED':
      return `⚠️ 疑似重复建单：任务「${title}」已在【待派发】队列中，无需重复创建。`;
    case 'RELAYED':
      return `⚠️ 历史已闭环：任务「${title}」已于 ${time(task.relayedAt)} 标记【已贴回】（共 ${task.relayCount} 次），如非返工重跑请勿重复派发。`;
  }
}

let flashId;
let flashTimer;
const taskCard = id => $(`[data-task-id="${CSS.escape(id)}"]`);

function locateTask(task) {
  if (filter && filter !== task.projectId) {
    filter = '';
    render();
  }
  if (task.status === 'RELAYED') $('.history').open = true;
  const card = taskCard(task.id);
  if (!card) return;
  if (flashId) taskCard(flashId)?.classList.remove('flash');
  clearTimeout(flashTimer);
  flashId = task.id;
  card.scrollIntoView({ behavior: 'smooth', block: 'center' });
  card.classList.add('flash');
  flashTimer = setTimeout(() => {
    taskCard(task.id)?.classList.remove('flash');
    flashId = undefined;
  }, 1800);
}

let displayedDuplicate;
function renderDuplicateGuard() {
  const match = findDuplicateTask(Object.fromEntries(new FormData(form)), model?.tasks || []);
  if (match === displayedDuplicate) return;
  displayedDuplicate = match;
  const guard = $('#dup-guard');
  guard.hidden = !match;
  guard.setAttribute('data-state', match?.status || '');
  guard.replaceChildren();
  if (!match) return;
  const button = el('button', '定位原卡片');
  button.type = 'button';
  button.addEventListener('click', () => locateTask(match));
  guard.append(el('span', duplicateMessage(match)), button);
}

function confirmAction(task, { dispatchImmediately = true, hint, duplicate } = {}) {
  const warnings = [];
  if (duplicate) {
    let warning = duplicateMessage(duplicate);
    if (duplicate.status === 'QUEUED') warning += '\n建单于 ' + when(duplicate.createdAt || duplicate.updatedAt);
    if (duplicate.status === 'READY_TO_RELAY') {
      warning += '\n完成于 ' + when(duplicate.completedAt || duplicate.updatedAt || duplicate.createdAt);
    }
    warnings.push(warning);
  }
  if (dispatchImmediately) {
    const { state, message, name, agent, thread, directory } = guardFor(task, hint);
    if (duplicate && directory) warnings.push(directory);
    if (['PROJECT_MISSING', 'SESSION_MISSING', 'SESSION_MISMATCH'].includes(state)) {
      warnings.push(`${message}\n\n派发目标：${name} · ${agent} · ${thread || '未指定会话'}\n请先在 ${agent} 新建对应子项目与会话，并核对粘贴窗口。`);
    }
  }
  if (!warnings.length) return true;
  const action = dispatchImmediately ? '新建任务并复制派发' : '新建待派发任务';
  warnings.push(duplicate ? `确认这是返工重跑，仍要${action}吗？` : '确认继续派发？');
  return confirm(warnings.join('\n\n'));
}

async function registerThread({ project, key, thread }) {
  if (registering) return;
  registering = true;
  renderGuard();
  try {
    const result = await api('projects/' + encodeURIComponent(project.id) + '/threads', 'PATCH',
      { agent: key, thread });
    // SSE can arrive before the response. Never restore an older project snapshot.
    if (model.projects.includes(project)) {
      Object.assign(project, result.project);
      render();
      fillThreads(true);
    }
    toast(`已登记 ${project.name} · ${agentNames[key]} 会话「${thread}」`);
  } catch (error) {
    toast(error.message, true);
  } finally {
    registering = false;
    renderGuard();
  }
}

function renderGuard() {
  const guard = $('#guard');
  const check = guardFor({
    projectId: field('projectId').value, targetAgent: field('targetAgent').value,
    targetThread: field('targetThread').value,
  }, unmatchedProjectHint);
  const { state, directory, message, registered, thread } = check;
  guard.hidden = !directory && !state;
  guard.setAttribute('data-state', directory ? 'DIR_MISSING' : state || '');
  guard.replaceChildren();
  if (guard.hidden) return;
  guard.append(el('span', [directory, message].filter(Boolean).join(' ')));
  function shortcut(label, run, style) {
    const button = el('button', label, style);
    button.type = 'button';
    button.disabled = registering;
    button.addEventListener('click', run);
    guard.append(button);
  }
  if (state === 'PROJECT_MISSING') {
    shortcut('+ 添加项目', () => openProjectDialog(unmatchedProjectHint), 'primary');
  } else if (state === 'SESSION_MISSING' && thread) {
    shortcut('已建好 · 登记此会话', () => registerThread(check));
  } else if (state === 'SESSION_MISMATCH') {
    shortcut('改用已登记会话', () => {
      field('targetThread').value = registered;
      autoFilled.add('targetThread');
      renderGuard();
    });
    shortcut('更新登记为此会话', () => registerThread(check));
  }
}

const projectDialog = $('#project-dialog');
const projectForm = $('#project-form');
const builtinPrefixes = [
  { value: '', label: '无前缀', prefix: '' },
  { value: 'OpenSource', label: '[OSS]', prefix: '[OSS] ' },
  { value: 'PhD', label: '[PhD]', prefix: '[PhD] ' },
];
const prefixPattern = /^\[([^\[\]\x00-\x1f\x7f-\x9f]{1,24})\]\s*/;
const palette = ['#55e2bf', '#77adff', '#ffc470', '#c4a1ff', '#fa8da7', '#68d9f1', '#badb77', '#f99e64'];
let customId = false;
let threadDraft = {};
let savingProject = false;
let awaitingProjectCount;
let activePrefixes = builtinPrefixes;

function tagOf(name) {
  return prefixPattern.exec(String(name ?? '').trim())?.[1]?.trim() || '';
}

function prefixEntries() {
  const entries = [...builtinPrefixes];
  const seen = new Set(['', 'oss', 'opensource', 'phd']);
  for (const project of model?.projects || []) {
    const tag = tagOf(project.name);
    const key = tag.toLowerCase();
    if (!tag || seen.has(key)) continue;
    seen.add(key);
    entries.push({ value: tag, label: `[${tag}]`, prefix: `[${tag}] ` });
  }
  return entries;
}

function categoryOf({ name, category }, entries = activePrefixes) {
  const raw = tagOf(name) || String(category ?? '').trim();
  const key = raw.toLowerCase();
  if (key === 'oss' || key === 'opensource') return 'OpenSource';
  if (key === 'phd') return 'PhD';
  return entries.find(item => item.value && item.value.toLowerCase() === key)?.value || '';
}

function suggestReference() {
  const category = $('#new-prefix').value;
  const selected = field('projectId').value;
  const peers = category ? model.projects.filter(p => categoryOf(p) === category) : model.projects;
  const ref = peers.find(p => p.id === selected) || peers[0] || model.projects.find(p => p.id === selected);
  $('#new-reference').value = (ref || model.projects[0]).id;
}

function suggestId() {
  const name = $('#new-name').value.trim().replace(prefixPattern, '');
  if (!name) return '';
  const slug = name.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '')
    .replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+/, '').slice(0, 48).replace(/[-_]+$/, '') || 'project';
  let id = slug;
  for (let n = 2; model.projects.some(p => p.id === id); n++) {
    const suffix = '-' + n;
    id = slug.slice(0, 48 - suffix.length) + suffix;
  }
  return id;
}

function suggestColor() {
  const used = new Set(model.projects.map(p => p.color?.toLowerCase()));
  const free = palette.find(color => !used.has(color));
  if (free) return free;
  let value = 0x64c8df;
  while (used.has('#' + value.toString(16).padStart(6, '0'))) value = (value + 0x9e3779) & 0xffffff;
  return '#' + value.toString(16).padStart(6, '0');
}

function showBoxMode() {
  const mode = $('#new-mode').value;
  const custom = mode === 'custom';
  $('#reference-row').hidden = custom;
  $('#new-reference').required = !custom;
  $('#custom-row').hidden = !custom;
  $('#new-directory').required = custom;
  $('#box-preview').hidden = custom;
  $('#box-preview').textContent = mode === 'share' ? '与参考项目共用同一报告盒，每份报告只匹配一次。' :
    `将在参考项目的报告盒旁新建 ${$('#new-id').value || '项目ID'}-reports-box`;
}

function updateName() {
  const category = categoryOf({ name: $('#new-name').value.trim() });
  if ($('#new-prefix').value !== category) {
    $('#new-prefix').value = category;
    suggestReference();
  }
  if (!customId) $('#new-id').value = suggestId();
  showBoxMode();
}

function openProjectDialog(projectHint = '') {
  if (!model || savingProject) return;
  projectForm.reset();
  customId = false;
  $('#project-error').hidden = true;
  activePrefixes = prefixEntries();
  $('#new-prefix').replaceChildren(...activePrefixes.map(item => option(item.value, item.label)));
  $('#new-name').value = projectHint.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').trim().slice(0, 80);
  $('#new-prefix').value = categoryOf({ name: $('#new-name').value });
  $('#new-id').value = suggestId();
  $('#new-color').value = suggestColor();
  $('#new-mode').value = 'sibling';
  $('#new-relay').value = (projectHint && field('relayMode').value) || 'summary_path';
  $('#new-mkdir').checked = true;
  $('#new-reference').replaceChildren(...model.projects.map(p => option(p.id, p.name)));
  suggestReference();
  showBoxMode();

  // Do not offer defaults inherited from an unrelated, previously selected project.
  threadDraft = {};
  const key = normalizeAgentKey(field('targetAgent').value);
  const target = field('targetThread').value.trim();
  const relay = field('relayTarget').value.trim();
  if (key && target && !autoFilled.has('targetThread')) threadDraft[key] = target;
  if (relay && !autoFilled.has('relayTarget')) threadDraft.orchestratorHub = relay;
  const entries = Object.entries(threadDraft);
  $('#threads-row').hidden = !entries.length;
  $('#new-threads').checked = !!entries.length;
  $('#threads-preview').textContent = entries.map(([agent, label]) =>
    `${agentNames[agent] || '回传目标'} · ${label}`).join('　/　');
  projectDialog.showModal();
}

$('#new-name').addEventListener('input', updateName);
$('#new-id').addEventListener('input', () => {
  customId = !!$('#new-id').value;
  showBoxMode();
});
$('#new-prefix').addEventListener('change', () => {
  const name = $('#new-name');
  const chosen = activePrefixes.find(item => item.value === $('#new-prefix').value)?.prefix || '';
  name.value = chosen + name.value.trim().replace(prefixPattern, '');
  suggestReference();
  updateName();
});
$('#new-mode').addEventListener('change', showBoxMode);
$('#cancel-project').addEventListener('click', () => projectDialog.close());
projectDialog.addEventListener('cancel', event => {
  if (savingProject) event.preventDefault();
});

projectForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (savingProject) return;
  const data = {
    id: $('#new-id').value.trim(), name: $('#new-name').value.trim(), color: $('#new-color').value,
    defaultRelayMode: $('#new-relay').value, reportsDirMode: $('#new-mode').value,
  };
  if ($('#new-prefix').value) data.category = $('#new-prefix').value;
  if (data.reportsDirMode === 'custom') {
    data.reportsDir = $('#new-directory').value.trim();
    data.createDir = $('#new-mkdir').checked;
  } else {
    data.referenceProjectId = $('#new-reference').value;
  }
  if ($('#new-threads').checked) data.threads = threadDraft;
  const errorBox = $('#project-error');
  errorBox.hidden = true;
  savingProject = true;
  $('#save-project').disabled = $('#cancel-project').disabled = true;
  try {
    const { project } = await api('projects', 'POST', data);
    // The event stream and the HTTP response can arrive in either order.
    if (!model.projects.some(p => p.id === project.id)) {
      ++revision;
      model.projects.push(project);
      if (events.readyState === EventSource.OPEN) awaitingProjectCount = model.projects.length;
    }
    unmatchedProjectHint = '';
    renderProjects();
    field('projectId').value = project.id;
    field('relayMode').value = project.defaultRelayMode;
    fillThreads();
    renderDuplicateGuard();
    hint('项目已登记，请核对目标会话后再派发。');
    projectDialog.close();
    const watching = project.watcherStatus === 'WATCHING';
    toast(watching ? `已添加项目「${project.name}」并开始监听` :
      `已添加项目「${project.name}」，请检查报告盒并重载配置（${project.watcherStatus}）`, !watching);
  } catch (error) {
    errorBox.textContent = error.message;
    errorBox.hidden = false;
  } finally {
    savingProject = false;
    $('#save-project').disabled = $('#cancel-project').disabled = false;
  }
});

function resolveProjectHint(select) {
  if (!unmatchedProjectHint) return;
  const wanted = unmatchedProjectHint.toLowerCase();
  const match = model.projects.find(p => p.id === wanted || p.name.toLowerCase() === wanted);
  if (!match || (select.value && select.value !== match.id)) return;
  select.value = match.id;
  unmatchedProjectHint = '';
  hint('项目已登记，请核对目标会话后再派发。');
}

function renderProjects() {
  const bar = $('#projects');
  const select = field('projectId');
  const selected = select.value;
  const first = !select.options.length;
  select.replaceChildren(option('', '请选择项目'));
  bar.replaceChildren();
  for (const project of [null, ...model.projects]) {
    const id = project?.id || '';
    const tasks = model.tasks.filter(t => !id || t.projectId === id);
    const button = el('button');
    button.setAttribute('aria-pressed', String(filter === id));
    if (project) {
      select.append(option(id, project.name));
      color(button, project);
      const status = el('span', project.watcherStatus, 'status');
      if (project.watcherStatus === 'WATCHING') status.classList.add('ok');
      button.append(el('span', '', 'dot'), el('span', project.name), status);
      if (project.error) button.title = project.error;
    } else {
      button.append(el('span', '全部项目'));
    }
    const totals = el('span', undefined, 'totals');
    states.forEach((state, index) => {
      const count = tasks.filter(t => t.status === state).length;
      const item = el('span', undefined, 'total ' + ['queued', 'running', 'ready', 'history-total'][index]);
      item.title = labels[index] + ' ' + count;
      item.setAttribute('aria-label', item.title);
      const icon = index === 3 ? $('.history summary svg') : $('#' + state).previousElementSibling.querySelector('svg');
      item.append(icon.cloneNode(true), el('span', count));
      totals.append(item);
    });
    button.append(totals);
    button.addEventListener('click', () => {
      filter = id;
      if (id && !$('#card').value && !field('title').value) {
        select.value = id;
        field('relayMode').value = project.defaultRelayMode;
        fillThreads();
      }
      render();
    });
    bar.append(button);
  }
  const add = el('button', '+ 新增项目', 'add-project');
  add.type = 'button';
  add.addEventListener('click', () => openProjectDialog());
  bar.append(add);
  select.value = first ? model.projects[0].id : model.projects.some(p => p.id === selected) ? selected : '';
  resolveProjectHint(select);
  if (first) {
    field('relayMode').value = model.projects[0].defaultRelayMode;
    fillThreads();
  }
}

function when(date) {
  if (!date) return '时间未知';
  return new Date(date).toLocaleString('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  });
}

function action(container, key, label, run, style) {
  const button = el('button', label, style);
  button.disabled = pending.has(key);
  button.addEventListener('click', async () => {
    if (pending.has(key)) return;
    pending.add(key);
    button.disabled = true;
    try {
      await run();
    } catch (error) {
      toast(error.message, true);
    } finally {
      pending.delete(key);
      button.disabled = false;
      refresh();
    }
  });
  container.append(button);
}

function reportDetails(card, report) {
  if (!report) return;
  card.append(el('p', report.fileName), el('p', 'Session: ' + (report.session || 'N/A')));
  if (report.verdict) card.append(el('p', 'Verdict · ' + report.verdict, 'badge'));
  const health = report.health;
  if (!health) return;
  const red = health.status === 'RED';
  const warning = red ? ' · 必须轮换新线程' : health.needsRotation ? ' · 建议轮换新线程' : '';
  const status = el('p', 'Session Health: ' + health.status + warning);
  if (['GREEN', 'YELLOW', 'RED'].includes(health.status)) status.className = health.status;
  if (health.reason) status.title = health.reason;
  card.append(status);
}

function renderTask(task) {
  const project = model.projects.find(p => p.id === task.projectId);
  const card = el('article');
  card.dataset.taskId = task.id;
  if (task.id === flashId) card.classList.add('flash');
  color(card, project);
  const meta = el('div', undefined, 'meta');
  const destination = [task.targetAgent, task.targetThread].filter(Boolean).join(' / ');
  meta.append(el('span', project?.name || task.projectId), el('span', destination));
  card.append(meta, el('h3', task.title));
  const actions = el('div', undefined, 'actions');
  const path = 'tasks/' + encodeURIComponent(task.id);
  const post = (name, data) => api(path + '/' + name, 'POST', data);
  const add = (label, run, style) => action(actions, task.id, label, run, style);
  const remove = async () => {
    if (confirm('确定移除「' + task.title + '」？此操作不可撤销。')) await api(path, 'DELETE');
  };
  if (task.status === 'QUEUED' || task.status === 'RUNNING') {
    card.append(el('p', '预期报告 · ' + (task.expectedPattern || '无 · 手动完成')));
  }
  if (task.status === 'QUEUED') {
    const { state, agent, registered, thread } = guardFor(task);
    if (state === 'SESSION_MISSING') {
      card.append(el('p', `⚠️ 未登记 ${agent} 会话，派发前请先在 ${agent} 新建`, 'warning'));
    } else if (state === 'SESSION_MISMATCH') {
      card.append(el('p', `⚠️ 目标线程「${thread}」与已登记的 ${agent} 会话「${registered}」不一致`, 'warning'));
    }
    add('复制指令并标为已发出', async () => {
      if (!confirmAction(task)) return;
      await copy(task.instructionText);
      await post('dispatch');
    }, 'primary');
    add('删除', remove, 'danger');
  } else if (task.status === 'RUNNING') {
    card.append(el('p', '已派发 · ' + when(task.dispatchedAt), 'meta'));
    if ([...partials.values()].some(item => item.ids.includes(task.projectId))) {
      card.append(el('p', '✍️ 检测到报告写入中，等待 Session Health 完整落盘…', 'warning'));
    }
    add('复制指令', () => copy(task.instructionText));
    add('手动标完成', () => post('complete'));
  } else if (task.status === 'READY_TO_RELAY') {
    card.append(el('p', '↩️ 请贴回：' + (task.relayTarget || '未指定目标'), 'target'));
    if (task.relayCount > 0) {
      card.append(el('p', `⚠️ 已贴回过 ${task.relayCount} 次，请核对避免重贴`, 'warning'));
    }
    reportDetails(card, task.report);
    const manual = task.relayMode === 'full_paste';
    card.append(el('pre', task.relayPayload, manual ? 'manual' : ''));
    add(manual ? '确认已手动贴回 · 标记闭环' : '一键复制回传并标记已贴回', async () => {
      if (!manual) await copy((await api('copy', 'POST', { taskId: task.id })).text);
      await post('relay');
    }, 'primary');
  } else {
    card.append(el('p', `闭环于 ${when(task.relayedAt)} · 已贴回 ${task.relayCount} 次`));
    add('重开补贴', async () => {
      if (confirm('该任务已经贴回，确认重开补贴？请核对目标，避免重复贴回。')) {
        await post('reopen', { confirm: true });
      }
    });
    add('移除记录', remove);
  }
  card.append(actions);
  return card;
}

function renderReport(report) {
  const card = el('article');
  const project = model.projects.find(p => p.id === report.projectId);
  const group = inboxGroup(report.projectId);
  const shared = model.projects.filter(p => inboxGroup(p.id) === group).length > 1;
  color(card, project);
  card.append(el('h3', shared ? '共享报告盒 · ' + project.name : project?.name || report.projectId));
  reportDetails(card, report);
  const select = el('select');
  select.setAttribute('aria-label', '选择需要绑定的运行中任务');
  select.append(option('', shared ? '选择同组运行中任务' : '选择同项目运行中任务'));
  for (const task of model.tasks) {
    if (inboxGroup(task.projectId) === group && task.status === 'RUNNING') {
      const name = model.projects.find(p => p.id === task.projectId)?.name || task.projectId;
      select.append(option(task.id, shared ? `[${name}] ${task.title}` : task.title));
    }
  }
  const actions = el('div', undefined, 'actions');
  action(actions, report.id, '绑定并完成', async () => {
    if (!select.value) throw new Error('请先选择运行中的任务。');
    await api('tasks/' + encodeURIComponent(select.value) + '/complete', 'POST', { reportId: report.id });
  }, 'primary');
  action(actions, report.id, '复制路径', async () => copy((await api('copy', 'POST', { reportId: report.id })).text));
  action(actions, report.id, '忽略', () => api('unmatched/' + encodeURIComponent(report.id) + '/dismiss', 'POST'));
  card.append(select, actions);
  return card;
}

function render() {
  if (!model) return;
  if (sound === undefined) setSound(model.notifications.enabled && model.notifications.browserAudio);
  renderProjects();
  renderGuard();
  renderDuplicateGuard();
  const visible = item => !filter || item.projectId === filter;
  for (const state of states) {
    const lane = $('#' + state);
    const tasks = model.tasks.filter(task => visible(task) && task.status === state);
    if (state === 'RELAYED') tasks.sort((a, b) => b.relayedAt.localeCompare(a.relayedAt));
    lane.parentElement.querySelector('.count').textContent = tasks.length;
    lane.replaceChildren(...tasks.map(renderTask));
  }
  const reports = model.unmatchedReports.filter(r => !filter || inboxGroup(r.projectId) === inboxGroup(filter));
  $('#tray').hidden = !reports.length;
  $('#tray .count').textContent = reports.length;
  $('#reports').replaceChildren(...reports.map(renderReport));
}

function applySnapshot(snapshot) {
  const previous = model;
  model = snapshot;
  if (filter && !model.projects.some(p => p.id === filter)) filter = '';
  if (previous && (previous.notifications.enabled !== model.notifications.enabled ||
      previous.notifications.browserAudio !== model.notifications.browserAudio)) {
    setSound(model.notifications.enabled && model.notifications.browserAudio);
  }
  render();
  // Refresh only defaults. Typed fields, the routing card and its body are drafts.
  if (previous && field('projectId').value) fillThreads(true);
}

async function refresh() {
  const ticket = ++revision;
  try {
    const snapshot = await api('state');
    if (ticket !== revision) return;
    applySnapshot(snapshot);
  } catch (error) {
    if (ticket === revision) toast('看板刷新失败，请检查本地服务。', true);
  }
}

let parseTimer;
let generation = 0;
let submitting = false;
let parsing = false;
function lockForm() {
  for (const button of form.querySelectorAll('[type="submit"]')) button.disabled = parsing || submitting;
}

function hint(text, warning = false) {
  $('#hint').textContent = text;
  $('#hint').classList.toggle('warning', warning);
}

field('projectId').addEventListener('change', event => {
  const project = model.projects.find(p => p.id === event.target.value);
  if (project) field('relayMode').value = project.defaultRelayMode;
  if (project) resolveProjectHint(event.target);
  fillThreads();
  renderDuplicateGuard();
});
field('targetAgent').addEventListener('input', () => {
  fillThreads();
  renderDuplicateGuard();
});
for (const name of ['projectId', 'title', 'expectedPattern', 'relayMode', 'instructionText']) {
  field(name).addEventListener('input', renderDuplicateGuard);
}
field('relayMode').addEventListener('change', renderDuplicateGuard);
form.addEventListener('reset', () => queueMicrotask(renderDuplicateGuard));
for (const name of ['targetThread', 'relayTarget']) {
  field(name).addEventListener('input', () => {
    autoFilled.delete(name);
    if (name === 'targetThread') renderGuard();
  });
}

function focusCard() {
  const card = $('#card');
  card.closest('details').open = true;
  card.focus();
  return card;
}

function pasteCard(text) {
  const card = focusCard();
  card.value = text;
  card.dispatchEvent(new Event('input'));
  toast('已粘贴路由卡并开始解析');
}

document.addEventListener('paste', event => {
  if (projectDialog.open) return;
  const active = document.activeElement;
  if (active?.matches('input, textarea, select') || active?.isContentEditable) return;
  const text = event.clipboardData?.getData('text/plain');
  if (!text?.trim()) return;
  event.preventDefault();
  pasteCard(text);
});

$('#paste').addEventListener('click', async () => {
  const ticket = generation;
  let timer;
  try {
    const text = await Promise.race([
      navigator.clipboard.readText(),
      new Promise((_, reject) => { timer = setTimeout(reject, 500); }),
    ]);
    if (ticket !== generation) return;
    if (!text.trim()) throw new Error('Empty clipboard');
    pasteCard(text);
  } catch {
    if (ticket !== generation) return;
    focusCard().select();
    toast('独立窗口限制网页读剪贴板，已聚焦输入框，请直接按 Ctrl+V');
  } finally {
    clearTimeout(timer);
  }
});

$('#card').addEventListener('input', () => {
  const ticket = ++generation;
  clearTimeout(parseTimer);
  const text = $('#card').value;
  parsing = !!text.trim();
  lockForm();
  hint(parsing ? '正在解析路由卡…' : '可手动填写或粘贴新的路由卡');
  if (!parsing) {
    unmatchedProjectHint = '';
    renderGuard();
    return;
  }
  parseTimer = setTimeout(async () => {
    try {
      const { fields, warnings } = await api('parse-card', 'POST', { text });
      if (ticket !== generation) return;
      unmatchedProjectHint = fields.projectId ? '' : fields.projectHint || '';
      autoFilled.clear();
      for (const [name, value] of Object.entries(fields)) {
        if (name === 'projectHint') continue;
        const input = field(name);
        if (input) input.value = value;
      }
      fillThreads();
      renderDuplicateGuard();
      hint(warnings.join(' ') || '路由卡已解析，请核对后建单。', !!warnings.length);
    } catch (error) {
      if (ticket === generation) hint(error.message, true);
    } finally {
      if (ticket === generation) {
        parsing = false;
        lockForm();
      }
    }
  }, 280);
});

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (parsing || submitting) return;
  const data = Object.fromEntries(new FormData(form));
  const dispatchImmediately = event.submitter?.value === 'dispatch';
  const duplicate = findDuplicateTask(data, model?.tasks || []);
  if (!confirmAction(data, { dispatchImmediately, hint: unmatchedProjectHint, duplicate })) return;
  if (!model?.projects.some(project => project.id === data.projectId)) {
    field('projectId').focus();
    return toast('请先选择已登记的项目。', true);
  }
  submitting = true;
  lockForm();
  try {
    if (dispatchImmediately) await copy(data.instructionText);
    await api('tasks', 'POST', { ...data, dispatchImmediately });
    filter = filter && data.projectId !== filter ? data.projectId : filter;
    form.reset();
    unmatchedProjectHint = '';
    autoFilled.clear();
    field('projectId').value = data.projectId;
    field('relayMode').value = data.relayMode;
    fillThreads();
    hint('支持中英文路由卡，也可直接填写任务信息');
    toast(dispatchImmediately ? '指令已复制，任务已标为运行中。' : '任务已加入待派发。');
    await refresh();
  } catch (error) {
    toast(error.message, true);
  } finally {
    submitting = false;
    lockForm();
  }
});

const events = new EventSource('/api/events');
events.addEventListener('open', () => {
  $('#live').textContent = '实时连接';
  $('#live').classList.add('connected');
});
events.addEventListener('error', () => {
  $('#live').textContent = '重连中';
  $('#live').classList.remove('connected');
});
events.addEventListener('snapshot', event => {
  ++revision;
  applySnapshot(JSON.parse(event.data));
});
events.addEventListener('config:reloaded', event => {
  const result = JSON.parse(event.data);
  const ownUpdate = result.projectCount === awaitingProjectCount;
  awaitingProjectCount = undefined;
  if (!ownUpdate || result.warnings.length) reloadNotice(result);
});
events.addEventListener('config:error', event => {
  toast(JSON.parse(event.data).message, true);
});
events.addEventListener('report:partial', event => {
  const { projectId, groupProjectIds = [projectId], fileName } = JSON.parse(event.data);
  const key = groupProjectIds[0] + '::' + fileName;
  clearTimeout(partials.get(key)?.timer);
  const timer = setTimeout(() => {
    partials.delete(key);
    render();
  }, 60000);
  partials.set(key, { timer, ids: groupProjectIds });
  render();
});
for (const name of ['task:created', 'task:updated', 'task:ready', 'task:relayed', 'task:deleted',
  'report:unmatched', 'report:unmatched_dismissed', 'watcher:status', 'watcher:error']) {
  events.addEventListener(name, event => {
    const { projectId, groupProjectIds, report, error } = JSON.parse(event.data);
    if ((name === 'task:ready' || name === 'report:unmatched') && report) {
      const key = (groupProjectIds?.[0] || report.groupProjectIds?.[0] || projectId) + '::' + report.fileName;
      clearTimeout(partials.get(key)?.timer);
      partials.delete(key);
    }
    if (name === 'task:ready') chime();
    if (name === 'watcher:error') toast('监听异常 · ' + error, true);
    refresh();
  });
}
refresh();
