import { VALID_RELAY_MODES } from './config.mjs';

export const RELAY_MODES = VALID_RELAY_MODES;

export function globToRegExp(pattern) {
  const chunks = pattern.split(/\*+/).map(chunk =>
    chunk.replace(/[\\^$.*+()[\]{}|]/g, '\\$&').replaceAll('?', '[\\s\\S]'));
  let source = '^' + chunks[0];
  // A fixed-width chunk between stars can always use its first occurrence.
  // Commit each prefix via lookahead to avoid backtracking across multiple stars.
  for (let i = 1; i < chunks.length; ++i) {
    source += i === chunks.length - 1
      ? '[\\s\\S]*' + chunks[i]
      : `(?=([\\s\\S]*?${chunks[i]}))\\${i}`;
  }
  return new RegExp(source + '$', 'i');
}

export function matchFilenamePattern(fileName, pattern) {
  const matched = !!pattern && globToRegExp(pattern).test(fileName);
  const exact = matched && !/[*?]/.test(pattern);
  return { matched, exact, score: exact ? 100 : matched ? 80 : 0 };
}

const triad = /^(?<date>\d{4}-\d{2}-\d{2})_(?<seq>\d{2,3})_(?<agent>[a-z0-9-]+)_(?<slug>[a-z0-9][a-z0-9._-]*)\.md$/i;
const legacy = /^(?<date>\d{8})-(?<time>\d{6})_(?<tag>[a-z0-9.-]+)_(?<agent>[a-z0-9-]+)_(?<type>[a-z0-9][a-z0-9._-]*)\.md$/i;

export function parseReportFilename(fileName) {
  const current = triad.exec(fileName);
  if (current) return { format: 'triad_v1', ...current.groups };
  const old = legacy.exec(fileName);
  if (old) return { format: 'legacy_ts', ...old.groups };
  return { format: 'unknown' };
}

