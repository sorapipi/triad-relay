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

function fillThreads(automaticOnly = false) {
  const threads = model?.projects.find(p => p.id === field('projectId').value)?.threads;
  const agent = field('targetAgent').value.trim().toLowerCase();
  const defaults = {
    targetThread: ['codex', 'claude', 'antigravity'].includes(agent) ? threads?.[agent] : '',
    relayTarget: threads?.antigravity || threads?.orchestratorHub,
  };
  for (const [name, value] of Object.entries(defaults)) {
    const input = field(name);
    if (!autoFilled.has(name) && (automaticOnly || input.value.trim())) continue;
    input.value = value || '';
    autoFilled.add(name);
  }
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
  select.value = first ? model.projects[0].id : model.projects.some(p => p.id === selected) ? selected : '';
  if (first) {
    field('relayMode').value = model.projects[0].defaultRelayMode;
    fillThreads();
  }
}

function when(date) {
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
    add('复制指令并标为已发出', async () => {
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
      if (!manual) await copy(task.relayPayload);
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
  action(actions, report.id, '复制路径', () => copy(report.filePath));
  action(actions, report.id, '忽略', () => api('unmatched/' + encodeURIComponent(report.id) + '/dismiss', 'POST'));
  card.append(select, actions);
  return card;
}

function render() {
  if (!model) return;
  if (sound === undefined) setSound(model.notifications.enabled && model.notifications.browserAudio);
  renderProjects();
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
  fillThreads();
});
field('targetAgent').addEventListener('input', () => fillThreads());
for (const name of ['targetThread', 'relayTarget']) {
  field(name).addEventListener('input', () => autoFilled.delete(name));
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
  if (!parsing) return;
  parseTimer = setTimeout(async () => {
    try {
      const { fields, warnings } = await api('parse-card', 'POST', { text });
      if (ticket !== generation) return;
      autoFilled.clear();
      for (const [name, value] of Object.entries(fields)) {
        const input = field(name);
        if (input) input.value = value;
      }
      fillThreads();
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
  submitting = true;
  lockForm();
  try {
    if (dispatchImmediately) await copy(data.instructionText);
    await api('tasks', 'POST', { ...data, dispatchImmediately });
    filter = filter && data.projectId !== filter ? data.projectId : filter;
    form.reset();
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
  reloadNotice(JSON.parse(event.data));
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