const plain = text => text.replace(/[*`]/g, '').replace(/^\s*[-+>]\s+/, '').trim();
const oneLine = text => String(text ?? '').replace(/\s+/g, ' ').trim();
const verdictToken = /^(APPROVED|ACCEPTED_WITH_FOLLOW_UP|CHANGES_REQUESTED|BLOCKED)\b/i;

function readVerdict(text) {
  let afterLabel = false;
  for (const line of text.split(/\r?\n/)) {
    const value = plain(line).replace(/^#{1,6}\s+(?:\d+[.)]\s*)?/, '');
    if (!value) continue;
    const label = /^(?:Verdict|裁决|结论|评级)(?=$|[\s:：—-])\s*[:：—-]?\s*/i.exec(value);
    const body = label ? value.slice(label[0].length) : value;
    const match = verdictToken.exec(body);
    if (match && (label || afterLabel || match[0].length === body.length)) {
      return match[0].toUpperCase();
    }
    afterLabel = !!label && !body;
  }
  return null;
}

function triadHealth(tail) {
  const block = tail.split(/^##[ \t]+Session Health\b/im);
  if (block.length < 2) return null;
  const section = block.at(-1).split(/^#{1,2}[ \t]+/m, 1)[0];
  const raw = section.match(/\b(GREEN|YELLOW|RED)\b/i)?.[1];
  if (!raw) return null;
  const status = raw.toUpperCase();
  const recommendation = plain(section).match(/(?:Recommendation|建议)[ \t]*[:：][ \t]*([\w-]+)/i)?.[1].toUpperCase() ?? null;
  return { status, raw, recommendation, needsRotation: status !== 'GREEN' ||
    (recommendation !== null && recommendation !== 'CONTINUE') };
}

function legacyHealth(tail) {
  const match = /^Session Health[:：][ \t]*(OK|SUGGEST_ROTATE(?:[ \t]*[(（]([^)）]*)[)）])?)[ \t]*\r?$/im.exec(tail);
  if (!match) return null;
  const raw = match[1];
  return /^OK$/i.test(raw)
    ? { status: 'GREEN', raw: 'OK', needsRotation: false }
    : { status: 'YELLOW', raw, reason: match[2]?.trim() ?? '', needsRotation: true };
}

export function inspectReportCompleteness(fileName, headText, tailText) {
  const { format } = parseReportFilename(fileName);
  const markdown = /\.md$/i.test(fileName);
  const head = headText.replace(/^\uFEFF/, '');
  const tail = tailText.replace(/^\uFEFF/, '');
  const text = head === tail ? head : head + '\n' + tail;
  const verdict = readVerdict(text);
  const isBlindReview = markdown && format !== 'legacy_ts' &&
    /^##[ \t]+Blind Isolation Declaration\b/im.test(text);
  let health = null;
  if (markdown && format !== 'legacy_ts') health = triadHealth(tail);
  if (markdown && format !== 'triad_v1') health ??= legacyHealth(tail);
  const isComplete = isBlindReview ? !!verdict : !!health;
  return { format, isComplete, isBlindReview, verdict, health };
}

function summarize(text, verdict) {
  const lines = text.split(/\r?\n/).map(plain);
  const conclusion = lines.find(line => /^(?:#{1,6}\s+)?(?:Verdict|评级|结论|裁决)\s*[:：]\s*\S/i.test(line));
  const fact = lines.findIndex(line => /^##\s+(?:1\.\s*)?FACT\b/i.test(line));
  const measured = fact < 0 ? '' : lines.slice(fact + 1).find(Boolean);
  const heading = lines.find(line => /^#\s+/.test(line))?.slice(2);
  const summary = conclusion || verdict || (!measured?.startsWith('#') && measured) ||
    heading || lines.find(line => line && !/^Session:/i.test(line));
  return oneLine(summary).slice(0, 280).replace(/[\uD800-\uDBFF]$/, '');
}

export function parseReport(fileName, fullText, meta = {}) {
  const text = fullText.replace(/^\uFEFF/, '');
  const info = inspectReportCompleteness(fileName, text, text);
  const session = /^Session:[ \t]*([^\r\n]+)/i.exec(text)?.[1].trim() || null;
  return {
    ...meta, fileName, ...parseReportFilename(fileName), ...info,
    session, summary: summarize(text, info.verdict),
  };
}

const labels = new Map();
for (const [key, aliases] of Object.entries({
  targetAgent: ['发往', '目标', 'to', 'target'],
  project: ['项目', 'project'],
  expectedPattern: ['预期报告匹配模式', '预期报告', '报告匹配', 'expected report', 'pattern'],
  relayTarget: ['回传目标', 'relay to', 'return to'],
  relayMode: ['回传模式', 'relay mode'],
  title: ['标题', '任务', 'title'],
  instructionText: ['指令正文', '指令', 'prompt', 'instruction'],
})) {
  for (const alias of aliases) labels.set(alias, key);
}

function relayMode(value) {
  switch (value.toLowerCase().replace(/[\s_+]/g, '')) {
    case 'ackonly': case '极简报喜': return 'ack_only';
    case 'summarypath': case '自动摘录': return 'summary_path';
    case 'fullpaste': case '人工贴原文': return 'full_paste';
    default: return null;
  }
}

export function normalizeAgentKey(name) {
  if (typeof name !== 'string') return null;
  const agent = name.trim();
  if (/^codex\b/i.test(agent)) return 'codex';
  if (/^claude(?:\s*code)?\b/i.test(agent)) return 'claude';
  if (/^(?:antigravity|agy)\b/i.test(agent)) return 'antigravity';
  return null;
}

export function parseRoutingCard(text, projects = []) {
  const card = {
    targetAgent: '', targetThread: '', projectId: '', projectHint: '', expectedPattern: '',
    relayTarget: '', relayMode: '', title: '', instructionText: '',
  };
  let project;
  let manual = false;
  let offset = 0;
  for (const line of text.split('\n')) {
    const next = offset + line.length + 1;
    if (!line.trim() || line.trim() === '---') {
      if (offset > 0 || line.trim()) {
        card.instructionText = text.slice(next);
        break;
      }
      offset = next;
      continue;
    }
    const colon = line.search(/[:：]/);
    const key = line.slice(0, colon).replace(/^[^\p{L}]+/u, '').replaceAll('*', '').trim().toLowerCase();
    const field = colon < 0 ? null : labels.get(key);
    if (!field) {
      card.instructionText = text.slice(offset);
      break;
    }
    // Strip only field markup, preserving glob stars and the Markdown body.
    let start = offset + colon + 1;
    const prefix = line.slice(0, colon);
    if (prefix.includes('**') && !prefix.endsWith('**') && line.slice(colon + 1).startsWith('**')) start += 2;
    if (field === 'instructionText') {
      const inline = text.slice(start, next - 1);
      card.instructionText = inline.trim() ? text.slice(start).replace(/^[ \t]+/, '') : text.slice(next);
      break;
    }
    const value = text.slice(start, next - 1).trim().replace(/^\*\*(.+)\*\*$/, '$1').replace(/^`(.+)`$/, '$1');
    if (field === 'targetAgent') {
      const parts = /^([^/（(]+)[/（(](.+?)[）)]?$/.exec(value);
      card.targetAgent = parts ? parts[1].trim() : value;
      card.targetThread = parts ? parts[2].trim() : '';
    } else if (field === 'project') {
      card.projectHint = value;
      project = projects.find(p => [p.id, p.name].some(s => s?.toLowerCase() === value.toLowerCase()));
      card.projectId = project?.id ?? '';
    } else if (field === 'expectedPattern') {
      manual = /^(无|none|n\/a)$/i.test(value);
      card.expectedPattern = manual ? '' : value;
    } else if (field === 'relayMode') {
      card.relayMode = relayMode(value);
    } else {
      card[field] = value;
    }
    offset = next;
  }
  card.relayMode ||= manual ? 'full_paste' : project?.defaultRelayMode ?? 'summary_path';
  card.title ||= card.instructionText.trim().split(/\r?\n/, 1)[0].replace(/^#+\s*/, '') || card.expectedPattern;
  return card;
}

export function buildRelayPayload(task, report, project) {
  const mode = task.relayMode || project.defaultRelayMode;
  if (mode === 'full_paste') {
    const source = [task.targetAgent, task.targetThread].filter(Boolean).join('/');
    return oneLine(`请从源窗口 ${source || 'N/A'} 复制完整回复，手动粘贴到 ${task.relayTarget || 'N/A'}。`);
  }
  const title = oneLine(`[${project.name ?? project.id}] 任务「${task.title}」已完成`);
  const health = oneLine(report?.health?.raw || report?.verdict || 'N/A');
  const file = String(report?.filePath || report?.fileName || 'N/A').replace(/[\r\n\u2028\u2029]+/g, ' ');
  if (mode === 'ack_only') return `${title} | 报告: ${file} | Session Health: ${health}`;
  const warning = report?.health?.needsRotation ? ' ⚠️ 建议轮换新线程' : '';
  const summary = oneLine(report?.summary);
  const verdict = report?.verdict;
  const conclusion = verdict && !summary.toUpperCase().includes(verdict)
    ? [oneLine(verdict), summary].filter(Boolean).join(' · ') : summary;
  return [
    title,
    `Session: ${oneLine(report?.session || 'N/A')} | Session Health: ${health}${warning}`,
    `核心结论: ${conclusion || 'N/A'}`,
    `报告路径: ${file}`,
  ].join('\n');
}
